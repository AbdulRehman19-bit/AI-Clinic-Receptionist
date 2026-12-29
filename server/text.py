"""Prepares text to be spoken, and text to be read on screen."""

from collections.abc import Callable

import regex


def for_speech(text: str) -> str:
    """Removes formatting a voice would read out or stumble on."""
    text = regex.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = regex.sub(r"[*_#`~]+", "", text)
    text = regex.sub(r"(?m)^\s*[-•]\s+", "", text)
    text = regex.sub(r"\s*\n+\s*", " ", text)
    text = regex.sub(r"\p{Extended_Pictographic}", "", text)
    return regex.sub(r" {2,}", " ", text)


def for_reading(text: str) -> str:
    """Digits are spaced out so the voice reads them one by one. On screen they belong together:
    "5 5 5, 0 1 4 2" is "555 0142"."""

    def join(m: regex.Match[str]) -> str:
        if len(regex.sub(r"\D", "", m[0])) < 3:
            return m[0]
        return regex.sub(r"(\d) (?=\d)", r"\1", m[0]).replace(", ", " ")

    return regex.sub(r"\b\d(?: \d)+(?:, \d(?: \d)+)*\b", join, text)


ORDINALS = {"1st": "first", "2nd": "second", "3rd": "third"}


def tidy_heard(text: str) -> str:
    """Speech recognition writes "the first one" as "the 1st 1"."""
    text = regex.sub(r"(?i)\b(1st|2nd|3rd) 1\b(?! \d)", lambda m: f"{ORDINALS[m[1].lower()]} one", text)
    text = regex.sub(
        r"(?i)\b1st (?=(name|time|thing|visit|appointment|available|slot|option)\b)", "first ", text
    )  # fmt: skip
    return regex.sub(r"(?i)\b(that|this|last|earlier|later|next) 1\b(?! \d)", r"\1 one", text)


ABBREVIATION = regex.compile(r"(?i)\b(dr|mr|mrs|ms|st|no|vs|a\.m|p\.m)\.\Z")
# Only cut before a space: "2:30", "Dr. Ahmed" and "$40.50" must stay whole.
ENDS = regex.compile(r"""[.!?]["')]*\s|[,;:—]\s|\n""")


class Chunker:
    """Cuts the model's stream into pieces to speak. The first piece is short so speech starts early."""

    def __init__(self, emit: Callable[[str], None]) -> None:
        self._emit = emit
        self._buffer = ""
        self._first = True

    def push(self, delta: str) -> None:
        self._buffer += delta
        while (cut := self._find_cut()) is not None:
            self._out(self._buffer[:cut])
            self._buffer = self._buffer[cut:]

    def _find_cut(self) -> int | None:
        for m in ENDS.finditer(self._buffer):
            soft = m[0][0] in ",;:—"
            if soft and not (self._first and m.start() >= 24):
                continue
            if ABBREVIATION.search(self._buffer[: m.start() + 1]):
                continue
            return m.end()
        return None

    def _out(self, raw: str) -> None:
        text = for_speech(raw)
        if not text.strip():
            return
        self._first = False
        self._emit(text.rstrip() + " ")

    def end(self) -> None:
        self._out(self._buffer)
        self._buffer = ""
