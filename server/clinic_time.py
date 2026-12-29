"""Clinic dates and times, and how they are said aloud.

Appointments use the clinic's own wall-clock time as "YYYY-MM-DDTHH:MM", so they sort and compare as text.
"""

import re
from collections.abc import Iterable
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from .config import config

ZONE = ZoneInfo(config.timezone) if config.timezone else None


class Clock:
    """The current moment. Tests replace `now`."""

    def now(self) -> datetime:
        return datetime.now(UTC)

    def ms(self) -> int:
        return int(self.now().timestamp() * 1000)


clock = Clock()


def now_local(moment: datetime | None = None) -> str:
    return (moment or clock.now()).astimezone(ZONE).strftime("%Y-%m-%dT%H:%M")


def today() -> str:
    return now_local()[:10]


def add_minutes(local: str, n: int) -> str:
    return (datetime.fromisoformat(local) + timedelta(minutes=n)).isoformat()[:16]


def add_days(day: str, n: int) -> str:
    return (date.fromisoformat(day) + timedelta(days=n)).isoformat()


def weekday(day: str) -> int:
    """0 is Sunday."""
    return date.fromisoformat(day[:10]).isoweekday() % 7


def to_minutes(hhmm: str) -> int:
    return int(hhmm[:2]) * 60 + int(hhmm[3:5])


def to_hhmm(minutes: int) -> str:
    return f"{minutes // 60:02}:{minutes % 60:02}"


def is_date(s: str) -> bool:
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", s):
        return False
    try:
        date.fromisoformat(s)
    except ValueError:
        return False
    return True


def is_time(s: str) -> bool:
    return re.fullmatch(r"([01][0-9]|2[0-3]):[0-5][0-9]", s) is not None


def is_local_time(s: str) -> bool:
    return len(s) == 16 and s[10] == "T" and is_date(s[:10]) and is_time(s[11:])


WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]  # fmt: skip


def say_time(hhmm: str) -> str:
    m = to_minutes(hhmm)
    hour = m // 60 % 12 or 12
    minutes = f":{m % 60:02}" if m % 60 else ""
    return f"{hour}{minutes} {'AM' if m < 720 else 'PM'}"


def say_date(day: str) -> str:
    name = f"{WEEKDAYS[weekday(day)]}, {MONTHS[int(day[5:7]) - 1]} {int(day[8:10])}"
    if day == today():
        return f"today, {name}"
    if day == add_days(today(), 1):
        return f"tomorrow, {name}"
    return name


def say_birth_date(d: str) -> str:
    return f"{MONTHS[int(d[5:7]) - 1]} {int(d[8:10])}, {d[:4]}"


def say_phone(digits: str) -> str:
    """Digits in small groups, the way people read a number out: "5 5 5, 0 1 4 2"."""
    if len(digits) <= 7:
        groups = [digits[:3], digits[3:]]
    else:
        # Threes from the right, so a leftover digit joins the first group: 0336, 676, 6760.
        start = digits[:-4]
        first = len(start) % 3 + 3 if len(start) % 3 == 1 else len(start) % 3 or 3
        groups = [start[:first], *(start[i : i + 3] for i in range(first, len(start), 3)), digits[-4:]]
    return ", ".join(" ".join(g) for g in groups)


def say_when(local: str) -> str:
    return f"{say_date(local[:10])} at {say_time(local[11:])}"


def say_times(starts: Iterable[str]) -> str:
    """Times to offer, without repeating the day: "tomorrow at 1:30 PM or 4:30 PM, or Friday, January 1 at 9 AM"."""
    by_day: dict[str, list[str]] = {}
    for s in starts:
        by_day.setdefault(s[:10], []).append(say_time(s[11:]))
    said = []
    for day, times in by_day.items():
        name = "today" if day == today() else "tomorrow" if day == add_days(today(), 1) else say_date(day)
        said.append(f"{name} at {' or '.join(times)}")
    return ", or ".join(said)
