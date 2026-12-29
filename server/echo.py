"""Tells the caller's voice from the receptionist's own voice, and from background noise.

Without headphones, the receptionist's voice can leak back into the microphone and be recognised as the caller.
Browsers remove most of it, but not always, so her own words are also recognised here and taken out.
"""

from collections import deque
from dataclasses import dataclass

import numpy as np
import regex

NUMBER = {
    w: str(i)
    for i, w in enumerate(["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"])
}  # fmt: skip
WORD = regex.compile(r"[\p{L}\d']+")


def _straight_quotes(text: str) -> str:
    return regex.sub("[’`]", "'", text)


def _words_of(text: str) -> list[str]:
    return [NUMBER.get(w, w) for w in WORD.findall(_straight_quotes(text.lower()))]


def count_words(text: str) -> int:
    return len(WORD.findall(_straight_quotes(text)))


def _same(heard: str, said: str, last: bool) -> bool:
    """The same word, allowing for a word that is still being heard and small mishearings."""
    if heard == said:
        return True
    if last and len(heard) >= 2 and said.startswith(heard):
        return True
    if len(heard) < 4 or len(said) < 4:
        return False
    stem = min(len(heard), len(said)) - 1
    return heard[:stem] == said[:stem]


@dataclass
class Split:
    matched: int
    total: int
    rest: str


def split_echo(heard: str, said: str) -> Split:
    """Splits what was heard into the receptionist's own words at the start, and whatever the caller added after."""
    h = _words_of(heard)
    s = _words_of(said)
    count = len(h)
    best_matched = best_end = 0
    # The pairs of matching words so far, each with the longest run of matches that ends there.
    runs: list[tuple[int, int, int]] = []
    for i, word in enumerate(h):
        found = []
        for j, own in enumerate(s):
            if not _same(word, own, i == count - 1):
                continue
            longest = 1 if i < 2 else 0
            for before, at, length in runs:
                missed = i - before - 1
                # After a few misheard words, look further ahead, but only for a word long enough to be sure of.
                if at < j <= at + 4 + missed * 2 and (missed < 2 or len(word) >= 4):
                    longest = max(longest, length + 1)
            if longest:
                found.append((i, j, longest))
        runs += found
        matched = max((x[2] for x in found), default=0)
        if matched > best_matched:
            best_matched, best_end = matched, i + 1
    # A few words in common is normal conversation; most of them in the same order is not.
    if best_matched < best_end * 0.6:
        best_matched = best_end = 0
    if not best_matched:
        return Split(0, count, heard)
    # Find where the caller's own words begin in the original text.
    spans = [m.start() for m in WORD.finditer(_straight_quotes(heard))]
    rest = heard[spans[best_end] :] if best_end < len(spans) else ""
    return Split(best_matched, count, rest)


CLEAR_WORD = regex.compile(
    r"(?i)(yes|yeah|no|nope|stop|wait|hold on|sorry|hello|excuse me|help|bye|goodbye|thanks|okay|ok|\d[\d ]*)[.,!? -]*"
)


def is_clear_word(text: str) -> bool:
    """Short words worth stopping for, even when the rest was only echo."""
    return CLEAR_WORD.fullmatch(text.strip()) is not None


