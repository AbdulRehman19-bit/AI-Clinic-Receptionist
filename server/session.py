"""One phone call: listening, thinking, speaking, being interrupted, and handing over to a person.

Everything here is a quick event on one event loop, so nothing can change halfway through a step. Only `_think` waits.
"""

import asyncio
import logging
import re
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from . import hub
from .booking import release_holds
from .channel import BrowserSocket, to_json
from .clinic_time import now_local
from .config import config
from .db import fetch_all, fetch_one, insert, run, settings
from .echo import Leak, Loudness, count_words, is_clear_word, split_echo
from .heard import is_farewell, is_half_answer, is_still_agreeing, said_yes
from .llm import Answer, Message, Request, ask, llm_ready, warm_up
from .prompt import NO_ANSWER, STILL_THERE, emergency_line, greeting, system_prompt
from .recorder import Recorder
from .safety import is_emergency, is_filler, is_listening_noise
from .saved_voice import saved_sound
from .speech import MS_PER_LETTER, Stt, Tts
from .text import Chunker, for_reading
from .timers import Timer, ms
from .tools import (
    CallState,
    add_task,
    progress_note,
    quick_answer,
    raise_emergency,
    run_tool,
    tool_definitions,
)

log = logging.getLogger("call")

State = Literal["listening", "thinking", "speaking", "ringing", "staff", "ended"]


@dataclass(eq=False)
class Reply:
    """One answer from the receptionist, from the first AI token to the last sound the caller hears."""

    generation: int
    # What the caller said, or None for a sentence that doesn't answer anything.
    user: str | None
    task: asyncio.Task[None] | None = None
    stopped: bool = False
    # Set once we are sure the caller had finished. Until then this is only a draft.
    committed: asyncio.Event = field(default_factory=asyncio.Event)
    messages: list[Message] = field(default_factory=list)
    # Pieces drafted before we were sure the caller had finished, and sound for the first one, made ahead of time.
    held: list[str] = field(default_factory=list)
    held_audio: list[bytes] = field(default_factory=list)
    voiced_early: bool = False
    spoken: str = ""
    # Where the current model step's words begin inside `spoken`.
    step_start: int = 0
    pieces: int = 0
    audio_ms: float = 0
    played_ms: float = 0
    audible: bool = False
    all_sent: bool = False
    all_audio: bool = False
    line_id: int | None = None
    # When its latest words appeared on the caller's screen.
    shown_at: float = 0
    then: Callable[[], None] | None = None
    # This is the goodbye.
    closing: bool = False
    # This says that a change has been made.
    settled: bool = False
    end_of_turn: float = 0
    silence: float = 0
    first_token: float = 0
    first_audio: float = 0
    timer: Timer = field(default_factory=Timer)

    def stop(self) -> None:
        self.stopped = True
        self.timer.stop()
        if self.task and self.task is not asyncio.current_task():
            self.task.cancel()

    @property
    def length(self) -> int:
        return len(self.spoken) + sum(map(len, self.held))


SLOW_TOOLS = {"check_availability", "verify_patient"}
LEAD_INS = ["Let me check.", "One moment.", "Let me look."]
# How long to wait for the rest of a date or phone number.
HALF_ANSWER_MS = 2200
# How long the words must have been on the screen before a typed answer counts as an answer to all of them.
READING_MS = 1000
# Typing a number takes longer than answering a question.
TYPING_PATIENCE = 4
ASKS_FOR_PHONE = re.compile(r"(?i)\b(phone|mobile|contact|callback) number\b[^.?!]*\?\s*\Z")
ASKS_FOR_DETAILS = re.compile(r"(?i)\b(phone|number|birth|spell|digit)[^.?!]*\?\s*\Z")
OUTCOMES = [
    ("Booked", "booked"), ("Moved", "moved"), ("Cancelled", "cancelled"), ("Spoke to", "transferred"),
    ("Joined", "waiting list"), ("Requested", "refill"), ("Left", "message"),
]  # fmt: skip
SUMMARY_INSTRUCTIONS = (
    "You write notes for clinic staff. Summarise this phone call in one or two plain sentences: why the person called "
    "and what happened. State only facts from the transcript and the list of actions. No headings."
)

# Work that carries on after a call has ended. Kept here so it is not thrown away before it finishes.
_afterwards: set[asyncio.Task[None]] = set()


