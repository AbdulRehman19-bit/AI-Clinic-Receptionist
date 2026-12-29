"""What the AI model may ask the code to do. It can never change a record directly.

Models sometimes invent details, so a birth date counts only if the caller said it, and a phone number only if they typed
it. Nothing is booked, moved or cancelled until the caller has heard the details and agreed.
"""

import json
import logging
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal, TypeVar, get_type_hints

from pydantic import BaseModel, Field, ValidationError

from . import booking
from .booking import BookingError, Part
from .clinic_time import WEEKDAYS, is_time, now_local, say_birth_date, say_phone, say_times, say_when
from .db import Row, fetch_all, fetch_one, insert, run
from .heard import (
    doctor_for,
    is_for_someone_else,
    is_goodbye,
    read_details,
    read_reason,
    read_single_name,
    said_birth_date,
    said_name,
    said_phone,
    said_yes,
)  # fmt: skip
from .prompt import emergency_line

log = logging.getLogger("tool")

Detail = Literal["name", "phone", "dob", "reason"]


@dataclass
class Pending:
    """A change waiting for the caller to say yes."""

    kind: Literal["booking", "reschedule", "cancel"]
    turn: int
    # Which visit this is about, for the read-back, and in a few words for asking again.
    visit: str = ""
    brief: str = ""
    # Turns true once the caller has heard or read the summary, or at least the part about the visit.
    heard: bool = False
    visit_heard: bool = False
    # The caller agreed too early, so they are being asked once more, in fewer words.
    again: bool = False
    appointment_id: int = 0
    start: str = ""
    doctor_id: int = 0
    name: str = ""
    phone: str = ""
    dob: str = ""
    reason: str = ""

    def listened(self, words: str, share: float) -> None:
        """How much of the summary reached the caller. People often say "yes" just before the end, which is fine.
        Agreeing after a few words is not."""
        self.visit_heard = self.visit_heard or self.visit in words
        self.heard = self.heard or share >= (0.5 if self.again else 0.7)


@dataclass
class Form:
    """A booking being put together, one answer at a time."""

    doctor_id: int | None = None
    start: str | None = None
    name: str = ""
    phone: str = ""
    dob: str = ""
    reason: str = ""
    # How many times the name has been asked for.
    name_asked: int = 0
    asked: Detail | None = None
    # Only what the caller has said since this turn belongs to this booking.
    since: int = 0

    def missing(self) -> list[Detail]:
        order: list[Detail] = ["name", "phone", "dob", "reason"]
        return [d for d in order if not getattr(self, d)]


@dataclass
class Asking:
    """The detail just asked for, and in which turn."""

    tool: Literal["prepare_booking", "verify_patient"]
    detail: Detail
    turn: int


@dataclass
class CallState:
    """What the tools know about the call."""

    id: str
    staff_online: Callable[[], bool]
    on_action: Callable[[str, str], None]
    on_alert: Callable[[], None]
    turn: int = 0
    last_caller_text: str = ""
    # The words being answered. Newer than last_caller_text while an answer is prepared early.
    answering: str = ""
    # Everything the caller has said, one entry per turn.
    said: list[str] = field(default_factory=list)
    # The ones that were typed, by their place in `said`. Phone numbers are misheard too often to take by voice.
    typed: set[int] = field(default_factory=set)
    # The page is showing a box for the phone number, filled in with what was heard, if anything.
    phone_box: bool = False
    phone_guess: str = ""
    pending: Pending | None = None
    # The times found by the latest search.
    offered: list[booking.Slot] = field(default_factory=list)
    form: Form = field(default_factory=Form)
    asking: Asking | None = None
    # Details given so far for the identity check, and which caller turn the check began with.
    check_phone: str = ""
    check_dob: str = ""
    check_from: int = 0
    # Patients this caller has proven they are, by phone and birth date.
    verified: list[int] = field(default_factory=list)
    failed_checks: int = 0
    actions: list[str] = field(default_factory=list)
    emergency: bool = False


