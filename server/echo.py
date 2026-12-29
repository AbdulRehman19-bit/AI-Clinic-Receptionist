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
    for start in range(len(s) if h else 0):
        begins = _same(h[0], s[start], count == 1) or (count > 1 and _same(h[1], s[start], count == 2))
        if not begins:
            continue
        at = start
        matched = end = missed = 0
        for i, word in enumerate(h):
            # After a few misheard words, look further ahead, but only for a word that is long enough to be sure of.
            reach = min(len(s), at + 4 + missed * 2)
            hit = next(
                (
                    j for j in range(at, reach)
                    if _same(word, s[j], i == count - 1) and (missed < 2 or len(word) >= 4)
                ),
                None,
            )  # fmt: skip
            if hit is None:
                missed += 1
                continue
            at = hit + 1
            matched += 1
            end = i + 1
            missed = 0
        if matched > best_matched:
            best_matched, best_end = matched, end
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
