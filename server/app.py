"""The web server: pages, API, and the two live connections (calls and dashboards)."""

import asyncio
import logging
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, PlainTextResponse, Response
from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from . import hub, llm
from .api import delete_old_calls, error_response, explain, public, staff
from .auth import sync_admin, who_is
from .booking import BookingError, run_schedule
from .channel import BrowserSocket, secure
from .config import ROOT, config
from .db import open_database, run
from .saved_voice import keep_sentences_saved
from .seed import seed
from .session import CallSession, finish_all_records

log = logging.getLogger("server")

PAGES = ROOT / "dist"
TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2",
    ".svg": "image/svg+xml", ".png": "image/png", ".txt": "text/plain",
}  # fmt: skip
MAX_BODY = 200_000


def same_origin(headers: Mapping[str, str]) -> bool:
    """Requests must come from our own pages, not another site open in the same browser."""
    origin = headers.get("origin")
    return not origin or urlsplit(origin).netloc == headers.get("host")


class Guard:
    """Checks every request before it reaches the API, and adds the safety headers to every answer."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        is_api = scope["path"].startswith("/api/")
        changes = scope["method"] not in ("GET", "HEAD")

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["X-Frame-Options"] = "DENY"
                headers["Referrer-Policy"] = "same-origin"
                if is_api:
                    headers["Cache-Control"] = "no-store"
                if is_api and changes and message["status"] < 400:
                    hub.changed()
            await send(message)

        if is_api and changes:
            headers = Headers(scope=scope)
            if not same_origin(headers):
                await error_response(403, "Not allowed.")(scope, receive, send_with_headers)
                return
            if scope["method"] != "DELETE":
                if not headers.get("content-type", "").startswith("application/json"):
                    await error_response(415, "Send JSON.")(scope, receive, send_with_headers)
                    return
                body = await self._read(receive)
                if body is None:
                    await error_response(413, "That is too much data.")(scope, receive, send_with_headers)
                    return
                receive = self._replay(body, receive)
        await self.app(scope, receive, send_with_headers)

    @staticmethod
    async def _read(receive: Receive) -> bytes | None:
        body = b""
        while True:
            message = await receive()
            part: bytes = message.get("body", b"")
            body += part
            if len(body) > MAX_BODY:
                return None
            if not message.get("more_body"):
                return body

    @staticmethod
    def _replay(body: bytes, receive: Receive) -> Receive:
        waiting: list[Message] = [{"type": "http.request", "body": body, "more_body": False}]

        async def again() -> Message:
            return waiting.pop() if waiting else await receive()

        return again


async def _repeat(seconds: float, job: Callable[[], None]) -> None:
    while True:
        try:
            job()
        except Exception:
            log.exception("a scheduled job failed")
        await asyncio.sleep(seconds)


def _on_loop_error(loop: asyncio.AbstractEventLoop, context: dict[str, Any]) -> None:
    """On Windows, Python reports an error each time a browser closes a connection abruptly. That is not a problem."""
    if not isinstance(context.get("exception"), ConnectionResetError):
        loop.default_exception_handler(context)


@asynccontextmanager
async def _running(_: FastAPI) -> AsyncIterator[None]:
    asyncio.get_running_loop().set_exception_handler(_on_loop_error)
    secure()
    jobs = [
        asyncio.create_task(_repeat(60, run_schedule)),
        asyncio.create_task(_repeat(6 * 3600, delete_old_calls)),
    ]
    if config.save_voice and config.deepgram.key:
        jobs.append(asyncio.create_task(keep_sentences_saved()))
    yield
    for job in jobs:
        job.cancel()
    for call in list(hub.calls.values()):
        call.end()
    await finish_all_records()
    await llm.close_connections()


def create_app(database: str | None = None) -> FastAPI:
    open_database(database)
    seed()
    sync_admin()
    # Calls cut off by a restart can't be resumed.
    run(
        "UPDATE calls SET seconds = 0, outcome = 'cut off', summary = 'The server restarted during this call.' "
        "WHERE seconds IS NULL"
    )
    app = FastAPI(lifespan=_running, openapi_url=None)
    app.add_middleware(Guard)
    app.include_router(public)
    app.include_router(staff)
    app.add_exception_handler(HTTPException, _on_http_error)
    app.add_exception_handler(RequestValidationError, _on_bad_input)
    app.add_exception_handler(BookingError, _on_booking_error)
    app.add_exception_handler(Exception, _on_crash)
    app.add_api_websocket_route("/ws/call", call_socket)
    app.add_api_websocket_route("/ws/desk", desk_socket)
    app.add_api_route("/{path:path}", page, methods=["GET", "HEAD"])
    return app


async def _on_http_error(_: Request, e: Exception) -> Response:
    assert isinstance(e, HTTPException)
    return error_response(e.status_code, str(e.detail))


async def _on_bad_input(_: Request, e: Exception) -> Response:
    assert isinstance(e, RequestValidationError)
    return error_response(400, explain(e.errors()[0]))


async def _on_booking_error(_: Request, e: Exception) -> Response:
    return error_response(409, str(e))


async def _on_crash(_: Request, e: Exception) -> Response:
    return error_response(500, "Something went wrong.")


async def page(path: str) -> Response:
    """The built pages. Any other address gets the front page, which shows the right screen itself."""
    if path.startswith("api/"):
        return error_response(404, "Not found.")
    file: Path = (PAGES / path).resolve()
    if not (file.is_relative_to(PAGES) and file.is_file()):
        file = PAGES / "index.html"
        if not file.is_file():
            return PlainTextResponse('The pages are not built yet. Run "npm install", then "npm run build".', 503)
    # Built files have their contents in their name, so they never change.
    keep = "public, max-age=31536000, immutable" if file.parent.name == "assets" else "no-cache"
    media_type = TYPES.get(file.suffix, "application/octet-stream")
    return FileResponse(file, media_type=media_type, headers={"Cache-Control": keep})


async def call_socket(ws: WebSocket) -> None:
    if not same_origin(ws.headers):
        await ws.close()  # Before accepting, this answers 403.
        return
    await ws.accept()
    client = BrowserSocket(ws)
    call: CallSession | None = None

    def on_message(m: dict[str, Any]) -> None:
        nonlocal call
        if call:
            call.on_client_message(m)
        elif m.get("t") == "start":
            if len(hub.calls) >= config.max_live_calls:
                client.send({"t": "busy"})
                client.close()
                return
            call = CallSession(client, mic=m.get("mic") is True)
            hub.add(call)

    def on_audio(pcm: bytes) -> None:
        if call:
            call.on_mic_audio(pcm)

    try:
        await client.read(on_message, on_audio)
    finally:
        if call:
            call.end()


async def desk_socket(ws: WebSocket) -> None:
    me = who_is(ws.headers)
    if not me or not same_origin(ws.headers):
        await ws.close()
        return
    await ws.accept()
    await hub.serve_desk(BrowserSocket(ws), me["name"], lambda: who_is(ws.headers) is not None)
