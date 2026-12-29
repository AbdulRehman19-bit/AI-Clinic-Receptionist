"""Stand-ins for the speech service, the AI service and the call page, so whole calls can be tested offline."""

import asyncio
import json
import re
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, TypeVar

import numpy as np
import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.routing import Route
from websockets.asyncio.client import ClientConnection, connect
from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from server import llm
from server.__main__ import server_config
from server.app import create_app
from server.config import config

Messages = list[dict[str, Any]]
T = TypeVar("T")


async def until(what: str, look: Callable[[], T], seconds: float = 4) -> T:
    end = time.monotonic() + seconds
    while not (found := look()):
        if time.monotonic() > end:
            raise TimeoutError(f"Timed out waiting for: {what}")
        await asyncio.sleep(0.005)
    return found


@asynccontextmanager
async def running(c: uvicorn.Config) -> AsyncIterator[int]:
    """Runs a web server inside this test and gives its port."""
    server = uvicorn.Server(c)
    task = asyncio.create_task(server.serve())
    await until("the server to start", lambda: server.started or task.done())
    try:
        yield server.servers[0].sockets[0].getsockname()[1]
    finally:
        server.should_exit = True
        await task


# ---- The AI service


@dataclass
class Says:
    """What the AI model answers."""

    text: str = ""
    tools: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    status: int = 0
    delay: float = 0
    cut_off: bool = False
    # Some services send each tool call in one piece, without an index.
    whole_calls: bool = False
    headers: dict[str, str] = field(default_factory=dict)


Brain = Callable[[Messages, dict[str, Any]], Says]


class FakeAi:
    """An OpenAI-style streaming service whose answers are written by the test."""

    def __init__(self, brain: Brain) -> None:
        self.brain = brain
        self.requests: list[dict[str, Any]] = []
        self.app = Starlette(routes=[Route("/{path:path}", self._answer, methods=["GET", "POST"])])

    async def _answer(self, request: Request) -> Response:
        if request.method == "GET":
            return JSONResponse({"data": []})  # The keep-warm request.
        body = await request.json()
        self.requests.append(body)
        a = self.brain(body["messages"], body)
        await asyncio.sleep(a.delay)
        if a.status:
            return JSONResponse({"error": {"message": f"status {a.status}"}}, a.status, a.headers)
        return StreamingResponse(self._stream(a), media_type="text/event-stream", headers=a.headers)

    async def _stream(self, a: Says) -> AsyncIterator[str]:
        def piece(delta: dict[str, Any], finish: str | None = None) -> str:
            return f"data: {json.dumps({'choices': [{'index': 0, 'delta': delta, 'finish_reason': finish}]})}\n\n"

        for word in re.findall(r"\S+\s*", a.text):
            yield piece({"content": word})
            await asyncio.sleep(0.001)
        if a.cut_off:
            return
        for i, (name, arguments) in enumerate(a.tools):
            words = json.dumps(arguments)
            if a.whole_calls:
                whole = {"id": f"c{i}", "type": "function", "function": {"name": name, "arguments": words}}
                yield piece({"tool_calls": [{**whole, "extra_content": {"google": {"thought_signature": "sig"}}}]})
                continue
            call = {"index": i, "id": f"c{i}-{len(self.requests)}", "type": "function"}
            yield piece({"tool_calls": [{**call, "function": {"name": name, "arguments": ""}}]})
            yield piece({"tool_calls": [{"index": i, "function": {"arguments": words[:5]}}]})
            yield piece({"tool_calls": [{"index": i, "function": {"arguments": words[5:]}}]})
        yield piece({}, "tool_calls" if a.tools else "stop")
        yield "data: [DONE]\n\n"

    def asked(self) -> list[dict[str, Any]]:
        """The requests made during calls, without the ones that write the summary afterwards."""
        return [r for r in self.requests if r.get("tools")]


# ---- The speech service


def _tone(samples: int) -> bytes:
    t = np.arange(samples)
    sound = np.sin(t / 24000 * 2 * np.pi * 220) * 5000 * (0.5 + 0.5 * np.sin(t / 1500))
    return bytes(sound.astype("<i2"))


