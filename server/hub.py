"""Everything live: the calls in progress and the dashboards watching them."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

from .channel import BrowserSocket
from .timers import Timer

if TYPE_CHECKING:
    from .session import CallSession

calls: dict[str, CallSession] = {}


@dataclass(eq=False)
class Desk:
    """A signed-in member of staff with the dashboard open."""

    ws: BrowserSocket
    name: str
    available: bool = False
    call_id: str | None = None


desks: list[Desk] = []


def _tell_all(message: dict[str, Any]) -> None:
    for d in desks:
        d.ws.send(message)


def staff_available() -> bool:
    return any(d.available and not d.call_id for d in desks)


_refresh = Timer()
_queued = False


def changed() -> None:
    """Tells dashboards to refresh, at most ten times a second."""
    global _queued
    if not _queued:
        _queued = True
        _refresh.start(100, _send_live)


def _send_live() -> None:
    global _queued
    _queued = False
    live = [
        {"id": c.id, "state": c.state, "caller": c.caller, "startedAt": c.started_at, "mic": c.mic}
        for c in calls.values()
    ]
    _tell_all({"t": "live", "calls": live})


def alert(kind: Literal["emergency", "waiting"], call_id: str, text: str) -> None:
    _tell_all({"t": "alert", "kind": kind, "callId": call_id, "text": text})


def line(call_id: str, said: dict[str, Any]) -> None:
    _tell_all({"t": "line", "callId": call_id, "line": said})


def add(call: CallSession) -> None:
    calls[call.id] = call
    changed()


def remove(call: CallSession) -> None:
    calls.pop(call.id, None)
    for d in desks:
        if d.call_id == call.id:
            d.call_id = None
    changed()


async def serve_desk(ws: BrowserSocket, name: str, still_signed_in: Callable[[], bool]) -> None:
    """Runs until the dashboard is closed."""
    desk = Desk(ws, name)
    desks.append(desk)
    changed()

    def on_audio(pcm: bytes) -> None:
        call = calls.get(desk.call_id or "")
        if call:
            call.on_staff_audio(desk, pcm)

    def on_message(m: dict[str, Any]) -> None:
        if not still_signed_in():
            ws.close(4001)
            return
        call = calls.get(desk.call_id or "")
        match m.get("t"):
            case "available":
                desk.available = m.get("on") is True
                changed()
            case "join" if not desk.call_id:
                wanted = calls.get(str(m.get("callId")))
                if wanted and wanted.join(desk):
                    desk.call_id = wanted.id
                    ws.send({"t": "joined", "callId": wanted.id})
                else:
                    ws.send({"t": "join_failed"})
            case "leave" if desk.call_id:
                left = desk.call_id
                desk.call_id = None
                if call:
                    call.leave(desk)
                ws.send({"t": "call_ended", "callId": left})
            case "hangup" if call:
                call.end()

    try:
        await ws.read(on_message, on_audio)
    finally:
        desks.remove(desk)
        call = calls.get(desk.call_id or "")
        if call:
            call.leave(desk)
        changed()