class Loudness:
    """How loud the microphone has been, to tell the caller from a television across the room."""

    def __init__(self) -> None:
        self._frames: deque[float] = deque(maxlen=60)
        # How loud the caller usually is, once they have spoken.
        self._usual = 0.0

    def add(self, pcm: bytes) -> None:
        samples = np.frombuffer(pcm, "<i2", count=len(pcm) // 2)[::4].astype(np.float64)
        self._frames.append(float(np.sqrt(np.mean(samples**2))) if len(samples) else 0.0)

    def _peak(self, frames: int) -> float:
        loudest = sorted(list(self._frames)[-frames:], reverse=True)
        return loudest[min(2, len(loudest) - 1)] if loudest else 0.0

    def learn(self) -> None:
        """The caller just finished a turn while the receptionist was quiet."""
        now = self._peak(40)
        self._usual = self._usual * 0.6 + now * 0.4 if self._usual else now

    def is_background(self) -> bool:
        """Much quieter than the caller normally is."""
        return self._usual > 0 and self._peak(12) < self._usual * 0.3

    def __str__(self) -> str:
        return f"level {self._peak(12):.0f} of {self._usual:.0f}"


FRAME_MS = 20
WINDOW = 150  # 3 seconds of frames
MAX_LAG = 45  # Her voice reaches the microphone at most 0.9 seconds later.
DRIFT = 12  # How far, in frames, the page's reports of what it has played may be behind.


def _levels(samples: np.ndarray, size: int) -> list[float]:
    whole = samples[: len(samples) // size * size].reshape(-1, size).astype(np.float64)
    return [float(x) for x in np.sqrt(np.mean(whole**2, axis=1))]


class Leak:
    """Is the receptionist's voice really in the microphone? Compares how the two rise and fall.

    Words alone can't tell: callers repeat hers all the time, as in "yes, tomorrow at 2 PM". In real calls, an echo
    scored 0.85 or more, and a clean microphone never above 0.65.
    """

    def __init__(self) -> None:
        # The levels of the reply being played, and how far into it we are.
        self._reply: list[float] = []
        self._generation = -1
        self._at = 0
        self._her: deque[float] = deque([0.0] * (WINDOW + MAX_LAG), maxlen=WINDOW + MAX_LAG)
        self._mic: deque[float] = deque([0.0] * WINDOW, maxlen=WINDOW)
        self._her_rest = self._mic_rest = np.zeros(0, "<i2")
        self._frames = 0
        # The last 30 seconds of her speaking. An echo is lost for a while when both talk at once, so it is remembered.
        self._scores: deque[float] = deque(maxlen=60)

    def will_play(self, generation: int, pcm: bytes) -> None:
        """Her sound, at 24 kHz, as it is sent to the caller."""
        if generation != self._generation:
            self._generation, self._at = generation, 0
            self._reply.clear()
            self._her_rest = np.zeros(0, "<i2")
        samples = np.concatenate([self._her_rest, np.frombuffer(pcm, "<i2", count=len(pcm) // 2)])
        size = 24 * FRAME_MS
        self._reply.extend(_levels(samples, size))
        self._her_rest = samples[len(samples) // size * size :]

    def _playing_now(self, played_ms: float | None) -> float:
        """How loud she is at this moment. Follows the page's reports, so a stutter in her sound doesn't throw it off."""
        if played_ms is None:
            return 0.0
        reported = int(played_ms / FRAME_MS)
        self._at = max(self._at, reported - DRIFT)
        if self._at >= min(len(self._reply), reported + DRIFT):
            return 0.0
        self._at += 1
        return self._reply[self._at - 1]

    def heard(self, pcm: bytes, played_ms: float | None) -> None:
        """Sound from the microphone, at 16 kHz, and how much of her reply has been played, if she is speaking."""
        samples = np.concatenate([self._mic_rest, np.frombuffer(pcm, "<i2", count=len(pcm) // 2)])
        size = 16 * FRAME_MS
        self._mic_rest = samples[len(samples) // size * size :]
        for level in _levels(samples, size):
            self._mic.append(level)
            self._her.append(self._playing_now(played_ms))
            self._frames += 1
            if self._frames % 25 == 0:
                self._compare()

    def _compare(self) -> None:
        her, mic = np.array(self._her), np.array(self._mic)
        if self._frames < WINDOW or np.mean(her[MAX_LAG:] > 150) < 0.5:
            return
        mic -= mic.mean()
        shifted = np.lib.stride_tricks.sliding_window_view(her, WINDOW)
        shifted = shifted - shifted.mean(axis=1, keepdims=True)
        size = np.sqrt(np.sum(shifted**2, axis=1) * np.sum(mic**2))
        self._scores.append(float(np.max(shifted @ mic / np.maximum(size, 1e-9))) if size.any() else 0.0)

    @property
    def verdict(self) -> bool | None:
        """None until enough of her voice has been played to know."""
        return max(self._scores) >= 0.7 if len(self._scores) >= 4 else None