@dataclass
class ToolResult:
    # Given to the model.
    result: dict[str, Any]
    # Said to the caller word for word, without the model.
    say: str | None = None
    then: Literal["end", "transfer"] | None = None


@dataclass
class Tool:
    description: str
    arguments: type[BaseModel]
    run: Callable[[Any, CallState], ToolResult]


tools: dict[str, Tool] = {}
F = TypeVar("F", bound=Callable[..., ToolResult])


def tool(description: str) -> Callable[[F], F]:
    def register(fn: F) -> F:
        tools[fn.__name__] = Tool(description, get_type_hints(fn)["a"], fn)
        return fn

    return register


PhoneText = Annotated[str, Field(description="Digits only")]
TypedPhone = Annotated[
    str | None, Field(description="Digits only. Leave out unless the caller has typed it: this asks them to type it")
]
DateText = Annotated[str, Field(description="YYYY-MM-DD")]


def _set_patient(c: CallState, patient_id: int) -> None:
    run("UPDATE calls SET patient_id = ? WHERE id = ?", patient_id, c.id)


def add_task(call_id: str, kind: str, name: str, phone: str, detail: str, urgent: bool = False) -> None:
    insert(
        "INSERT INTO tasks (call_id, kind, name, phone, detail, urgent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        call_id, kind, name, phone, detail, int(urgent), now_local(),
    )  # fmt: skip


def _own_appointment(c: CallState, ref: str) -> Row:
    if not c.verified:
        raise BookingError("Call verify_patient first.")
    a = fetch_one("SELECT id, patient_id FROM appointments WHERE ref = ?", re.sub(r"\s", "", ref.upper()))
    if not a or a["patient_id"] not in c.verified:
        raise BookingError("This caller has no appointment with that reference.")
    full = booking.get_appointment(a["id"])
    if full["status"] != "booked" or full["start"] < now_local():
        raise BookingError("That appointment is not active any more.")
    return full


def _verified_patients(c: CallState) -> list[Row]:
    found = [fetch_one("SELECT name, phone, dob FROM patients WHERE id = ?", i) for i in c.verified]
    return [p for p in found if p]


def _typed_phone(c: CallState, given: str | None, since: int = 0) -> str:
    """The phone number the caller typed, or nothing. One that was only heard is kept, for them to check."""
    typed = [c.said[i] for i in sorted(c.typed) if i >= since]
    heard = _digits(given)
    for phone in (heard, _details_in(typed).get("phone", "")):
        # "Yes" to the number shown on the screen is as good as typing it.
        agreed = phone == c.phone_guess and said_yes(c.last_caller_text)
        known = any(p["phone"] == phone for p in _verified_patients(c))
        if phone and (agreed or known or said_phone(typed, phone)):
            c.phone_box, c.phone_guess = False, ""
            return phone
    if heard and said_phone(c.said[since:], heard):
        c.phone_guess = heard
    return ""


def _ask_phone(c: CallState, first: str = "Please type the phone number") -> str:
    """Opens the box on the caller's screen. Returns what to say about it."""
    again, c.phone_box = c.phone_box, True
    if c.phone_guess:
        return "I've put the number I heard on your screen. Please correct it if you need to, then press Send."
    if again:
        return "I still need the phone number. Please type it in the box on your screen, then press Send."
    return f"{first} in the box on your screen, then press Send."


def _details_in(turns: list[str]) -> dict[str, str]:
    found: dict[str, str] = {}
    for text in turns:
        found |= read_details(text)[0]
    return found


def _digits(phone: str | None) -> str:
    """The digits of a whole phone number, or nothing."""
    digits = re.sub(r"[^0-9]", "", phone or "")
    return digits if 7 <= len(digits) <= 15 else ""


def _valid_birth_date(dob: str) -> str:
    try:
        return booking.check_birth_date(dob)
    except BookingError:
        return ""  # Asked for again.


def _tidy_reason(reason: str | None) -> str:
    return re.sub(r"[.?!]+\Z", "", (reason or "").strip())[:200]


