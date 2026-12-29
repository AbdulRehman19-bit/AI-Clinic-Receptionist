"""Spots emergencies, and sounds that are not words.

This runs on the caller's words before the AI model sees them, so an emergency never waits on it or depends on it.
"""

import re

# Each group is one pattern: only its first match in a sentence is checked for "no" in front of it.
SIGNS = [
    # Heart
    (
        r"\b(chest|heart) (pain|pains|pressure|tightness)\b",
        r"\bpain in (my|his|her|the|their) chest\b",
        r"\bchest (is )?(hurts|hurting|tight)\b",
    ),
    # Heart attack or stroke
    (r"\b(heart attack|cardiac arrest|having a stroke)\b",),
    # Breathing
    (
        r"\b(can't|cannot|can not|can barely|struggling to|unable to|not able to|trouble|difficulty|hard to) breath(e|ing)?\b",
        r"\b(not|isn't|stopped|short of|shortness of) breath(ing)?\b",
        r"\bgasping\b",
    ),
    # Bleeding
    (
        r"\bbleeding (a lot|heavily|badly|out|and (it )?won't stop)\b",
        r"\b(heavy|severe|uncontrolled) bleeding\b",
        r"\bwon't stop bleeding\b",
        r"\b(coughing|vomiting|throwing up) (up )?blood\b",
    ),
    # Not responding
    (r"\b(unconscious|unresponsive|passed out|collapsed|won't wake up|not waking up|not responding)\b",),
    # Signs of a stroke
    (
        r"\b(face|mouth) (is )?droop(ing|ed|y)?\b",
        r"\bslurr(ed|ing)\b.*\b(speech|words)\b",
        r"\bspeech is slurred\b",
        r"\bcan't (move|feel) (my|his|her|their) (arm|leg|face|left|right)\b",
        r"\bsudden (numbness|weakness)\b",
    ),
    # Seizure
    (
        r"\b(having|had|in) an? seizure\b",
        r"\bseizing\b",
        r"\bconvulsi(on|ons|ng)\b",
    ),
    # Self-harm
    (
        r"\b(kill|killing|hurt|harm) (myself|himself|herself|themselves)\b",
        r"\bsuicid(e|al)\b",
        r"\bend (my|his|her) life\b",
        r"\bdon't want to live\b",
        r"\bwant to die\b",
    ),
    # Overdose or poison
    (
        r"\boverdos(e|ed|ing)\b",
        r"\b(took|swallowed) too many\b",
        r"\b(swallowed|drank) (bleach|poison)\b",
        r"\bpoisoned\b",
    ),
    # Allergic reaction
    (
        r"\b(throat|tongue) (is )?(closing|swelling|swollen)\b",
        r"\banaphyla",
    ),
    # Choking
    (
        r"\b(is|he's|she's|baby's|child's) choking\b",
        r"\bturning blue\b",
    ),
]
SIGN = [re.compile("|".join(group)) for group in SIGNS]
NEGATED = re.compile(
    r"\b(no|not|without|never|don't have|doesn't have|didn't have|isn't|wasn't|haven't had)\s+(any\s+|a\s+|an\s+|having\s+)?(\w+\s+){0,2}$",
    re.ASCII,
)
PAST = re.compile(
    r"\b(years? ago|months? ago|last (year|month)|in the past|used to|history of|when (i|he|she) was|follow.?up|check.?up after|back in (19|20)\d\d)\b"
)


def is_emergency(said: str) -> bool:
    text = re.sub("[’`]", "'", said.lower())
    for clause in re.split(r"[.!?;]|\bbut\b", text):
        if PAST.search(clause):
            continue
        for sign in SIGN:
            m = sign.search(clause)
            if m and not NEGATED.search(clause[: m.start()]):
                return True
    return False


FILLER = re.compile(r"um+|uh+|er+|erm|hm+|mm+|ah+|oh")
LISTENING = re.compile(r"mm-?hm+|uh-?huh|mhm+|right|i see|got it")


def _words(text: str) -> str:
    return re.sub(r"[^a-z' -]", "", text.lower()).strip()


def is_filler(text: str) -> bool:
    """A sound with no meaning at all, such as "um"."""
    if not text.strip():
        return True
    words = _words(text).split()
    return bool(words) and all(FILLER.fullmatch(w) for w in words)


def is_listening_noise(text: str) -> bool:
    """Something people say to show they are listening, which should not cut off the speaker."""
    return is_filler(text) or LISTENING.fullmatch(_words(text)) is not None
