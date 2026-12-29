"""Sockets whose sends never wait. The call code is a set of quick events, so it must not pause in the middle of one."""

import asyncio
import json
import logging
import ssl
from collections.abc import Callable
from functools import cache
from typing import Any, Literal

from fastapi import WebSocket
from starlette.websockets import WebSocketDisconnect, WebSocketState
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import WebSocketException

Data = str | bytes


def to_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


@cache
def secure() -> ssl.SSLContext:
    """The certificates to trust. Reading them takes up to a third of a second, which every call in progress would feel,
    so it is done once, when the server starts."""
    return ssl.create_default_context()


class BrowserSocket:
    """A page connected to this server."""

    def __init__(self, ws: WebSocket) -> None:
        self._ws = ws
        self._outbox: asyncio.Queue[Data | None] = asyncio.Queue()
        self._writer = asyncio.create_task(self._write())
        self._close_code = 1000

    @property
    def is_open(self) -> bool:
        return not self._writer.done()

    def send(self, message: dict[str, Any]) -> None:
        if self.is_open:
            self._outbox.put_nowait(to_json(message))

    def send_audio(self, generation: int, rate: int, pcm: bytes) -> None:
        """Sound for the page to play. The header says which reply it belongs to."""
        if self.is_open:
            head = generation.to_bytes(4, "little") + rate.to_bytes(4, "little")
            self._outbox.put_nowait(head + pcm)

    def close(self, code: int = 1000) -> None:
        """Closes once everything already sent has gone out."""
        self._close_code = code
        self._outbox.put_nowait(None)

    async def _write(self) -> None:
        try:
            while (data := await self._outbox.get()) is not None:
                if isinstance(data, str):
                    await self._ws.send_text(data)
                else:
                    await self._ws.send_bytes(data)
            await self._ws.close(self._close_code)
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass  # The page has gone. The reader below notices as well.

    async def read(self, on_message: Callable[[dict[str, Any]], None], on_audio: Callable[[bytes], None]) -> None:
        """Handles messages until the page disconnects."""
        try:
            while self._ws.client_state is WebSocketState.CONNECTED:
                event = await self._ws.receive()
                if event["type"] == "websocket.disconnect":
                    return
                if event.get("bytes") is not None:
                    on_audio(event["bytes"])
                    continue
                try:
                    message = json.loads(event["text"])
                except ValueError:
                    continue
                if isinstance(message, dict):
                    on_message(message)
        finally:
            self._writer.cancel()


class ServiceSocket:
    """A connection to a speech service."""

    def __init__(
        self,
        url: str,
        key: str,
        *,
        log: logging.Logger,
        open_timeout: float,
        on_open: Callable[[], None],
        on_message: Callable[[Data], None],
        on_close: Callable[[], None],
    ) -> None:
        self.state: Literal["connecting", "open", "closed"] = "connecting"
        self._url = url
        self._headers = {"Authorization": f"Token {key}"}
        self._log = log
        self._open_timeout = open_timeout
        self._on_open = on_open
        self._on_message = on_message
        self._on_close = on_close
        self._outbox: asyncio.Queue[Data | None] = asyncio.Queue()
        self._ws: ClientConnection | None = None
        self._task = asyncio.create_task(self._run())

    def send(self, data: Data) -> None:
        if self.state == "open":
            self._outbox.put_nowait(data)

    def close(self) -> None:
        """Closes once everything already sent has gone out."""
        if self.state == "connecting":
            self._task.cancel()
        self._outbox.put_nowait(None)

    def terminate(self) -> None:
        """Drops the connection at once."""
        if self._ws:
            self._ws.transport.abort()

    async def _run(self) -> None:
        try:
            ws = await connect(
                self._url,
                additional_headers=self._headers,
                ssl=secure() if self._url.startswith("wss:") else None,
                open_timeout=self._open_timeout,
                close_timeout=2,
                compression=None,
                ping_interval=None,
                max_size=None,
            )
        except asyncio.CancelledError:
            self.state = "closed"
            raise
        except (OSError, WebSocketException) as e:
            self._log.warning("could not connect: %s", e or type(e).__name__)
            self.state = "closed"
            self._on_close()
            return
        self._ws = ws
        self.state = "open"
        writer = asyncio.create_task(self._write(ws))
        try:
            self._on_open()
            async for data in ws:
                try:
                    self._on_message(data)
                except Exception:
                    self._log.exception("a message could not be handled")
        except (OSError, WebSocketException):
            pass  # Handled by on_close, the same as an ordinary end.
        finally:
            self.state = "closed"
            writer.cancel()
        self._on_close()

    async def _write(self, ws: ClientConnection) -> None:
        try:
            while (data := await self._outbox.get()) is not None:
                await ws.send(data)
            await ws.close()
        except (OSError, WebSocketException):
            pass  # The reader notices as well.