# What to ask for each missing detail: the first time, and when the answer was not understood.
# The phone number is typed instead, see _ask_phone.
QUESTIONS: dict[Detail, tuple[str, str]] = {
    "name": (
        "I'll hold that time for you. What is the patient's full name?",
        "Sorry, I didn't get the full name. Could you say the first and last name?",
    ),
    "dob": (
        "And the patient's date of birth?",
        "Sorry, I didn't get that. Could you say the date of birth again, with the year?",
    ),
    "reason": ("And what is the visit for?", "Sorry, what is the reason for the visit?"),
}
ARGUMENTS = {"name": "patient_name", "phone": "phone", "dob": "date_of_birth"}


def quick_answer(text: str, c: CallState, turn: int) -> tuple[str, dict[str, str]] | None:
    """Some answers are too simple to need the AI model: a name, a number, a date or "yes", right after being asked.
    Handling them here is faster and exact. Anything unclear returns None and goes to the model."""
    if c.pending and c.pending.turn == turn - 1 and said_yes(text):
        return "confirm_change", {}
    # With a change still waiting for a yes, the model should ask about it first.
    if not c.pending and is_goodbye(text):
        return "end_call", {}
    asking = c.asking if c.asking and c.asking.turn == turn - 1 else None
    # A detail also counts later than right after the question, as long as a booking is being put together.
    form_open = c.form.asked is not None or (c.pending is not None and c.pending.kind == "booking")
    if not asking and not form_open:
        return None
    tool_name = asking.tool if asking else "prepare_booking"
    if c.phone_box and c.phone_guess and said_yes(text):
        return tool_name, {"phone": c.phone_guess}
    details, nothing_else = read_details(text, asking.detail if asking else None)
    if details and nothing_else:
        return tool_name, {ARGUMENTS[k]: v for k, v in details.items()}
    if not asking or details:
        return None
    if asking.detail == "reason" and (reason := read_reason(text)):
        return tool_name, {"reason": reason}
    if asking.detail == "name" and c.form.name_asked > 1 and (name := read_single_name(text)):
        return tool_name, {"patient_name": name}
    return None


def progress_note(c: CallState) -> str:
    """Where a booking stands, repeated to the model in every turn. Smaller models lose track of it in a long call."""
    f, p = c.form, c.pending
    if p:
        return (
            f"(System note: you have read this back and are waiting for a yes: {p.visit or p.brief} "
            "Yes: call confirm_change. A correction: call the same prepare tool with what changed.)"
        )
    if not f.start or not f.doctor_id:
        return ""
    known = {"name": f.name, "phone": f.phone, "date of birth": f.dob, "reason": f.reason}
    have = "; ".join(f"{k} {v}" for k, v in known.items() if v) or "no details yet"
    missing = ", ".join(k for k, v in known.items() if not v)
    return (
        f"(System note: a booking is in progress. Held: doctor_id {f.doctor_id}, start {f.start}. Already given, never ask "
        f"again: {have}. Still missing: {missing}. Answer what the caller just said if it needs an answer, without asking "
        "for a detail yourself, and call prepare_booking, which asks for the next one.)"
    )


CALL_AGAIN = "The caller has been asked to type the phone number. When they have, call this again."
NEXT = "The summary has been read to the caller. When they agree, call confirm_change."
ELSE = "Is there anything else I can help with?"
REFUSED = re.compile(r"(?i)\s*(no|nope|nah|wait|stop|hold on|not yet|don't)\b")
AGREED = re.compile(
    r"(?i)\b(yes|yeah|yep|yup|ya|yea|right|correct|perfect|fine|good|great|sure|please|go ahead|book it|do it|okay|ok|okey"
    r"|alright|works|exactly|absolutely|definitely|certainly|confirm(ed)?|agreed?|accurate|of course|no changes?"
    r"|that's it|cancel it|move it|mm-?hmm|uh-?huh)\b"
)


