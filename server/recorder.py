"""Records a call."""

import wave

import numpy as np

from .config import config
from .timers import ms

RATE = 16000


class Recorder:
    """Builds a stereo recording on one timeline: caller on the left, clinic on the right."""

    def __init__(self) -> None:
        self._started = ms()
        self._sound = np.zeros((RATE * 60, 2), "<i2")
        self._left_end = 0
        self._right_end = 0

    def _now(self) -> int:
        return int((ms() - self._started) * RATE / 1000)

    def _put(self, side: int, at: int, samples: np.ndarray) -> int:
        end = at + len(samples)
        if end > len(self._sound):
            bigger = np.zeros((max(end, len(self._sound) * 2), 2), "<i2")
            bigger[: len(self._sound)] = self._sound
            self._sound = bigger
        self._sound[at:end, side] = samples
        return end

    def caller(self, pcm: bytes) -> None:
        samples = np.frombuffer(pcm, "<i2", count=len(pcm) // 2)
        latest = self._now() - len(samples)
        # Sound arrives in an even stream. After a gap, carry on from the present.
        at = self._left_end if self._left_end >= latest - RATE // 2 else latest
        self._left_end = self._put(0, at, samples)

    def clinic(self, pcm: bytes, rate: int) -> None:
        samples = np.frombuffer(pcm, "<i2", count=len(pcm) // 2)
        wanted = np.arange(len(samples) * RATE // rate) * rate // RATE
        self._right_end = self._put(1, max(self._right_end, self._now()), samples[wanted])

    def cut(self) -> None:
        """The caller interrupted, so audio that was queued past this moment was never heard."""
        now = self._now()
        if self._right_end > now:
            self._sound[now : self._right_end, 1] = 0
            self._right_end = now

    def save(self, call_id: str) -> bool:
        used = max(self._left_end, self._right_end)
        if used < RATE:
            return False
        folder = config.data_dir / "recordings"
        folder.mkdir(parents=True, exist_ok=True)
        with wave.open(str(folder / f"{call_id}.wav"), "wb") as f:
            f.setnchannels(2)
            f.setsampwidth(2)
            f.setframerate(RATE)
            f.writeframes(self._sound[:used].tobytes())
        return True