class FakeDeepgram:
    """Both directions of the speech service. `ears` hear the caller, `mouths` speak the replies."""

    def __init__(self) -> None:
        self.ears: list[ServerConnection] = []
        self.mouths: list[ServerConnection] = []
        self.spoken: list[str] = []
        self.configs: list[dict[str, Any]] = []
        self.refuse = False
        self.mute_next = False
        # Bytes of sound a second, like a weak connection. 0 means no limit.
        self.speed = 0
        # Seconds of sound after which a reply hangs without the connection closing.
        self.hangs_after = 0.0

    async def connection(self, ws: ServerConnection) -> None:
        assert ws.request
        if self.refuse:
            ws.transport.abort()
            return
        try:
            if ws.request.path.startswith("/v2/listen"):
                self.ears.append(ws)
                await self._listen(ws)
            else:
                self.mouths.append(ws)
                await self._speak(ws)
        except ConnectionClosed:
            pass

    async def _listen(self, ws: ServerConnection) -> None:
        async for data in ws:
            if isinstance(data, str) and (m := json.loads(data))["type"] == "Configure":
                self.configs.append(m)

    async def _speak(self, ws: ServerConnection) -> None:
        waiting = ""
        assert ws.request
        light = "encoding=mulaw" in ws.request.path
        async for data in ws:
            m = json.loads(data)
            if m["type"] == "Speak":
                waiting += m["text"]
                self.spoken.append(m["text"])
            elif m["type"] == "Flush":
                if self.mute_next:
                    self.mute_next = False
                    ws.transport.abort()
                    return
                # 60 ms of sound per letter, close to real speech.
                if waiting.strip():
                    await self._send_sound(ws, len(waiting) * 60, light)
                waiting = ""
                await ws.send(json.dumps({"type": "Flushed", "sequence_id": 0}))
            elif m["type"] == "Clear":
                waiting = ""
                await ws.send(json.dumps({"type": "Cleared", "sequence_id": 0}))

    async def _send_sound(self, ws: ServerConnection, length_ms: int, light: bool) -> None:
        sound = b"\x90\x10" * (length_ms * 8) if light else _tone(length_ms * 24)
        if not self.speed and not self.hangs_after:
            await ws.send(sound)
            return
        a_second = 16_000 if light else 48_000
        piece = a_second // 10
        for at in range(0, len(sound), piece):
            if self.hangs_after and at >= self.hangs_after * a_second:
                await ws.wait_closed()
                return
            if self.speed:
                await asyncio.sleep(piece / self.speed)
            await ws.send(sound[at : at + piece])


async def hear(ear: ServerConnection, event: str, transcript: str) -> None:
    """The speech service reports what it hears."""
    m = {"type": "TurnInfo", "event": event, "transcript": transcript, "words": [], "end_of_turn_confidence": 0.9}
    await ear.send(json.dumps(m))


async def say(ear: ServerConnection, text: str) -> None:
    """The caller says one full sentence, with the events in the order the service sends them."""
    await hear(ear, "StartOfTurn", text.split(" ")[0])
    await hear(ear, "Update", text)
    await hear(ear, "EagerEndOfTurn", text)
    await asyncio.sleep(0.02)
    await hear(ear, "EndOfTurn", text)


# ---- The call page