class CheckAvailability(BaseModel):
    doctor_id: int | None = Field(None, description="Leave out for any doctor")
    from_date: str | None = Field(None, description="YYYY-MM-DD, the first day to look at")
    weekday: (
        Literal["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] | None
    ) = Field(None, description="Only if the caller named a weekday")  # fmt: skip
    part_of_day: Part | None = None
    time: str | None = Field(None, description="HH:MM 24-hour, if the caller wants a time near this")
    reason: str | None = Field(None, description="For a new visit: the problem they mentioned, in a few words")


@tool("Find free appointment times. Use before offering any time.")
def check_availability(a: CheckAvailability, c: CallState) -> ToolResult:
    if reason := _tidy_reason(a.reason):
        c.form.reason = reason

    def find(doctor_id: int | None) -> list[booking.Slot]:
        return booking.find_slots(
            doctor_id=doctor_id,
            from_date=a.from_date,
            part=a.part_of_day or "any",
            on_weekday=WEEKDAYS.index(a.weekday) if a.weekday else None,
            time=a.time if a.time and is_time(a.time) else None,
            limit=3,
        )

    # Models sometimes name the right doctor to the caller but leave them out of the search.
    guess = None if a.doctor_id else doctor_for(f"{c.answering} {a.reason or ''}", booking.list_doctors())
    slots = find(a.doctor_id or guess)
    if not slots and guess:
        slots = find(None)
    if not slots:
        note = "Nothing free in the next 60 days. Offer the waiting list or another doctor."
        return ToolResult({"free": [], "note": note})
    c.offered = slots
    by_doctor: dict[str, list[str]] = {}
    for s in slots:
        by_doctor.setdefault(s.doctor, []).append(s.start)
    return ToolResult(
        {
            "free": [{"doctor_id": s.doctor_id, "doctor": s.doctor, "start": s.start} for s in slots],
            "offer": ". ".join(f"{doctor}: {say_times(starts)}" for doctor, starts in by_doctor.items()),
        }
    )


class PrepareBooking(BaseModel):
    doctor_id: int | None = None
    start: str | None = Field(None, description="A start value from check_availability")
    patient_name: str | None = None
    phone: PhoneText | None = None
    date_of_birth: DateText | None = None
    reason: str | None = Field(
        None, description="Why they want the visit, in a few words, from anything they said earlier"
    )


@tool(
    "Hold a new appointment. Call it as soon as the caller has chosen a time, with the details they have given so far. "
    "It asks the caller for whatever is missing and then reads everything back. Call it again to correct a detail. "
    "Does not book."
)
def prepare_booking(a: PrepareBooking, c: CallState) -> ToolResult:
    f = c.form
    # Models sometimes pass on the time without the doctor. The time offered says whose it is.
    offering = {s.doctor_id for s in c.offered if s.start == a.start}
    f.doctor_id = a.doctor_id or (offering.pop() if len(offering) == 1 else f.doctor_id)
    f.start = a.start or f.start
    if not f.start:
        raise BookingError("Call check_availability and let the caller choose a time first.")
    if not f.doctor_id:
        raise BookingError("Call this again with the doctor_id as well as the start.")
    booking.hold(c.id, f.doctor_id, f.start)

    # Models sometimes fill in a missing detail with an invented one. Keep only what the caller said.
    before = f.missing()
    known = _verified_patients(c)
    name = " ".join((a.patient_name or "").split())
    whole = " " in name or f.name_asked > 1
    if name and whole and (said_name(c.said, name) or any(p["name"] == name for p in known)):
        f.name = name
    f.phone = _typed_phone(c, a.phone, f.since) or f.phone
    dob = a.date_of_birth
    if dob and (said_birth_date(c.said, dob) or any(p["dob"] == dob for p in known)):
        f.dob = _valid_birth_date(dob) or f.dob
    f.reason = _tidy_reason(a.reason) or f.reason
    # Models also leave out details the caller did give, perhaps a few turns ago. Look for those.
    if not (f.name and f.dob):
        turns = c.said[f.since :]
        if is_for_someone_else(turns):  # "My name is..." is then not the patient's.
            turns = [t for t in turns if not re.search(r"(?i)\b(my name|i was born|my date of birth)\b", t)]
        found = _details_in(turns)
        f.name = f.name or found.get("name", "")
        f.dob = f.dob or _valid_birth_date(found.get("dob", ""))

    if missing := f.missing():
        c.pending = None
        ask = missing[0]
        again = f.asked == ask and missing == before
        f.asked = ask
        f.name_asked += ask == "name"
        c.asking = Asking("prepare_booking", ask, c.turn)
        say = _ask_phone(c, "Thank you. Please type the phone number") if ask == "phone" else QUESTIONS[ask][again]
        return ToolResult({"held": True, "still_missing": missing}, say=say)
    doctor, when = booking.get_doctor(f.doctor_id)["name"], say_when(f.start)
    c.pending = Pending(
        "booking", c.turn, doctor_id=f.doctor_id, start=f.start, name=f.name, phone=f.phone, dob=f.dob, reason=f.reason,
        visit=f"So that is {f.name}, with {doctor}, {when}.",
        brief=f"That's {when} with {doctor}, phone {say_phone(f.phone)}. Is that right?",
    )  # fmt: skip
    return ToolResult(
        {"ready": True, "next": NEXT},
        say=f"{c.pending.visit} Phone {say_phone(f.phone)}, born {say_birth_date(f.dob)}. Is that right?",
    )


class VerifyPatient(BaseModel):
    phone: PhoneText | None = None
    date_of_birth: DateText | None = None


@tool(
    "Check who the caller is before discussing existing appointments, lab reports or refills. Not for new visits. "
    "Call it straight away, with whatever they have given so far. It asks the caller for the phone number and date of "
    "birth."
)
def verify_patient(a: VerifyPatient, c: CallState) -> ToolResult:
    if c.failed_checks >= 3:
        return ToolResult(
            {"verified": False, "next": "Too many attempts. Call transfer_to_staff or take a message."}
        )  # fmt: skip
    said = c.said[c.check_from :]
    c.check_phone = _typed_phone(c, a.phone, c.check_from) or c.check_phone
    if a.date_of_birth and said_birth_date(said, a.date_of_birth):
        c.check_dob = _valid_birth_date(a.date_of_birth) or c.check_dob
    c.check_dob = c.check_dob or _valid_birth_date(_details_in(said).get("dob", ""))
    if not c.check_phone:
        c.asking = Asking("verify_patient", "phone", c.turn)
        return ToolResult(
            {"verified": False, "still_missing": ["phone", "date_of_birth"]},
            say=_ask_phone(c, "I can look that up. Please type the phone number on your record"),
        )
    if not c.check_dob:
        c.asking = Asking("verify_patient", "dob", c.turn)
        return ToolResult(
            {"verified": False, "still_missing": ["date_of_birth"]}, say="Thank you. And your date of birth?"
        )

    people = fetch_all("SELECT * FROM patients WHERE phone = ? AND dob = ?", c.check_phone, c.check_dob)
    tried = f"{say_phone(c.check_phone)}, and {say_birth_date(c.check_dob)}"
    c.check_phone = c.check_dob = ""
    if not people:
        c.failed_checks += 1
        if c.failed_checks >= 3:
            stop = "No match, and no more attempts. Say so, then call transfer_to_staff or take a message."
            return ToolResult({"verified": False, "next": stop})
        # Only what is said from now on counts, so the next try is not filled in from the first one.
        c.check_from = len(c.said)
        c.asking = Asking("verify_patient", "phone", c.turn)
        ask = _ask_phone(c, "Let's try once more. Please type the phone number")
        say = f"I couldn't find a match for {tried}. {ask}"
        return ToolResult({"verified": False}, say=say)
    c.verified += [p["id"] for p in people if p["id"] not in c.verified]
    _set_patient(c, people[0]["id"])
    c.on_action("Identity checked", ", ".join(p["name"] for p in people))
    return ToolResult({"verified": True, "patients": [_record_of(p) for p in people]})


def _record_of(p: Row) -> dict[str, Any]:
    upcoming = fetch_all(
        """SELECT a.ref, a.start, a.reason, d.name doctor, d.id doctor_id
        FROM appointments a JOIN doctors d ON d.id = a.doctor_id
        WHERE a.patient_id = ? AND a.status = 'booked' AND a.start > ? ORDER BY a.start LIMIT 4""",
        p["id"], now_local(),
    )  # fmt: skip
    return {
        "name": p["name"],
        "phone": p["phone"],
        "date_of_birth": p["dob"],
        "upcoming": [{**x, "say": say_when(x["start"])} for x in upcoming],
        "lab_reports": fetch_all("SELECT test, status FROM lab_reports WHERE patient_id = ?", p["id"]),
    }


class PrepareReschedule(BaseModel):
    appointment_ref: str
    new_start: str = Field(description="A start value from check_availability, same doctor")


@tool("Check and hold a new time for an existing appointment. Does not move it.")
def prepare_reschedule(a: PrepareReschedule, c: CallState) -> ToolResult:
    old = _own_appointment(c, a.appointment_ref)
    booking.hold(c.id, old["doctor_id"], a.new_start, old["id"])
    c.pending = Pending(
        "reschedule", c.turn, appointment_id=old["id"], start=a.new_start,
        brief=f"That's moving to {say_when(a.new_start)}. Is that right?",
    )  # fmt: skip
    return ToolResult(
        {"ready": True, "next": NEXT},
        say=f"I'll move {old['patient']}'s visit with {old['doctor']} from {say_when(old['start'])}, "
        f"to {say_when(a.new_start)}. Is that right?",
    )


class PrepareCancel(BaseModel):
    appointment_ref: str


@tool("Get a cancellation ready for the caller to confirm. Does not cancel.")
def prepare_cancel(a: PrepareCancel, c: CallState) -> ToolResult:
    old = _own_appointment(c, a.appointment_ref)
    c.pending = Pending(
        "cancel", c.turn, appointment_id=old["id"],
        brief=f"That's cancelling {say_when(old['start'])}. Is that right?",
    )  # fmt: skip
    return ToolResult(
        {"ready": True, "next": NEXT},
        say=f"I'll cancel {old['patient']}'s visit with {old['doctor']}, {say_when(old['start'])}. Is that right?",
    )


class NoArguments(BaseModel):
    pass


@tool(
    "Carry out the prepared booking, move or cancellation. Only after the caller has said yes to the summary."
)  # fmt: skip
def confirm_change(a: NoArguments, c: CallState) -> ToolResult:
    p = c.pending
    if not p:
        raise BookingError("Nothing is prepared. Prepare the change first.")
    # The model can't skip the read-back: the caller must have spoken since the summary was prepared.
    if p.turn >= c.turn:
        raise BookingError("The caller has not answered yet. Read the summary and ask first.")
    if not AGREED.search(c.last_caller_text.replace("’", "'")):
        if REFUSED.match(c.last_caller_text):
            raise BookingError("The caller did not agree. Ask what to change.")
        # Models sometimes take any answer for a yes.
        raise BookingError(
            "The caller has not said yes yet. Reply to what they said, then ask if the details are right."
        )
    if not p.heard:
        # They agreed over the summary. Ask once more, only about what they missed, and in fixed words: a model asks
        # differently each time, and may say it is booked when it is not.
        p.turn, p.again = c.turn, True
        missed = f"And the phone is {say_phone(p.phone)}, born {say_birth_date(p.dob)}. Is that right?"
        return ToolResult({"done": False, "next": NEXT}, say=missed if p.phone and p.visit_heard else p.brief)
    if p.kind == "booking":
        return _confirm_booking(p, c)
    if p.kind == "reschedule":
        v = booking.reschedule(p.appointment_id, p.start, c.id)
        when = say_when(v["start"])
        c.pending = None
        c.actions.append(f"Moved {v['doctor']} to {when}")
        c.on_action("Appointment moved", f"{v['doctor']}, {when}. Reference {v['ref']}")
        return ToolResult({"done": True}, say=f"It's moved to {when}. A text confirmation is on its way. {ELSE}")
    v = booking.cancel(p.appointment_id)
    when = say_when(v["start"])
    c.pending = None
    c.actions.append(f"Cancelled {v['doctor']}, {when}")
    c.on_action("Appointment cancelled", f"{v['doctor']}, {when}")
    return ToolResult({"done": True}, say=f"It's cancelled. {ELSE}")


def _confirm_booking(p: Pending, c: CallState) -> ToolResult:
    patient_id = booking.find_or_add_patient(p.name, p.phone, p.dob)
    v = booking.book(
        patient_id=patient_id, doctor_id=p.doctor_id, start=p.start, reason=p.reason, source="phone",
        call_id=c.id, owner=c.id,
    )  # fmt: skip
    _set_patient(c, patient_id)
    when = say_when(v["start"])
    c.pending = None
    c.form = Form(since=len(c.said))
    c.asking = None
    c.actions.append(f"Booked {v['doctor']}, {when}")
    c.on_action("Appointment booked", f"{v['doctor']}, {when}. Reference {v['ref']}")
    return ToolResult(
        {"done": True, "reference": v["ref"]},
        say=f"You're booked with {v['doctor']}, {when}. A text confirmation is on its way. {ELSE}",
    )


class JoinWaitlist(BaseModel):
    doctor_id: int
    from_date: DateText
    to_date: DateText
    part_of_day: Part
    patient_name: str
    phone: TypedPhone = None
    date_of_birth: DateText
    reason: str


@tool("Add someone to the waiting list for a doctor. They get a text when a time opens.")
def join_waitlist(a: JoinWaitlist, c: CallState) -> ToolResult:
    doctor = booking.get_doctor(a.doctor_id)
    dob = booking.check_birth_date(a.date_of_birth)
    if not said_birth_date(c.said, dob) and not any(p["dob"] == dob for p in _verified_patients(c)):
        raise BookingError("The caller has not said that date of birth. Ask for the date of birth.")
    phone = _typed_phone(c, a.phone)
    if not phone:
        return ToolResult({"done": False, "next": CALL_AGAIN}, say=_ask_phone(c))
    patient_id = booking.find_or_add_patient(a.patient_name, phone, dob)
    booking.join_waitlist(
        patient_id=patient_id, doctor_id=a.doctor_id, from_date=a.from_date, to_date=a.to_date, part=a.part_of_day,
        reason=a.reason,
    )  # fmt: skip
    _set_patient(c, patient_id)
    c.actions.append(f"Joined the waiting list for {doctor['name']}")
    c.on_action("Added to waiting list", doctor["name"])
    return ToolResult({"done": True})


class RequestRefill(BaseModel):
    medicine: str
    note: str | None = None


@tool("Send a repeat prescription request to the doctor for approval. Verify the patient first.")
def request_refill(a: RequestRefill, c: CallState) -> ToolResult:
    known = _verified_patients(c)
    if not known:
        raise BookingError("Call verify_patient first.")
    p = known[0]
    note = f". {a.note}" if a.note else ""
    add_task(c.id, "refill", p["name"], p["phone"], f"Refill request: {a.medicine}{note}")
    c.actions.append(f"Requested a refill of {a.medicine}")
    c.on_action("Refill request sent", a.medicine)
    return ToolResult({"done": True, "note": "The doctor must approve it. They will get a text when it is ready."})


class TakeMessage(BaseModel):
    name: str
    phone: TypedPhone = None
    message: str
    urgent: bool | None = None


@tool("Leave a message or callback request for clinic staff.")
def take_message(a: TakeMessage, c: CallState) -> ToolResult:
    phone = _typed_phone(c, a.phone)
    if not phone:
        return ToolResult({"done": False, "next": CALL_AGAIN}, say=_ask_phone(c))
    add_task(c.id, "callback", a.name, phone, a.message, bool(a.urgent))
    c.actions.append("Left a message for staff")
    c.on_action("Message taken", a.message)
    return ToolResult({"done": True, "note": "Staff will call back."})


class TransferToStaff(BaseModel):
    reason: str


@tool("Connect the caller to a person at the clinic.")
def transfer_to_staff(a: TransferToStaff, c: CallState) -> ToolResult:
    if not c.staff_online():
        offer = (
            "Nobody is available. If the caller asked for a person, say so and offer to take a message with name and "
            "number. If they did not, don't mention it: carry on with what they wanted, such as prepare_booking."
        )
        return ToolResult({"connected": False, "next": offer})
    c.actions.append(f"Asked for a person: {a.reason}")
    return ToolResult(
        {"connecting": True}, say="I'll connect you to someone now. Please hold.", then="transfer"
    )  # fmt: skip


class ReportEmergency(BaseModel):
    situation: str


@tool("Use at once if the caller or someone with them may be in danger.")
def report_emergency(a: ReportEmergency, c: CallState) -> ToolResult:
    raise_emergency(c, a.situation)
    return ToolResult({"alerted": True}, say=emergency_line())


@tool("Hang up after the goodbye.")
def end_call(a: NoArguments, c: CallState) -> ToolResult:
    return ToolResult({"ended": True}, then="end")


def raise_emergency(c: CallState, words: str) -> None:
    if not c.emergency:
        p = fetch_one(
            "SELECT p.name, p.phone FROM calls c JOIN patients p ON p.id = c.patient_id WHERE c.id = ?", c.id
        ) or {"name": "Unknown caller", "phone": ""}
        detail = f'Possible emergency. Caller said: "{words}"'
        add_task(c.id, "emergency", p["name"], p["phone"], detail, urgent=True)
        c.actions.append("Possible emergency")
        c.on_action("Staff alerted", "Possible emergency")
    c.emergency = True
    c.on_alert()


def _definition(name: str, t: Tool) -> dict[str, Any]:
    """The tool as the AI services expect it."""
    schema = t.arguments.model_json_schema()
    properties = {}
    for key, p in schema.get("properties", {}).items():
        # Models often send null for a detail they don't have, and some services reject the whole call unless null is
        # allowed. "Either text or null" is written in the short form that all of them accept.
        shape = {k: v for k, v in p.items() if k not in ("title", "default", "anyOf")}
        if "anyOf" in p:
            shape = {**p["anyOf"][0], **shape}
            shape["type"] = [shape["type"], "null"]
            if "enum" in shape:
                shape["enum"] = [*shape["enum"], None]
        properties[key] = shape
    parameters = {"type": "object", "properties": properties}
    if "required" in schema:
        parameters["required"] = schema["required"]
    return {"type": "function", "function": {"name": name, "description": t.description, "parameters": parameters}}


tool_definitions = [_definition(name, t) for name, t in tools.items()]


def run_tool(name: str, arguments: str, c: CallState) -> ToolResult:
    t = tools.get(name)
    if not t:
        return ToolResult({"error": f"There is no tool called {name}."})
    try:
        given = json.loads(arguments or "{}")
    except ValueError:
        return ToolResult({"error": "The arguments were not valid JSON. Try again."})
    if isinstance(given, dict):
        # Models sometimes send null or "" for a field they mean to leave out.
        given = {k: v for k, v in given.items() if v is not None and v != ""}
    try:
        return t.run(t.arguments.model_validate(given), c)
    except ValidationError as e:
        problems = [f"{'.'.join(map(str, x['loc']))}: {x['msg']}" for x in e.errors()]
        return ToolResult({"error": "; ".join(problems)})
    except BookingError as e:
        return ToolResult({"error": str(e)})
    except Exception:
        log.exception(name)
        return ToolResult({"error": "That did not work. Apologise and offer to take a message."})
