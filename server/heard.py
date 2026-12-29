"""Understands simple answers in code.

First, it checks that a phone number or birth date came from the caller and not from the AI model's imagination.
Second, it reads clear answers to simple questions. Anything less than certain returns None and goes to the AI model.
"""

from collections.abc import Sequence
from typing import Any

import regex

UNITS = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
]
ORDINAL_UNITS = [
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
    "sixth",
    "seventh",
    "eighth",
    "ninth",
    "tenth",
    "eleventh",
    "twelfth",
    "thirteenth",
    "fourteenth",
    "fifteenth",
    "sixteenth",
    "seventeenth",
    "eighteenth",
    "nineteenth",
]
TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
NUMBERS = {
    "oh": 0, "o": 0, "twentieth": 20, "thirtieth": 30,
    **{w: i for i, w in enumerate(UNITS)},
    **{w: i for i, w in enumerate(ORDINAL_UNITS, 1)},
    **{w: i * 10 for i, w in enumerate(TENS, 2)},
}  # fmt: skip


def _drop_endings(text: str) -> str:
    """ "5th" becomes "5"."""
    return regex.sub(r"(\d)(st|nd|rd|th)\b", r"\1", text.lower())


def digits_in(text: str) -> str:
    """Every digit in what was said, in order: "June the fifth, nineteen ninety" is "51990"."""
    out: list[str] = []
    repeat = 1
    tens = False
    for w in regex.findall(r"[a-z]+|[0-9]+", _drop_endings(text)):
        if w == "and":
            continue
        if w in ("double", "triple"):
            repeat = 2 if w == "double" else 3
            continue
        digits = w if w[0].isdigit() else str(NUMBERS[w]) if w in NUMBERS else None
        if digits is None:
            if w == "thousand" and out and out[-1] == "2":
                out[-1] = "2000"
            tens = False
            continue
        if tens and len(digits) == 1 and digits != "0":
            out[-1] = str(int(out[-1]) + int(digits))
        elif out and out[-1] == "2000" and len(digits) <= 2:
            out[-1] = str(2000 + int(digits))
        else:
            out.append(digits * repeat)
        tens = w in TENS
        repeat = 1
    return "".join(out)


def said_phone(turns: Sequence[str], phone: str) -> bool:
    return phone[-7:] in digits_in(" . ".join(turns))


def said_birth_date(turns: Sequence[str], dob: str) -> bool:
    """The day and the last two digits of the year must both have been said."""
    said = digits_in(" . ".join(turns))
    day = dob[8:10].lstrip("0")
    return dob[2:4] in said and day in said


def said_name(turns: Sequence[str], name: str) -> bool:
    """At least one part of the name was said, or spelled out letter by letter."""
    said = " ".join(turns).lower()
    words = set(regex.findall(r"\p{L}+", said))
    letters = regex.sub(r"[^\p{L}]", "", said)
    spelled = regex.search(r"(^|\s)\p{L}[\s,.-]+\p{L}[\s,.-]+\p{L}\b", said) is not None
    return any(len(w) > 1 and (w in words or (spelled and w in letters)) for w in regex.split(r"[\s-]+", name.lower()))


# ---- Clear answers to simple questions

MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
POLITE = regex.compile(
    r"\b(sure|okay|ok|yes|yeah|so|um+|uh+|well|please|thanks|thank you|of course|it is|it's|its|that is|that's|is|my"
    r"|the|a|and|number|phone|date|birth|born|birthday|was|i|of|on|in|you can reach me at"
    r"|patient's|patient|his|her|their|he|she|no|sorry|dob)\b"
)
NOT_NAMES = set(
    [
        "yes",
        "no",
        "not",
        "what",
        "why",
        "who",
        "how",
        "when",
        "where",
        "can",
        "could",
        "do",
        "does",
        "is",
        "are",
        "was",
        "the",
        "it",
        "its",
        "a",
        "an",
        "for",
        "wait",
        "hold",
        "sorry",
        "hello",
        "hi",
        "hey",
        "my",
        "me",
        "you",
        "your",
        "i",
        "we",
        "he",
        "she",
        "they",
        "thanks",
        "thank",
        "please",
        "actually",
        "sure",
        "okay",
        "ok",
        "maybe",
        "never",
        "nothing",
        "any",
        "anything",
        "none",
        "nobody",
        "same",
        "just",
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
        "today",
        "tomorrow",
        "doctor",
        "dr",
    ]
)


def _left_over(text: str) -> list[str]:
    """The words that are neither numbers nor politeness."""
    words = regex.findall(r"[a-z']+", POLITE.sub(" ", _drop_endings(text)))
    return [w for w in words if w not in NUMBERS and w not in ("double", "triple", "thousand", "hundred")]