class Caller:
    """The call page: plays sound (instantly unless `slow`) and reports back."""

    def __init__(self, ws: ClientConnection, slow: bool) -> None:
        self.ws = ws
        self.slow = slow
        self.events: list[dict[str, Any]] = []
        self.lines: dict[int, dict[str, Any]] = {}
        self.state = ""
        self.gen = 0
        self.audio = 0
        self.ear: ServerConnection
        self._sound: dict[int, int] = {}
        self._reader = asyncio.create_task(self._read())

    async def _read(self) -> None:
        try:
            async for data in self.ws:
                if isinstance(data, bytes):
                    self.gen = int.from_bytes(data[:4], "little")
                    self.audio += len(data) - 8
                    new = self.gen not in self._sound
                    self._sound[self.gen] = self._sound.get(self.gen, 0) + len(data) - 8
                    if new:
                        await self.send(t="playing", gen=self.gen)
                    continue
                m = json.loads(data)
                self.events.append(m)
                if m["t"] == "state":
                    self.state = m["state"]
                elif m["t"] == "line":
                    self.lines[m["id"]] = m
                elif m["t"] == "say_local":
                    self.gen = m["gen"]
                    await self.send(t="playing", gen=self.gen)
                elif m["t"] == "audio_end" and not self.slow:
                    await self.send(t="done", gen=m["gen"])
        except ConnectionClosed:
            pass

    async def send(self, **message: Any) -> None:
        await self.ws.send(json.dumps(message))

    async def say(self, text: str) -> None:
        await say(self.ear, text)

    async def type(self, text: str) -> None:
        await self.send(t="text", text=text)

    @property
    def phone_box(self) -> tuple[bool, str]:
        """Whether the page is showing the box for the phone number, and what is in it."""
        boxes = [e for e in self.events if e["t"] == "phone_box"]
        return (boxes[-1]["open"], boxes[-1]["value"]) if boxes else (False, "")

    async def hear(self, event: str, text: str) -> None:
        await hear(self.ear, event, text)

    def agent(self) -> list[str]:
        return [x["text"] for x in self.lines.values() if x["role"] == "agent"]

    @property
    def last(self) -> str:
        """The receptionist's last words."""
        return (self.agent() or [""])[-1]

    def played_ms(self, gen: int) -> float:
        """How long the sound of one reply is, at 24,000 samples a second."""
        return self._sound[gen] / 48

    def got(self, kind: str, **values: Any) -> bool:
        return any(e["t"] == kind and all(e.get(k) == v for k, v in values.items()) for e in self.events)

    async def answered(self, pattern: str, *, listening: bool = True) -> None:
        """Waits until she has said something like `pattern` and is listening again."""
        await until(
            f"/{pattern}/, but she said: {self.last}",
            lambda: re.search(pattern, self.last) and (not listening or self.state == "listening"),
        )

    async def close(self) -> None:
        await self.ws.close()
        self._reader.cancel()


async def call_page(port: int, *, mic: bool = True, slow: bool = False) -> Caller:
    c = Caller(await connect(f"ws://127.0.0.1:{port}/ws/call", compression=None), slow)
    await c.send(t="start", mic=mic)
    return c


# ---- Everything together


@dataclass
class Clinic:
    port: int
    speech: FakeDeepgram
    ai: FakeAi
    backup: FakeAi
    calls: list[Caller] = field(default_factory=list)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def think(self, brain: Callable[[Messages], Says]) -> None:
        """Decides what the main AI model answers. Requests without tools are the summary written after a call, which
        can arrive during the next test."""
        self.ai.brain = lambda m, body: brain(m) if body.get("tools") else Says("Asked about parking.")

    async def call(self, *, mic: bool = True, slow: bool = False) -> Caller:
        """Calls the clinic and waits for the greeting."""
        ears = len(self.speech.ears)
        c = await call_page(self.port, mic=mic, slow=slow)
        self.calls.append(c)
        if mic:
            await until("hearing to connect", lambda: len(self.speech.ears) > ears)
            c.ear = self.speech.ears[-1]
        await until("the greeting", lambda: c.state == "listening" and c.agent())
        return c


@asynccontextmanager
async def open_clinic(database: str = ":memory:", port: int = 0) -> AsyncIterator[Clinic]:
    speech = FakeDeepgram()
    ai = FakeAi(lambda m, body: Says("Okay."))
    backup = FakeAi(lambda m, body: Says("Backup here."))

    def quiet(app: Starlette) -> uvicorn.Config:
        return uvicorn.Config(app, port=0, log_level="error", lifespan="off")

    ears: Server
    async with (
        serve(speech.connection, "127.0.0.1", 0, compression=None) as ears,
        running(quiet(ai.app)) as ai_port,
        running(quiet(backup.app)) as backup_port,
    ):
        config.deepgram.url = f"ws://127.0.0.1:{next(iter(ears.sockets)).getsockname()[1]}"
        config.groq.url = f"http://127.0.0.1:{ai_port}"
        config.gemini.url = f"http://127.0.0.1:{backup_port}"
        llm.load_providers()
        async with running(server_config(create_app(database), port)) as app_port:
            yield Clinic(app_port, speech, ai, backup)
