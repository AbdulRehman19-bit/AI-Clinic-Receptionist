"""Short timers and exact durations."""

import asyncio
import time
from collections.abc import Callable


def ms() -> float:
    """Milliseconds from a fixed point. Finer than the wall clock, which moves in steps of 15 ms on Windows."""
    return time.perf_counter() * 1000


class Timer:
    """Runs something later. Starting it again replaces what was waiting."""

    def __init__(self) -> None:
        self._handle: asyncio.TimerHandle | None = None

    def start(self, after_ms: float, action: Callable[[], None]) -> None:
        self.stop()
        self._handle = asyncio.get_running_loop().call_later(after_ms / 1000, action)

    def stop(self) -> None:
        if self._handle:
            self._handle.cancel()
            self._handle = None