def read_phone(text: str) -> str | None:
    digits = digits_in(text)
    return digits if not _left_over(text) and 7 <= len(digits) <= 15 else None


NUMERIC_DATE = regex.compile(r"(?<!\d)(\d{1,2})[/.-](\d{1,2})[/.-]((?:19|20)\d\d)(?!\d)")


def read_birth_date(text: str) -> str | None:
    rest = _left_over(text)
    m = NUMERIC_DATE.search(text)
    if m and not rest and digits_in(text) == "".join(m.groups()):
        # The month comes first, as in the US, unless it can't. The date is always read back with the month's name.
        month, day = int(m[1]), int(m[2])
        if month > 12:
            month, day = day, month
        return f"{m[3]}-{month:02}-{day:02}" if 1 <= month <= 12 and 1 <= day <= 31 else None
    if len(rest) != 1 or not regex.fullmatch(rf"({'|'.join(MONTHS)})[a-z]*", rest[0]):
        return None
    m = regex.fullmatch(r"([0-9]{1,2})((?:19|20)[0-9][0-9])", digits_in(text))
    return f"{m[2]}-{MONTHS.index(rest[0][:3]) + 1:02}-{int(m[1]):02}" if m else None


NAME_LABEL = (
    r"((my|the|his|her|their|our) )?(patient(['’]?s)? )?((full|complete|first and last) )?name"
    r"( of (the |my )?(patient|son|daughter|child|wife|husband|mother|father))? is"
)
NAME_INTRO = regex.compile(
    r"(?i)^((yes|yeah|sure|okay|um|uh|hi)[,.]? )*"
    rf"({NAME_LABEL}|it's|it is|this is|that's|i'm|i am) "
)


def read_name(text: str) -> str | None:
    return _read_name(text, 2)


def read_single_name(text: str) -> str | None:
    """Some people have only one name. Good enough once they have been asked for the full one twice."""
    return _read_name(regex.sub(r"(?i)\b(just|only)\b ?", "", text).strip(), 1)


def _read_name(text: str, at_least: int) -> str | None:
    words = NAME_INTRO.sub("", regex.sub(r"[.,!]+\Z", "", text.strip())).split()
    if not at_least <= len(words) <= 4:
        return None
    good = all(
        regex.fullmatch(r"\p{Lu}[\p{L}'’-]*\.?", w) and w.lower().removesuffix(".") not in NOT_NAMES for w in words
    )
    return " ".join(words) if good else None


NOT_A_REASON = regex.compile(
    r"(?i)\b(actually|instead|wait|cancel|never ?mind|sorry|change|different|other|repeat|don't know|not sure|person"
    r"|someone|human|what|why|how|can you|could you)\b"
)


def read_reason(text: str) -> str | None:
    """Any plain statement will do as a reason, unless it sounds like a question or a change of mind."""
    t = regex.sub(r"[.!]+\Z", "", text.strip())
    if "?" in t or not 2 <= len(t.split()) <= 25 or NOT_A_REASON.search(t):
        return None
    return t


LABEL = r"(?:(?:my|the|his|her|their|our)\s+)?(?:patient(?:['’]?s)?\s+)?(?:full\s+)?(?:name|date|birth|dob|born|phone|number)\b"
BETWEEN_DETAILS = regex.compile(rf"(?i)[.;]\s+|,?\s+and\s+(?={LABEL}|(?:i|he|she) was born)|,\s+(?={LABEL}|born)")
NAME_THEN_MORE = regex.compile(
    rf"\b(?i:{NAME_LABEL.replace('(', '(?:')}) (\p{{Lu}}[\p{{L}}'’-]+(?: \p{{Lu}}[\p{{L}}'’-]+){{1,3}})"
)
SOMEONE_ELSE = regex.compile(
    r"(?i)\bmy (son|daughter|child|kid|baby|wife|husband|mother|father|mom|mum|dad|brother|sister|friend|parents?)\b"
)


def read_details(text: str, asked: str | None = None) -> tuple[dict[str, str], bool]:
    """The name, phone number and birth date in one answer, in any order, and whether that was all of it.

    "The full name is John Smith, and the date of birth is 12th of January 2004" holds two. A name counts only when it
    is introduced as one, or was just asked for.
    """
    found: dict[str, str] = {}
    only = True
    for part in BETWEEN_DETAILS.split(text):
        part = part.strip()
        if not part:
            continue
        if born := read_birth_date(part):
            found["dob"] = born
        elif phone := read_phone(part):
            found["phone"] = phone
        elif (asked == "name" or regex.search(rf"(?i)\b{NAME_LABEL}\b", part)) and (name := read_name(part)):
            found["name"] = name
        elif m := NAME_THEN_MORE.search(part):
            found["name"] = m[1]
            only = False
        elif _left_over(part) or digits_in(part):
            only = False
    return found, only and bool(found)


