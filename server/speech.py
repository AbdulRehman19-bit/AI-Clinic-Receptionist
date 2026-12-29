"""Deepgram: live speech-to-text (Flux) and text-to-speech (Aura)."""

import json
import logging
import re
from collections import deque
from typing import Any, Protocol
from urllib.parse import urlencode

import numpy as np

from .channel import Data, ServiceSocket, to_json
from .config import config
from .text import tidy_heard
from .timers import Timer, ms

hearing_log = logging.getLogger("hearing")
speaking_log = logging.getLogger("speaking")


class Listener(Protocol):
    """What speech-to-text reports."""

    def on_speech_start(self, text: str) -> None: ...
    def on_speech(self, text: str) -> None: ...
    def on_probably_finished(self, text: str) -> None: ...
    def on_resumed(self) -> None: ...
    def on_voice_turn(self, text: str, silence_ms: int) -> None: ...
    def on_hearing_failed(self) -> None: ...


class Stt:
    """Live speech-to-text that also decides when the caller has finished talking."""

    def __init__(self, listener: Listener, keyterms: list[str]) -> None:
        self._listener = listener
        self._keyterms = keyterms
        self._closed = False
        self._tries = 0
        self._waiting: deque[bytes] = deque(maxlen=60)
        self._sent_ms = 0.0
        self._last_text = ""
        self._last_text_at = 0.0
        self._patient = False
        self._retry = Timer()
        self._connect()

    def _thresholds(self) -> dict[str, float]:
        t: dict[str, float] = {"eot_threshold": 0.7, "eot_timeout_ms": 4000}
        eager = 0.4
        if self._patient:
            t = {"eot_threshold": 0.85, "eot_timeout_ms": 5000}
            eager = 0.7
        return {"eager_eot_threshold": eager, **t} if config.eager_replies else t

    def _connect(self) -> None:
        query: list[tuple[str, Any]] = [
            ("model", "flux-general-en"),
            ("encoding", "linear16"),
            ("sample_rate", 16000),
            ("numerals", "true"),
            ("mip_opt_out", "true"),
            *self._thresholds().items(),
            *(("keyterm", k) for k in self._keyterms),
        ]
        self._sent_ms = 0
        self._link = ServiceSocket(
            f"{config.deepgram.url}/v2/listen?{urlencode(query)}",
            config.deepgram.key,
            log=hearing_log,
            open_timeout=6,
            on_open=self._on_open,
            on_message=self._on_message,
            on_close=self._on_close,
        )

    def _on_open(self) -> None:
        while self._waiting:
            self.send(self._waiting.popleft())

    def _on_message(self, data: Data) -> None:
        if isinstance(data, bytes):
            return
        m = json.loads(data)
        if m["type"] == "Error":
            hearing_log.warning("%s %s", m.get("code"), m.get("description"))
        elif m["type"] == "ConfigureFailure":
            hearing_log.warning("settings refused: %s", m.get("description"))
        if m["type"] != "TurnInfo":
            return
        self._tries = 0
        text = tidy_heard((m.get("transcript") or "").strip())
        if text != self._last_text:
            self._last_text = text
            self._last_text_at = ms()
        match m.get("event"):
            case "StartOfTurn":
                self._listener.on_speech_start(text)
            case "Update":
                self._listener.on_speech(text)
            case "EagerEndOfTurn":
                self._listener.on_probably_finished(text)
            case "TurnResumed":
                self._listener.on_resumed()
            case "EndOfTurn":
                self._listener.on_voice_turn(text, self._silence_after(m.get("words") or []))

    def _silence_after(self, words: list[dict[str, Any]]) -> int:
        """How long the caller had been quiet when the service decided the turn was over."""
        end = words[-1].get("end") if words else None
        if not isinstance(end, int | float):
            return 0
        # Word timings are sometimes far off. The silence can't be much longer than the time since the last new word.
        silence = min(self._sent_ms - end * 1000, ms() - self._last_text_at + 1000)
        return round(min(max(silence, 0), 8000))

    def _on_close(self) -> None:
        if self._closed:
            return
        self._tries += 1
        if self._tries > 3:
            self._closed = True
            self._listener.on_hearing_failed()
            return
        self._retry.start(250 * self._tries, self._connect)

    def send(self, pcm: bytes) -> None:
        if self._closed:
            return
        if self._link.state == "open":
            self._link.send(pcm)
            self._sent_ms += len(pcm) / 32
        else:
            self._waiting.append(pcm)

    def wait_longer(self, on: bool) -> None:
        """People pause while reading out numbers and spelling names, so wait longer before replying."""
        if on == self._patient:
            return
        self._patient = on
        self._link.send(to_json({"type": "Configure", "thresholds": self._thresholds()}))

    def close(self) -> None:
        self._closed = True
        self._retry.stop()
        self._link.send(to_json({"type": "CloseStream"}))
        self._link.close()