class CallSession:
    def __init__(self, client: BrowserSocket, *, mic: bool) -> None:
        self.id = secrets.token_hex(8)
        self.state: State = "listening"
        self.caller = "Unknown caller"
        self.mic = mic
        self.started_at = int(time.time() * 1000)
        self._started = ms()
        self._client = client
        self._history: list[Message] = []
        self._reply: Reply | None = None
        self._draft: Reply | None = None
        self._generation = 0
        self._paused = False
        self._pause_timer = Timer()
        self._quiet_timer = Timer()
        self._ring_timer = Timer()
        self._limit_timer = Timer()
        self._half_timer = Timer()
        self._quiet_count = 0
        self._failures = 0
        self._lead_in = 0
        self._staff: hub.Desk | None = None
        # The start of an answer that stopped partway, waiting for the rest.
        self._half = ""
        self._last_said = ""
        self._loudness = Loudness()
        # The microphone picks up the receptionist's own voice.
        self._echo = False
        self._leak = Leak()
        # The browser's own voice is speaking, whose sound never passes through here.
        self._browser_voice = False
        self._box_shown: tuple[bool, str] = (False, "")
        # When her voice was last playing, and whether the current turn began then.
        self._last_sound = -10_000.0
        self._overlapping = False

        run(
            "INSERT INTO calls (id, started_at, channel) VALUES (?, ?, ?)",
            self.id, now_local(), "voice" if mic else "typed",
        )  # fmt: skip
        self._call = CallState(
            id=self.id,
            staff_online=hub.staff_available,
            on_action=self._on_action,
            on_alert=lambda: hub.alert("emergency", self.id, self._call.last_caller_text),
        )
        self._system = system_prompt(hub.staff_available())
        self._recorder = Recorder() if mic and settings()["record_calls"] == "yes" else None
        self._tts = Tts(self)
        self._stt: Stt | None = None
        if mic and config.deepgram.key:
            doctors = fetch_all("SELECT name FROM doctors WHERE active = 1")
            names = [re.sub(r"^Dr\.?\s*", "", d["name"]) for d in doctors]
            self._stt = Stt(self, [*names, settings()["clinic_name"]])
        self._start_limit()
        warm_up()
        self._send(t="ready", callId=self.id)
        self._say_fixed(greeting(self._recorder is not None))
        hub.changed()

    def _start_limit(self) -> None:
        """Keeps a forgotten tab from using up the speech credit."""
        self._limit_timer.start(config.max_call_minutes * 60_000, self._on_limit)

    def _on_limit(self) -> None:
        if self._busy_with_person():
            self._start_limit()
            return
        self._say_fixed(
            "I'm sorry, we've reached the time limit for this call. Please call again if you need anything else. "
            "Goodbye.",
            self.end,
        )

    # ---- To the browser

    def _send(self, **message: Any) -> None:
        self._client.send(message)

    def _set_state(self, state: State) -> None:
        if self.state in (state, "ended"):
            return
        self.state = state
        self._send(t="state", state=state)
        hub.changed()

    def _on_action(self, title: str, detail: str) -> None:
        self._send(t="action", title=title, detail=detail)
        p = self._patient()
        if p:
            self.caller = p["name"]
        hub.changed()

    def _patient(self) -> dict[str, Any] | None:
        return fetch_one(
            "SELECT p.name, p.phone FROM calls c JOIN patients p ON p.id = c.patient_id WHERE c.id = ?", self.id
        )

    def _add_line(self, role: str, words: str) -> int:
        text = for_reading(words)
        line_id = insert(
            "INSERT INTO call_lines (call_id, role, text, at_ms) VALUES (?, ?, ?, ?)",
            self.id, role, text, int(ms() - self._started),
        )  # fmt: skip
        self._show_line(line_id, role, text)
        return line_id

    def _change_line(self, line_id: int, words: str) -> None:
        text = for_reading(words)
        run("UPDATE call_lines SET text = ? WHERE id = ?", text, line_id)
        self._show_line(line_id, "agent", text)

    def _show_line(self, line_id: int, role: str, text: str) -> None:
        self._send(t="line", id=line_id, role=role, text=text)
        hub.line(self.id, {"id": line_id, "role": role, "text": text})

    # ---- From the browser

    def on_mic_audio(self, pcm: bytes) -> None:
        if self.state == "ended":
            return
        if self._stt:
            self._stt.send(pcm)
        self._loudness.add(pcm)
        r = self._reply
        self._leak.heard(pcm, r.played_ms if r and r.audible and not self._paused else None)
        if self._reply and self._reply.audible and not self._paused:
            self._last_sound = ms()
        if self._recorder:
            self._recorder.caller(pcm)
        if self.state == "staff" and self._staff:
            self._staff.ws.send_audio(0, 16000, pcm)

    def on_client_message(self, m: dict[str, Any]) -> None:
        if self.state == "ended":
            return
        kind = m.get("t")
        r = self._reply
        if kind == "text":
            text = m.get("text")
            if isinstance(text, str) and text.strip():
                self._on_caller_turn(text.strip()[:500], 0, typed=True)
        elif kind == "phone":
            digits = re.sub(r"[^0-9]", "", str(m.get("text", "")))
            if 7 <= len(digits) <= 15:
                self._on_phone_typed(digits)
        elif kind == "typing":
            self._quiet_count = 0
            self._wait_for_caller()
        elif kind == "hangup":
            self.end()
        elif r and m.get("gen") == r.generation:
            if kind == "playing":
                self._on_playing(r)
            elif kind == "pos" and isinstance(m.get("ms"), int | float):
                r.played_ms = m["ms"]
            elif kind == "done" and r.all_audio:
                self._on_heard(r)

    def _on_phone_typed(self, digits: str) -> None:
        asking = self._call.asking
        if asking and asking.detail == "phone":
            asking.turn = self._call.turn  # However much was said since, this is the answer.
        self._on_caller_turn(digits, 0, typed=True)

    def _show_phone_box(self) -> None:
        """Opens, fills in or closes the box for the phone number on the call page."""
        c = self._call
        wanted = (c.phone_box and self.state not in ("staff", "ended"), c.phone_guess)
        if wanted != self._box_shown:
            self._box_shown = wanted
            self._send(t="phone_box", open=wanted[0], value=wanted[1])

    # ---- The caller speaks

    def _busy_with_person(self) -> bool:
        return self.state in ("staff", "ringing", "ended")

    def _callers_words(self, text: str, finished: bool) -> str | None:
        """What the caller said, without the receptionist's own voice in it.

        Returns None while it could still be only her voice, or something quiet in the background.
        """
        audible = self._reply is not None and self._reply.audible
        # Her voice can start just after a turn did.
        self._overlapping = self._overlapping or audible
        if not self._overlapping:
            return text
        leaking = None if self._browser_voice else self._leak.verdict
        if leaking is False:
            # Her voice is not in the microphone, so every word is the caller's, even the ones she just said.
            self._echo = False
            stray = count_words(text) < 3 and not is_clear_word(text)
            if stray and audible and not finished and not self._call.turn:
                return None
            return None if audible and self._loudness.is_background() else text
        echo = split_echo(text, f"{self._last_said} {self._played_so_far()}")
        all_echo = echo.matched > 0 and echo.matched == echo.total
        if echo.matched >= (4 if self._call.turn else 2):
            self._echo = True
        # Callers don't recite the greeting, so even a word or two of it is an echo.
        if all_echo and not self._call.turn:
            self._echo = self._echo or finished
            return None
        few = count_words(text) < 3 and not is_clear_word(text)
        if few and audible and not finished and (self._echo or not self._call.turn):
            return None
        if not self._echo:
            if all_echo and not finished:
                return None
            return None if audible and self._loudness.is_background() else text
        rest = echo.rest.strip()
        if not rest:
            return None
        # A word or two left over is usually her voice misheard, unless it is plainly an answer.
        plain_answer = is_clear_word(rest) and not rest[0].isdigit()
        if count_words(rest) < 3 and not plain_answer and (audible or not finished):
            return None
        return None if audible and self._loudness.is_background() else echo.rest

    def _played_so_far(self) -> str:
        """The part of the current reply that has come out of the speaker, and a little more to allow for timing."""
        r = self._reply
        if not r or not r.audible:
            return ""
        return r.spoken[: round(len(r.spoken) * self._share_played(r, 0.017)) + 30]

    @staticmethod
    def _share_played(r: Reply, letters_per_ms: float) -> float:
        """How much of the reply the caller has heard, from 0 to 1. A guess until all of the sound has arrived."""
        if r.all_audio and r.audio_ms:
            return r.played_ms / r.audio_ms
        return r.played_ms * letters_per_ms / max(1, len(r.spoken))

    def on_voice_turn(self, heard: str, silence: int) -> None:
        """The speech service says the turn is over."""
        text = self._callers_words(heard, True)
        if text is not None and not (self._reply and self._reply.audible):
            self._loudness.learn()
        self._overlapping = False
        if text is not None:
            self._on_caller_turn(text, silence)
            return
        self._drop_draft()
        self._send(t="partial", text="")
        self._unpause()
        self._wait_for_caller()

    def on_speech_start(self, heard: str) -> None:
        if self._busy_with_person():
            return
        audible = self._reply is not None and self._reply.audible
        self._overlapping = audible or ms() - self._last_sound < 1000
        if self._callers_words(heard, False) is None:
            return
        self._quiet_timer.stop()
        self._half_timer.stop()
        warm_up()
        if audible and not self._paused:
            # Go silent straight away, then decide whether this is an interruption or just "mm-hm".
            self._paused = True
            self._send(t="pause")
            self._pause_timer.start(1500, self._unpause)
        self.on_speech(heard)

    def on_speech(self, heard: str) -> None:
        if self._busy_with_person():
            return
        text = self._callers_words(heard, False)
        if text is None:
            return
        self._send(t="partial", text=text)
        r = self._reply
        if not r or self._is_polite(text):
            return
        # One stray word only pauses her. It takes a clear one, or a few, to make her stop.
        if not r.audible or is_clear_word(text) or count_words(text) > 2:
            if config.timing:
                print(
                    f'          [{self.id[:4]} cut by "{text}", heard "{heard}", echo {self._echo}, {self._loudness}]'
                )
            self._interrupt()

    def _is_polite(self, text: str) -> bool:
        """Words that don't ask her to stop: "mm-hm", "thank you, bye" over her own goodbye, or the rest of
        "yes... that is right" over "You're booked", which would otherwise never be heard."""
        r = self._reply
        if is_listening_noise(text) or not r:
            return is_listening_noise(text)
        p = self._call.pending
        # Also while the change is still being made. Not when she has had to ask again: then a yes is an answer.
        agreed = r.settled or (p is not None and not p.again and said_yes(r.user or ""))
        if agreed and self._share_played(r, 0.015) < 0.7 and is_still_agreeing(text):
            return True
        return r.closing and is_farewell(text)

    def _unpause(self) -> None:
        self._pause_timer.stop()
        if self._paused:
            self._paused = False
            self._send(t="resume")

    def on_probably_finished(self, heard: str) -> None:
        """The caller has probably finished: start the answer quietly so it's ready the moment we're sure."""
        own = self._callers_words(heard, False)
        if own is None or self._busy_with_person() or self._reply:
            return
        text = self._with_half(own)
        if is_filler(text) or is_emergency(text) or is_half_answer(text, self._last_said):
            return
        if self._draft and self._draft.user == text:
            return
        self._drop_draft()
        self._draft = self._new_reply(text)
        self._start_thinking(self._draft)

    def on_resumed(self) -> None:
        self._drop_draft()

    def on_hearing_failed(self) -> None:
        self._send(t="notice", text="I can't hear you at the moment. You can type instead.")

    def _drop_draft(self) -> None:
        if self._draft:
            self._discard(self._draft)
            self._draft = None

    def _discard(self, draft: Reply) -> None:
        draft.stop()
        if draft.voiced_early:
            self._tts.clear()

    def _with_half(self, text: str) -> str:
        if not self._half:
            return text
        return f"{re.sub(r'[.,!?]+$', '', self._half)} {'' if is_filler(text) else text}".strip()

    def _on_caller_turn(self, heard: str, silence: float, complete: bool = False, typed: bool = False) -> None:
        if self.state == "ended":
            return
        self._half_timer.stop()
        text = self._with_half(heard)
        self._half = ""
        busy = self._busy_with_person()
        if not (complete or typed or self._reply or busy) and is_half_answer(text, self._last_said):
            self._drop_draft()
            self._half = text
            self._send(t="partial", text=text)
            self._half_timer.start(
                HALF_ANSWER_MS, lambda: self._on_caller_turn("", silence + HALF_ANSWER_MS, complete=True)
            )
            return
        at = ms()
        self._send(t="partial", text="")
        if busy:
            if not is_filler(text):
                self._add_line("caller", text)
            return
        # Nobody types "right" just to show they are listening.
        if self._reply and self._is_polite(text) and (self._reply.closing or not typed):
            self._unpause()
            return
        if is_filler(text):
            self._drop_draft()
            self._wait_for_caller()
            return
        self._interrupt(typed)
        self._quiet_timer.stop()
        self._quiet_count = 0
        c = self._call
        c.turn += 1
        c.last_caller_text = text
        if typed:
            c.typed.add(len(c.said))
        c.said.append(text)
        self._add_line("caller", text)

        if is_emergency(text) and not c.emergency:
            self._drop_draft()
            raise_emergency(c, text)
            self._history.append({"role": "user", "content": text})
            self._say_fixed(emergency_line(), end_of_turn=at, silence=silence)
            return
        r = self._draft
        self._draft = None
        if r and (r.user != text or r.stopped):
            self._discard(r)
            r = None
        drafted = r is not None
        r = r or self._new_reply(text)
        r.end_of_turn = at
        r.silence = silence
        self._reply = r
        self._set_state("thinking")
        r.committed.set()
        held, r.held = r.held, []
        for piece in held:
            self._speak(r, piece)
        held_audio, r.held_audio = r.held_audio, []
        for pcm in held_audio:
            self.on_audio(r.generation, pcm)
        if not drafted:
            self._start_thinking(r)

    # ---- The receptionist answers

    def _new_reply(self, user: str | None) -> Reply:
        self._generation += 1
        messages = [] if user is None else [{"role": "user", "content": user}]
        return Reply(self._generation, user, messages=messages)

    def _start_thinking(self, r: Reply) -> None:
        r.task = asyncio.create_task(self._think(r))

    async def _think(self, r: Reply) -> None:
        try:
            if not llm_ready():
                raise RuntimeError("No AI model key is set")
            for step in range(6):
                answer = await self._ask_model(r, step)
                if r.stopped:
                    return
                message: Message = {"role": "assistant", "content": answer.text, "from": answer.provider}
                if answer.tool_calls:
                    message["tool_calls"] = answer.tool_calls
                r.messages.append(message)
                if not answer.tool_calls:
                    break
                # Tools change real records, so they wait until the caller has definitely finished.
                # Looking at the calendar changes nothing.
                names = {c["function"]["name"] for c in answer.tool_calls}
                if names != {"check_availability"}:
                    await r.committed.wait()
                if self._run_tools(r, answer):
                    break
                # The model has to speak next, which takes a moment, so fill the silence.
                if not r.spoken and not r.held and names & SLOW_TOOLS:
                    self._speak(r, f"{LEAD_INS[self._lead_in % len(LEAD_INS)]} ")
                    self._lead_in += 1
            await r.committed.wait()
            self._failures = 0
            if ASKS_FOR_PHONE.search(r.spoken) and not self._call.phone_box:
                # The model asked in its own words.
                self._call.phone_box = True
                self._show_phone_box()
                self._speak(r, "You can type it in the box on your screen.")
            if not r.spoken.strip():
                self._speak(r, "Sorry, I didn't catch that. Could you say it again?")
            self._finish_speaking(r)
        except Exception as e:
            log.warning("%s: %s", self.id, e or type(e).__name__)
            await r.committed.wait()
            if not r.stopped:
                self._recover(r)

    async def _ask_model(self, r: Reply, step: int) -> Answer:
        r.step_start = r.length
        if step == 0 and r.user is not None:
            # A draft is written before its turn is counted.
            turn = self._call.turn + (0 if r.committed.is_set() else 1)
            quick = quick_answer(r.user, self._call, turn)
            if quick:
                name, arguments = quick
                call = {
                    "id": f"quick_{turn}_{r.generation}",
                    "type": "function",
                    "function": {"name": name, "arguments": to_json(arguments)},
                }
                return Answer("", [call], "code")

        chunker = Chunker(lambda piece: self._speak(r, piece))

        def on_text(words: str) -> None:
            if not r.stopped:
                r.first_token = r.first_token or ms()
                chunker.push(words)

        def on_restart() -> bool:
            nonlocal chunker
            if r.length > r.step_start:
                return False
            chunker = Chunker(lambda piece: self._speak(r, piece))
            return True

        messages = [*self._history, *r.messages]
        note = progress_note(self._call)
        if note and messages[-1]["role"] == "user":
            messages[-1] = {"role": "user", "content": f"{messages[-1]['content']}\n{note}"}
        answer = await ask(Request(self._system, messages, tool_definitions, on_text, on_restart))
        if not r.stopped:
            chunker.end()
        return answer

    def _run_tools(self, r: Reply, answer: Answer) -> bool:
        """Returns True when nothing more needs to be asked of the model in this turn."""
        last = False
        for call in answer.tool_calls:
            self._call.answering = r.user or ""
            done = run_tool(call["function"]["name"], call["function"]["arguments"], self._call)
            r.messages.append({"role": "tool", "tool_call_id": call["id"], "content": to_json(done.result)})
            r.settled = r.settled or (call["function"]["name"] == "confirm_change" and done.result.get("done") is True)
            if done.say:
                r.step_start = len(r.spoken)
                gap = " " if r.spoken and not r.spoken[-1].isspace() else ""
                self._speak(r, gap + done.say)
                r.messages.append({"role": "assistant", "content": done.say})
                last = True
            if done.then == "transfer":
                r.then = self._ring
            self._show_phone_box()
            if done.then == "end":
                if not r.spoken:
                    self._speak(r, "Thank you for calling. Goodbye.")
                r.then = self.end
                r.closing = True
                last = True
        return last

    def _recover(self, r: Reply) -> None:
        """The AI model failed on every provider. Tell the truth, and never leave the caller in silence."""
        self._failures += 1
        if self._failures < 2:
            self._speak(r, "Sorry, I had a problem there. Could you say that again?")
        elif hub.staff_available():
            self._speak(r, "I'm sorry, I'm having a technical problem. I'll connect you to someone now. Please hold.")
            r.then = self._ring
        else:
            p = self._patient()
            problem = "The assistant had a technical problem and could not finish this call."
            add_task(self.id, "callback", self.caller, p["phone"] if p else "", problem, urgent=True)
            phone = " ".join(settings()["phone"])
            self._speak(
                r, f"I'm sorry, I'm having a technical problem. Please call the front desk on {phone}. Goodbye."
            )
            r.then = self.end
        self._finish_speaking(r)

    def _speak(self, r: Reply, text: str) -> None:
        if r.stopped:
            return
        r.first_token = r.first_token or ms()
        if not r.committed.is_set():
            r.held.append(text)
            # Voice the first phrase now, silently. If the caller carries on, it is thrown away.
            if len(r.held) == 1 and self._tts.can_flush_early():
                r.voiced_early = True
                self._tts.speak(r.generation, text)
                self._tts.flush(r.generation, False)
            return
        self._show(r, text)
        r.pieces += 1
        if r.pieces > 1:
            self._tts.speak(r.generation, text)
        elif not r.voiced_early:
            self._tts.speak(r.generation, text)
            # Flush the first piece so sound starts now instead of when the reply is complete.
            if self._tts.can_flush_early():
                self._tts.flush(r.generation, False)

    def _show(self, r: Reply, text: str) -> None:
        r.first_token = r.first_token or ms()
        r.spoken += text
        if r.line_id is None:
            r.line_id = self._add_line("agent", r.spoken.strip())
        else:
            self._change_line(r.line_id, r.spoken.strip())
        r.shown_at = ms()

    def _finish_speaking(self, r: Reply) -> None:
        r.all_sent = True
        self._tts.flush(r.generation, True)

    def _say_fixed(
        self, text: str, then: Callable[[], None] | None = None, *, end_of_turn: float = 0, silence: float = 0
    ) -> None:
        """Speaks a sentence that doesn't come from the AI model."""
        if self.state == "ended":
            return
        self._drop_draft()
        self._interrupt()
        r = self._new_reply(None)
        r.committed.set()
        r.then = then
        r.end_of_turn = end_of_turn
        r.silence = silence
        r.messages.append({"role": "assistant", "content": text})
        self._reply = r
        sound = saved_sound(text)
        if sound:
            self._show(r, text)
            r.all_sent = True
            for at in range(0, len(sound), 9600):  # 0.2 seconds each.
                self.on_audio(r.generation, sound[at : at + 9600])
            self.on_all_audio(r.generation)
            return
        self._speak(r, text)
        self._finish_speaking(r)

    def on_audio(self, generation: int, pcm: bytes) -> None:
        draft = self._draft
        if draft and draft.generation == generation:
            draft.held_audio.append(pcm)
            draft.first_audio = draft.first_audio or ms()
            return
        r = self._reply
        if not r or r.generation != generation:
            return
        r.first_audio = r.first_audio or ms()
        self._browser_voice = False
        r.audio_ms += len(pcm) / 48
        self._client.send_audio(generation, 24000, pcm)
        self._leak.will_play(generation, pcm)
        if self._recorder:
            self._recorder.clinic(pcm, 24000)

    def on_all_audio(self, generation: int) -> None:
        r = self._reply
        if not r or r.generation != generation or not r.all_sent:
            return
        r.all_audio = True
        self._send(t="audio_end", gen=generation)
        # If the browser never reports back, for example in a sleeping tab, carry on anyway.
        r.timer.start(max(0, r.audio_ms - r.played_ms) + 4000, lambda: self._on_heard(r))

    def on_cannot_speak(self, generation: int, text: str) -> None:
        # A draft can't be voiced ahead by the browser; forget it was tried and speak normally later.
        if self._draft and self._draft.generation == generation:
            self._draft.voiced_early = False
            self._draft.held_audio.clear()
            return
        r = self._reply
        if r and r.generation == generation:
            if not self._browser_voice:
                self._browser_voice = True
                self._send(t="notice", text="Your internet connection is weak, so the voice may change.")
            r.audio_ms += len(text) * MS_PER_LETTER
            self._send(t="say_local", gen=generation, text=text)

    def _on_playing(self, r: Reply) -> None:
        if r.audible:
            return
        r.audible = True
        self._set_state("speaking")
        if not r.end_of_turn or r.line_id is None:
            return
        total = round(ms() - r.end_of_turn + r.silence)
        run("UPDATE call_lines SET reply_ms = ? WHERE id = ?", total, r.line_id)
        thinking = max(0, r.first_token - r.end_of_turn) if r.first_token else 0
        voice = max(0, r.first_audio - max(r.first_token, r.end_of_turn)) if r.first_audio else 0
        self._send(t="latency", total=total, silence=round(r.silence), thinking=round(thinking), voice=round(voice))

    def _on_heard(self, r: Reply) -> None:
        """The caller has heard the whole reply."""
        if self._reply is not r:
            return
        r.timer.stop()
        self._history += r.messages
        self._listened(r, len(r.spoken))
        self._reply = None
        self._unpause()
        self._last_said = r.spoken
        if r.then:
            r.then()
            return
        if self._stt:
            self._stt.wait_longer(self._call.phone_box or ASKS_FOR_DETAILS.search(r.spoken) is not None)
        self._set_state("listening")
        self._wait_for_caller()

    def _listened(self, r: Reply, heard_to: int) -> None:
        """Notes how much of a change's summary the caller heard. Hearing some other sentence doesn't count."""
        p = self._call.pending
        if p and p.turn == self._call.turn and r.user is not None:
            p.listened(r.spoken[:heard_to], heard_to / max(1, len(r.spoken)))

    def _interrupt(self, typed: bool = False) -> None:
        """Stop talking and remember only what the caller actually heard, or read if they typed their answer."""
        r = self._reply
        if not r:
            return
        r.stop()
        self._pause_timer.stop()
        self._paused = False
        self._reply = None
        self._last_said = r.spoken
        self._tts.clear()
        if self._recorder:
            self._recorder.cut()
        self._send(t="clear")

        length = len(r.spoken)
        heard_to = min(length, round(length * self._share_played(r, 0.015)))
        if typed and r.all_sent and ms() - r.shown_at >= READING_MS:
            heard_to = length
        if heard_to < length:
            heard_to = max(0, r.spoken.rfind(" ", 0, heard_to + 1))
        cut_off = heard_to < len(r.spoken.rstrip())
        self._listened(r, heard_to)
        if r.line_id is not None and cut_off:
            heard = r.spoken[:heard_to].strip()
            self._change_line(r.line_id, f"{heard}..." if heard else "(interrupted)")

        answered = {m["tool_call_id"] for m in r.messages if m["role"] == "tool"}
        for m in r.messages:
            calls = m.get("tool_calls")
            if m["role"] != "assistant" or (calls and all(c["id"] in answered for c in calls)):
                self._history.append(m)
        last_words = r.spoken[r.step_start : heard_to].strip()
        if last_words:
            self._history.append({"role": "assistant", "content": f"{last_words}..." if cut_off else last_words})
        # A goodbye or a transfer that was talked over is off; the model hears what the caller said instead.
        self._set_state("listening")

    def _wait_for_caller(self) -> None:
        self._quiet_timer.stop()
        if self._reply or self._busy_with_person():
            return
        patience = TYPING_PATIENCE if self._call.phone_box else 1
        self._quiet_timer.start(config.silence_ms * patience * (1 if self.mic else 5), self._on_quiet)

    def _on_quiet(self) -> None:
        if self._reply or self._draft or self._busy_with_person():
            return
        self._quiet_count += 1
        if self._quiet_count == 1:
            box = " The box for your phone number is on the screen." if self._call.phone_box else ""
            self._say_fixed(f"{STILL_THERE}{box}")
        else:
            self._say_fixed(NO_ANSWER, self.end)

    # ---- A person takes the call

    def _ring(self) -> None:
        if not hub.staff_available():
            self._nobody_free()
            return
        self._set_state("ringing")
        hub.alert("waiting", self.id, self.caller)
        self._ring_timer.start(config.ring_ms, self._nobody_free)

    def _nobody_free(self) -> None:
        self._ring_timer.stop()
        self._set_state("listening")
        self._say_fixed(
            "I'm sorry, nobody is free right now. I can take a message and have someone call you back. "
            "What is your name?"
        )

    def join(self, desk: hub.Desk) -> bool:
        """A staff member joins, either because the caller asked or because they chose to step in."""
        if self.state == "ended" or self._staff:
            return False
        self._ring_timer.stop()
        self._quiet_timer.stop()
        self._drop_draft()
        self._interrupt()
        self._staff = desk
        self._set_state("staff")
        self._show_phone_box()
        self._add_line("note", f"{desk.name} joined the call")
        self._call.actions.append(f"Spoke to {desk.name}")
        return True

    def on_staff_audio(self, desk: hub.Desk, pcm: bytes) -> None:
        if desk is not self._staff or self.state != "staff":
            return
        self._client.send_audio(0, 16000, pcm)
        if self._recorder:
            self._recorder.clinic(pcm, 16000)

    def leave(self, desk: hub.Desk) -> None:
        if desk is not self._staff:
            return
        self._staff = None
        if self.state != "staff":
            return
        self._add_line("note", "The assistant is back on the call")
        note = "(A staff member just spoke with the caller and left the call.)"
        self._history.append({"role": "user", "content": note})
        self._set_state("listening")
        self._say_fixed("This is the automated receptionist again. Is there anything else you need?")

    # ---- The end

    def end(self) -> None:
        if self.state == "ended":
            return
        for timer in (self._limit_timer, self._quiet_timer, self._pause_timer, self._ring_timer, self._half_timer):
            timer.stop()
        self._drop_draft()
        self._interrupt()
        self._quiet_timer.stop()
        self._set_state("ended")
        if self._staff:
            self._staff.ws.send({"t": "call_ended", "callId": self.id})
        self._staff = None
        if self._stt:
            self._stt.close()
        self._tts.close()
        release_holds(self.id)
        run(
            "UPDATE calls SET seconds = ?, outcome = ?, summary = ? WHERE id = ?",
            round((ms() - self._started) / 1000), self._outcome(), self._plain_summary(), self.id,
        )  # fmt: skip
        self._send(t="end", actions=self._call.actions)
        hub.remove(self)
        task = asyncio.create_task(self._finish_records())
        _afterwards.add(task)
        task.add_done_callback(_afterwards.discard)

    def _outcome(self) -> str:
        if self._call.emergency:
            return "emergency"
        for word, name in OUTCOMES:
            if any(a.startswith(word) for a in self._call.actions):
                return name
        return "question" if self._call.turn else "no answer"

    def _plain_summary(self) -> str:
        if self._call.actions:
            return f"{'. '.join(self._call.actions)}."
        return "Asked a question. No changes were made." if self._call.turn else "The caller did not speak."

    async def _finish_records(self) -> None:
        """Saves the recording, then has the model write a better summary."""
        recorder, self._recorder = self._recorder, None
        try:
            saved = recorder is not None and await asyncio.to_thread(recorder.save, self.id)
            if saved:
                run("UPDATE calls SET recording = 1 WHERE id = ?", self.id)
        except OSError as e:
            log.warning("the recording could not be saved: %s", e)
        hub.changed()
        if self._call.turn < 2 or not llm_ready():
            return
        lines = fetch_all("SELECT role, text FROM call_lines WHERE call_id = ? ORDER BY id", self.id)
        talk = "\n".join(f"{x['role']}: {x['text']}" for x in lines)
        done = "; ".join(self._call.actions) or "none"
        question = f"Actions the system carried out: {done}\n\nTranscript:\n{talk}"
        try:
            async with asyncio.timeout(15):
                answer = await ask(Request(SUMMARY_INSTRUCTIONS, [{"role": "user", "content": question}]))
        except Exception as e:  # The plain summary is already saved.
            log.info("no summary: %s", e)
            return
        if answer.text.strip():
            run("UPDATE calls SET summary = ? WHERE id = ?", answer.text.strip()[:600], self.id)
        hub.changed()


async def finish_all_records() -> None:
    """Gives calls that have just ended a moment to save their recordings before the server stops."""
    if _afterwards:
        await asyncio.wait(_afterwards, timeout=5)
