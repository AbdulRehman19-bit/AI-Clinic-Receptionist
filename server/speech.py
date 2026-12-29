"""Deepgram: live speech-to-text (Flux) and text-to-speech (Aura)."""

import json
import logging
from collections import deque
from typing import Any, Protocol
from urllib.parse import urlencode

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


class Tts:
    """One text-to-speech connection kept open for the whole call, so replies don't wait for a handshake."""

    def __init__(self, speaker: Speaker) -> None:
        self._speaker = speaker
        self._closed = False
        self._broken = False
        self._fails = 0
        self._opened = False
        self._generation = 0
        self._clearing = False
        self._clear_timer = Timer()
        self._flushes: deque[bool] = deque()  # True for the one that ends a reply
        self._flush_times: list[float] = []
        self._queue: list[str] = []
        self._unspoken = ""
        self._got_audio = False
        self._link: ServiceSocket | None = None
        if config.deepgram.key:
            self._connect()
        else:
            self._broken = True

    def _connect(self) -> None:
        query = urlencode(
            {"model": config.deepgram.voice, "encoding": "linear16", "sample_rate": 24000, "mip_opt_out": "true"}
        )
        self._clearing = False
        self._opened = False
        self._link = ServiceSocket(
            f"{config.deepgram.url}/v1/speak?{query}",
            config.deepgram.key,
            log=speaking_log,
            open_timeout=5,
            on_open=self._on_open,
            on_message=self._on_message,
            on_close=self._on_close,
        )

    def _on_open(self) -> None:
        self._opened = True
        assert self._link
        for message in self._queue:
            self._link.send(message)
        self._queue.clear()

    def _on_message(self, data: Data) -> None:
        if isinstance(data, bytes):
            if not self._clearing:
                self._fails = 0
                self._got_audio = True
                self._speaker.on_audio(self._generation, data)
            return
        m = json.loads(data)
        if m["type"] == "Cleared":
            self._clearing = False
            self._clear_timer.stop()
        elif m["type"] == "Flushed" and not self._clearing:
            self._unspoken = ""
            if self._flushes and self._flushes.popleft():
                self._speaker.on_all_audio(self._generation)
        elif m["type"] in ("Warning", "Error"):
            speaking_log.warning(data[:200])

    def _on_close(self) -> None:
        """Idle closes are normal; one in the middle of a reply is retried, then handed to the browser voice."""
        if self._closed:
            return
        text = self._unspoken
        waiting = bool(self._flushes) or text != ""
        ended = True in self._flushes
        self._queue.clear()
        self._flushes.clear()
        self._unspoken = ""
        if waiting or not self._opened:
            self._fails += 1
        if self._fails > 2:
            self._broken = True
        else:
            self._connect()
        if not waiting:
            return
        if text and not self._got_audio:
            self.speak(self._generation, text)
            self.flush(self._generation, ended)
        elif ended:
            self._speaker.on_all_audio(self._generation)

    def _send(self, message: dict[str, str]) -> None:
        assert self._link
        if self._link.state == "open":
            self._link.send(to_json(message))
        elif self._link.state == "connecting":
            self._queue.append(to_json(message))

    def speak(self, generation: int, text: str) -> None:
        if generation != self._generation:
            self._generation = generation
            self._got_audio = False
            self._unspoken = ""
            self._flushes.clear()
        if self._broken:
            self._speaker.on_cannot_speak(generation, text)
            return
        self._unspoken += text
        self._send({"type": "Speak", "text": text})

    def flush(self, generation: int, last: bool) -> None:
        if generation != self._generation:
            return
        if self._broken:
            if last:
                self._speaker.on_all_audio(generation)
            return
        self._flushes.append(last)
        self._flush_times.append(ms())
        self._send({"type": "Flush"})

    def can_flush_early(self) -> bool:
        """The service allows 20 flushes a minute.
        Early ones stop at 14 so the one that ends a reply always gets through."""
        self._flush_times = [t for t in self._flush_times if t > ms() - 60_000]
        return len(self._flush_times) < 14

    def clear(self) -> None:
        """Stop at once and ignore audio already on its way."""
        self._flushes.clear()
        self._unspoken = ""
        if self._broken or not self._link:
            return
        if self._link.state != "open":
            self._queue.clear()
            return
        self._clearing = True
        self._send({"type": "Clear"})
        self._clear_timer.start(1500, self._link.terminate)

    def close(self) -> None:
        self._closed = True
        self._clear_timer.stop()
        if self._link:
            self._link.send(to_json({"type": "Close"}))
            self._link.close()