class Speaker(Protocol):
    """What text-to-speech reports. Each reply has its own number."""

    def on_audio(self, generation: int, pcm: bytes) -> None: ...

    def on_all_audio(self, generation: int) -> None:
        """All audio for this reply has been sent."""

    def on_cannot_speak(self, generation: int, text: str) -> None:
        """The service can't speak this text; use the browser's own voice instead."""


MS_PER_LETTER = 65  # Roughly how long speech takes.
# Silence the caller hears while more sound is due, added up over one reply.
SLOW_MS, GIVE_UP_MS = 800, 2000
# Before the first sound of a reply, which takes a moment on any connection.
SLOW_START_MS, GIVE_UP_START_MS = 1500, 2500
STAY_LIGHT_MS = 10 * 60_000


def _ulaw_table() -> np.ndarray:
    code = ~np.arange(256) & 0xFF
    size = (((code & 0x0F) << 3) + 132 << ((code >> 4) & 7)) - 132
    table: np.ndarray = np.where(code & 0x80, -size, size).astype("<i2")
    return table


_ULAW = _ulaw_table()


class Unpacker:
    """Turns the light format (16 kHz, one byte a sample) into the normal one (24 kHz), piece by piece."""

    def __init__(self) -> None:
        self._rest = np.zeros(0, "<i2")

    def __call__(self, data: bytes) -> bytes:
        samples = np.concatenate([self._rest, _ULAW[np.frombuffer(data, np.uint8)]])
        pairs = max(0, (len(samples) - 1) // 2)
        self._rest = samples[pairs * 2 :]
        if not pairs:
            return b""
        at = np.arange(pairs * 3) * 2 / 3
        out: bytes = np.interp(at, np.arange(len(samples)), samples).astype("<i2").tobytes()
        return out


def speak_url(light: bool) -> str:
    sound = {"encoding": "mulaw", "sample_rate": 16000} if light else {"encoding": "linear16", "sample_rate": 24000}
    return (
        f"{config.deepgram.url}/v1/speak?{urlencode({'model': config.deepgram.voice, **sound, 'mip_opt_out': 'true'})}"
    )


def text_left(text: str, sound_ms: float) -> str:
    """What is still to be said after this much sound, from the start of the phrase it stopped in."""
    if not sound_ms:
        return text
    said = sound_ms / MS_PER_LETTER
    if said >= len(text.rstrip()):
        return ""
    begins = [0, *(m.end() for m in re.finditer(r"(?<!Dr)[,.;:?!]\s+", text))]
    return text[max(b for b in begins if b <= said) :]


class Tts:
    """One text-to-speech connection kept open for the whole call, so replies don't wait for a handshake.

    When sound arrives too slowly, later replies use a format a third of the size. If a reply stalls, the browser's own
    voice says the rest of it.
    """

    # On a weak connection, the next calls start with the light format too.
    light_until = 0.0

    def __init__(self, speaker: Speaker) -> None:
        self._speaker = speaker
        self._closed = False
        self._broken = False
        self._fails = 0
        self._stalls = 0
        self._opened = False
        self._generation = 0
        # The reply the browser is finishing.
        self._handed_over = -1
        self._clearing = False
        self._clear_timer = Timer()
        self._watch = Timer()
        # Text waiting to become sound, and whether it ends the reply. The last of it has not been flushed yet.
        self._flushes: deque[tuple[str, bool]] = deque()
        self._unflushed = ""
        # Sound received for the first of those.
        self._part_ms = 0.0
        self._flush_times: list[float] = []
        self._queue: list[str] = []
        # When the sound received so far will have been played, since when more is due, and the silence up to now.
        self._ends_at = 0.0
        self._due_since = 0.0
        self._silence = 0.0
        self._light = False
        self._unpack = Unpacker()
        self._link: ServiceSocket | None = None
        if config.deepgram.key:
            self._connect()
        else:
            self._broken = True

    def _connect(self) -> None:
        self._clearing = False
        self._clear_timer.stop()
        self._opened = False
        self._queue.clear()
        self._light = Tts.light_until > ms()
        self._unpack = Unpacker()

        def mine() -> bool:
            return self._link is link

        link = ServiceSocket(
            speak_url(self._light),
            config.deepgram.key,
            log=speaking_log,
            open_timeout=5,
            on_open=lambda: self._on_open() if mine() else None,
            on_message=lambda data: self._on_message(data) if mine() else None,
            on_close=lambda: self._on_close() if mine() else None,
        )
        self._link = link

    def _replace_link(self) -> None:
        old = self._link
        self._connect()
        if old:
            old.terminate()
            old.close()

    def _on_open(self) -> None:
        self._opened = True
        assert self._link
        for message in self._queue:
            self._link.send(message)
        self._queue.clear()

    def _on_message(self, data: Data) -> None:
        if isinstance(data, bytes):
            if not self._clearing:
                self._on_sound(self._unpack(data) if self._light else data)
            return
        m = json.loads(data)
        if m["type"] == "Cleared":
            self._clearing = False
            self._clear_timer.stop()
        elif m["type"] == "Flushed" and not self._clearing:
            self._part_ms = 0
            self._due_since = ms()
            last = self._flushes.popleft()[1] if self._flushes else False
            if not self._flushes:
                self._watch.stop()
            if last:
                self._speaker.on_all_audio(self._generation)
                self._lighten()
        elif m["type"] in ("Warning", "Error"):
            speaking_log.warning(data[:200])

    def _on_sound(self, pcm: bytes) -> None:
        now = ms()
        self._fails = 0
        if self._ends_at:
            self._silence += max(0, now - max(self._ends_at, self._due_since))
        self._ends_at = max(self._ends_at, now) + len(pcm) / 48
        self._part_ms += len(pcm) / 48
        self._speaker.on_audio(self._generation, pcm)

    def _check(self) -> None:
        """Runs while sound is due. Notices when it arrives more slowly than it is played."""
        self._watch.start(100, self._check)
        silence = self._silence + max(0, ms() - max(self._ends_at, self._due_since))
        slow, give_up = (SLOW_MS, GIVE_UP_MS) if self._ends_at else (SLOW_START_MS, GIVE_UP_START_MS)
        if silence > slow:
            Tts.light_until = ms() + STAY_LIGHT_MS
        if silence > give_up:
            self._hand_over()

    def _lighten(self) -> None:
        """Between replies, moves to the light format if the connection has turned out to be slow."""
        if not self._light and not self._broken and Tts.light_until > ms():
            speaking_log.info("sound arrives too slowly, using the light format")
            self._replace_link()

    def _take_rest(self) -> tuple[str, bool]:
        """What has not become sound yet, and whether that is the end of the reply."""
        texts = [text for text, _ in self._flushes]
        if texts:
            texts[0] = text_left(texts[0], self._part_ms)
        rest = "".join(texts) + self._unflushed
        ended = any(last for _, last in self._flushes)
        self._flushes.clear()
        self._unflushed = ""
        self._part_ms = 0
        self._watch.stop()
        return rest, ended

    def _hand_over(self) -> None:
        """The browser says the rest of this reply."""
        rest, ended = self._take_rest()
        self._handed_over = self._generation
        self._stalls += self._light
        if self._stalls > 1:
            # Even the light format doesn't get through. One voice for the rest of the call is better than two.
            self._broken = True
        speaking_log.warning("sound stopped arriving, the browser takes over")
        if self._link:
            self._replace_link()
        if rest.strip():
            self._speaker.on_cannot_speak(self._generation, rest)
        if ended:
            self._speaker.on_all_audio(self._generation)

    def _on_close(self) -> None:
        """Idle closes are normal. One in the middle of a reply is retried, then handed to the browser voice."""
        if self._closed:
            return
        rest, ended = self._take_rest()
        waiting = bool(rest) or ended
        if waiting or not self._opened:
            self._fails += 1
        if self._fails > 2:
            self._broken = True
        else:
            self._connect()
        if waiting:
            if rest.strip():
                self.speak(self._generation, rest)
            self.flush(self._generation, ended)

    def _send(self, message: dict[str, str]) -> None:
        assert self._link
        if self._link.state == "open":
            self._link.send(to_json(message))
        elif self._link.state == "connecting":
            self._queue.append(to_json(message))

    def _browser_speaks(self, generation: int) -> bool:
        return self._broken or generation == self._handed_over

    def speak(self, generation: int, text: str) -> None:
        if generation != self._generation:
            self._generation = generation
            self._take_rest()
            self._ends_at = self._silence = 0
        if self._browser_speaks(generation):
            self._speaker.on_cannot_speak(generation, text)
            return
        self._unflushed += text
        self._send({"type": "Speak", "text": text})

    def flush(self, generation: int, last: bool) -> None:
        if generation != self._generation:
            return
        if self._browser_speaks(generation):
            if last:
                self._speaker.on_all_audio(generation)
            return
        if not self._flushes:
            self._due_since = ms()
            self._watch.start(100, self._check)
        self._flushes.append((self._unflushed, last))
        self._unflushed = ""
        self._flush_times.append(ms())
        self._send({"type": "Flush"})

    def can_flush_early(self) -> bool:
        """The service allows 20 flushes a minute.
        Early ones stop at 14 so the one that ends a reply always gets through."""
        self._flush_times = [t for t in self._flush_times if t > ms() - 60_000]
        return len(self._flush_times) < 14

    def clear(self) -> None:
        """Stop at once and ignore audio already on its way."""
        self._take_rest()
        if self._broken or not self._link:
            return
        if self._link.state != "open":
            self._queue.clear()
            return
        if not self._light and Tts.light_until > ms():
            self._lighten()
            return
        self._clearing = True
        self._send({"type": "Clear"})
        self._clear_timer.start(1500, self._replace_link)

    def close(self) -> None:
        self._closed = True
        self._clear_timer.stop()
        self._watch.stop()
        if self._link:
            self._link.send(to_json({"type": "Close"}))
            self._link.close()