def is_for_someone_else(turns: Sequence[str]) -> bool:
    return any(SOMEONE_ELSE.search(t) for t in turns)


YES = (
    "yes|yeah|yep|yup|correct|right|perfect|confirm|absolutely|definitely|sure|go ahead|book it|sounds good"
)  # fmt: skip
YES_ONLY = regex.compile(
    rf"\b({YES}|please|thank you|thanks|that's|that is|that|it's|it is|it|is|all|great|good|fine|okay|ok|and|you can)\b"
)


def _plain(text: str) -> str:
    return " ".join(regex.sub(r"[^a-z' ]", " ", text.lower()).split())


def said_yes(text: str) -> bool:
    return is_still_agreeing(text) and regex.search(rf"\b({YES})\b", _plain(text)) is not None


def is_still_agreeing(text: str) -> bool:
    """Nothing but words of agreement so far, such as the "that is" of "that is right"."""
    t = _plain(text)
    return bool(t) and "?" not in text and not YES_ONLY.sub("", t).strip()


def is_half_answer(text: str, question: str) -> bool:
    """A name, phone number or birth date that stops partway, such as "March 14th" with no year.
    The caller is probably still going."""
    rest = _left_over(text)
    digits = digits_in(text)
    if regex.search(r"(?i)\b(birth|born)\b", question) and len(rest) == 1 and rest[0][:3] in MONTHS:
        return not regex.search(r"(19|20)[0-9][0-9]\Z", digits)
    # "Laura..." when asked for the full name: the surname is probably coming.
    asks_name = regex.search(r"(?i)\b(full|last|first and last) name\b[^?]*\?\s*\Z", question)
    if (
        asks_name
        and regex.fullmatch(r"\p{Lu}[\p{L}'’-]+[.,]?", text.strip())
        and regex.sub(r"[^\p{L}]", "", text.lower()) not in NOT_NAMES
    ):
        return True
    return bool(regex.search(r"(?i)\b(phone|number)\b", question)) and not rest and 0 < len(digits) < 7


FAREWELL = regex.compile(
    r"\b(good ?bye|bye|bye-bye|thank you|thanks|cheers|that is all|that's all|that's it|that is it|nothing else"
    r"|have a (good|nice|great) (day|one|evening|weekend)|you too|see you|take care|no|nope|okay|ok|great|perfect"
    r"|alright|all right|so much|very much|then|for now|and|you|it)\b"
)


def _straight_quotes(text: str) -> str:
    return regex.sub("[’`]", "'", text)


def is_farewell(text: str) -> bool:
    """Nothing but goodbyes and thanks."""
    t = regex.sub(r"[^a-z' ]", " ", _straight_quotes(text.lower()))
    return bool(t.strip()) and "?" not in text and not FAREWELL.sub("", t).strip()


def is_goodbye(text: str) -> bool:
    """The caller is ending the call, and says nothing else."""
    ending = r"(?i)\b(good ?bye|bye|that is all|that's all|that's it|nothing else)\b"
    return is_farewell(text) and regex.search(ending, _straight_quotes(text)) is not None


PROBLEMS = [
    (r"\b(my|our) (son|daughter|child|baby|kid|toddler|little (boy|girl))\b", r"child|paed|pediat"),
    (
        r"\b(bones?|knees?|back pain|back hurts|my (back|neck)|shoulders?|elbows?|ankles?|wrists?|hips?|joints?|sprain(ed)?|fractures?)\b",
        r"bone|joint|orthop",
    ),
    (r"\b(rash(es)?|acne|moles?|eczema|skin)\b", r"skin|derma"),
]


def doctor_for(text: str, doctors: Sequence[dict[str, Any]]) -> int | None:
    """The doctor for a problem the caller named, when it points to exactly one."""
    if regex.search(r"(?i)\b(any|another|different|other) (doctor|one)\b|\b(anyone|someone else)\b", text):
        return None
    for problem, specialty in PROBLEMS:
        if regex.search(problem, text, regex.IGNORECASE):
            found = [d for d in doctors if regex.search(specialty, d["specialty"], regex.IGNORECASE)]
            return int(found[0]["id"]) if len(found) == 1 else None
    return None
