"""A caller made of sound: a synthetic voice that speaks into the real server at real speed.

It behaves as the call page does. Whatever is playing on its speaker can also leak into its microphone.
"""

import asyncio
import json
import re
import time
from collections import deque
from collections.abc import Callable
from typing import Any

import httpx
import numpy as np
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed

from server.channel import secure
from server.config import config, safe_console

safe_console()

Sound = np.ndarray[Any, np.dtype[np.int16]]
SILENCE: Sound = np.zeros(0, "<i2")
STEP_MS = 80
MIC_SAMPLES = 1280  # 80 ms at 16 kHz
PLAYER_SAMPLES = 1920  # 80 ms at 24 kHz

_clips: dict[tuple[str, str], asyncio.Task[Sound]] = {}
_one_at_a_time = asyncio.Lock()


async def voice(who: str, text: str) -> Sound:
    """The text, spoken by one of Deepgram's voices. Each clip is made once."""
    if (who, text) not in _clips:
        _clips[who, text] = asyncio.create_task(_make_clip(who, text))
    return await _clips[who, text]


async def _make_clip(who: str, text: str) -> Sound:
    async with _one_at_a_time:
        await asyncio.sleep(0.12)  # Spread out, so the service does not refuse them.
    query = f"model=aura-2-{who}-en&encoding=linear16&sample_rate=16000&container=none"
    async with httpx.AsyncClient(timeout=20, verify=secure()) as web:
        r = await web.post(
            f"https://api.deepgram.com/v1/speak?{query}",
            headers={"Authorization": f"Token {config.deepgram.key}"},
            json={"text": text},
        )
    r.raise_for_status()
    return np.frombuffer(r.content[: len(r.content) // 2 * 2], "<i2")


class Phone:
    def __init__(self, ws: ClientConnection, *, gain: float, noise: float, echo: float) -> None:
        self._ws = ws
        self._gain = gain
        self._noise = noise
        self._echo = echo
        self._leak = deque([SILENCE, SILENCE])  # Sound takes a moment to travel from the speaker to the microphone.
        self._random = np.random.default_rng()
        self._reader = asyncio.create_task(self._read())
        # Typed into the box on the page when she asks for a phone number.
        self.number = ""
        self.on_event: Callable[[dict[str, Any]], None] = lambda m: None
        self.over = False
        self.state = ""
        self.quiet_since = time.monotonic()
        # The receptionist's last words, and which line of the transcript they are.
        self.said = ""
        self.said_id = 0
        # Waiting to be played, and how much of this reply has been.
        self.sound = SILENCE
        self.gen = -1
        self.started = False
        self.played_ms = 0.0
        self.gap_ms = 0
        self._ending = False
        self._paused = False
        # Waiting to be spoken into the microphone, by the caller and by a TV in the background.
        self.track = SILENCE
        self.chatter = SILENCE

    @classmethod
    async def call(cls, port: int, *, gain: float = 1, noise: float = 20, echo: float = 0) -> "Phone":
        ws = await connect(f"ws://127.0.0.1:{port}/ws/call", compression=None)
        phone = cls(ws, gain=gain, noise=noise, echo=echo)
        await phone.send(t="start", mic=True)
        return phone

    async def send(self, **message: Any) -> None:
        try:
            await self._ws.send(json.dumps(message))
        except ConnectionClosed:
            self.over = True

    async def _read(self) -> None:
        try:
            async for data in self._ws:
                if isinstance(data, bytes):
                    gen = int.from_bytes(data[:4], "little")
                    if gen != self.gen:
                        self.gen, self.started, self.played_ms = gen, False, 0
                        self._ending, self.sound = False, SILENCE
                    self.sound = np.concatenate([self.sound, np.frombuffer(data[8:], "<i2")])
                    continue
                m = json.loads(data)
                self._handle(m)
                self.on_event(m)
        except ConnectionClosed:
            self.over = True

    def _handle(self, m: dict[str, Any]) -> None:
        match m["t"]:
            case "state":
                self.state = m["state"]
                self.quiet_since = time.monotonic()
            case "line" if m["role"] == "agent":
                self.said, self.said_id = m["text"], m["id"]
            case "phone_box" if m["open"] and self.number:
                asyncio.get_running_loop().call_later(4, self._type_number)
            case "audio_end" if m["gen"] == self.gen:
                self._ending = True
            case "pause":
                self._paused = True
            case "resume":
                self._paused = False
            case "clear":
                self.sound, self.gen, self.started, self._paused = SILENCE, -1, False, False
            case "end":
                self.over = True

    def _type_number(self) -> None:
        self._typing = asyncio.create_task(self.send(t="phone", text=self.number))

    def listening_for(self, seconds: float) -> bool:
        """The receptionist has been waiting for the caller for this long."""
        return self.state == "listening" and time.monotonic() - self.quiet_since > seconds

    async def run(self, each_step: Callable[[], Any], max_seconds: float) -> None:
        """Plays and records in steps of 80 ms until the call ends. `each_step` decides what the caller does."""
        start = time.perf_counter()
        steps = 0
        while not self.over and time.perf_counter() - start < max_seconds:
            await self._play_and_record(steps)
            if await each_step():
                break
            steps += 1
            await asyncio.sleep(max(0, steps * STEP_MS / 1000 - (time.perf_counter() - start)))
        await self.send(t="hangup")

    async def _play_and_record(self, step: int) -> None:
        out = SILENCE
        if not self._paused:
            out, self.sound = self.sound[:PLAYER_SAMPLES], self.sound[PLAYER_SAMPLES:]
        if len(out):
            if not self.started:
                self.started = True
                await self.send(t="playing", gen=self.gen)
            self.played_ms += len(out) / 24
            if step % 2 == 0:
                await self.send(t="pos", gen=self.gen, ms=self.played_ms)
        elif self.started and not self._ending and not self._paused:
            self.gap_ms += STEP_MS
        if self._ending and not len(self.sound) and not self._paused:
            self._ending = self.started = False
            await self.send(t="done", gen=self.gen)

        self._leak.append(out)
        heard = self._random.normal(0, max(1, self._noise) * 0.65, MIC_SAMPLES)
        leaked = self._leak.popleft()
        if self._echo and len(leaked):
            at = np.arange(MIC_SAMPLES) * 3 // 2
            near = leaked[at[at < len(leaked)]]
            heard[: len(near)] += near * self._echo
        for name, volume in (("track", self._gain), ("chatter", 0.08)):
            waiting: Sound = getattr(self, name)
            heard[: len(waiting)] += waiting[:MIC_SAMPLES] * volume
            setattr(self, name, waiting[MIC_SAMPLES:])
        try:
            await self._ws.send(heard.clip(-32768, 32767).astype("<i2").tobytes())
        except ConnectionClosed:
            self.over = True

    async def close(self) -> None:
        await self._ws.close()
        self._reader.cancel()


def matches(pattern: str, text: str) -> bool:
    return re.search(pattern, text, re.IGNORECASE) is not None
