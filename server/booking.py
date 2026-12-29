"""The booking rules: free times, holds, visits, the waiting list and reminders."""

import re
import secrets
from dataclasses import dataclass
from typing import Literal

from .clinic_time import (
    add_days,
    add_minutes,
    clock,
    is_date,
    is_local_time,
    now_local,
    say_when,
    to_hhmm,
    to_minutes,
    today,
    weekday,
)  # fmt: skip
from .db import Row, fetch_all, fetch_one, insert, run, transaction


class BookingError(Exception):
    """A rule was broken. The message is safe to show, and to give to the AI model."""


LEAD_MINUTES = 30
DAYS_AHEAD = 60
HOLD_MS = 3 * 60_000
OFFER_MS = 2 * 60 * 60_000

Part = Literal["any", "morning", "afternoon", "evening"]

LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ"


def new_ref() -> str:
    while True:
        ref = f"{secrets.choice(LETTERS)}{secrets.choice(LETTERS)}{100 + secrets.randbelow(900)}"
        if not fetch_one("SELECT 1 FROM appointments WHERE ref = ?", ref):
            return ref


def new_token() -> str:
    return secrets.token_urlsafe(16)


def clean_phone(text: str) -> str:
    digits = re.sub(r"[^0-9]", "", text)
    if not 7 <= len(digits) <= 15:
        raise BookingError("That phone number is incomplete. Ask for the full number.")
    return digits


def check_birth_date(dob: str) -> str:
    if not is_date(dob) or dob > today() or dob < "1900-01-01":
        raise BookingError("That date of birth is not valid. Ask for it again.")
    return dob


def list_doctors() -> list[Row]:
    return fetch_all("SELECT id, specialty FROM doctors WHERE active = 1")


def get_doctor(doctor_id: int) -> Row:
    d = fetch_one("SELECT * FROM doctors WHERE id = ? AND active = 1", doctor_id)
    if not d:
        raise BookingError("No such doctor.")
    return d


def in_part(hhmm: str, part: str) -> bool:
    if part == "morning":
        return hhmm < "12:00"
    if part == "afternoon":
        return "12:00" <= hhmm < "17:00"
    if part == "evening":
        return hhmm >= "17:00"
    return True


def free_times(doctor_id: int, day: str, *, owner: str = "", ignore: int = 0) -> list[str]:
    """Free start times for one doctor on one day.

    `ignore` skips an appointment being moved; `owner` sees its own hold as free.
    """
    d = get_doctor(doctor_id)
    if not today() <= day <= add_days(today(), DAYS_AHEAD):
        return []
    if fetch_one("SELECT 1 FROM doctor_leave WHERE doctor_id = ? AND ? BETWEEN from_date AND to_date", doctor_id, day):
        return []
    taken = fetch_all(
        "SELECT start, end FROM appointments "
        "WHERE doctor_id = ? AND status = 'booked' AND substr(start, 1, 10) = ? AND id != ?",
        doctor_id, day, ignore,
    ) + fetch_all(
        "SELECT start, end FROM holds WHERE doctor_id = ? AND substr(start, 1, 10) = ? AND expires > ? AND owner != ?",
        doctor_id, day, clock.ms(), owner,
    )  # fmt: skip
    busy = [(to_minutes(b["start"][11:]), to_minutes(b["end"][11:])) for b in taken]
    earliest = add_minutes(now_local(), LEAD_MINUTES)
    length = d["slot_minutes"]
    free = set()
    hours = fetch_all(
        "SELECT start, end FROM doctor_hours WHERE doctor_id = ? AND weekday = ? ORDER BY start",
        doctor_id, weekday(day),
    )  # fmt: skip
    for h in hours:
        for m in range(to_minutes(h["start"]), to_minutes(h["end"]) - length + 1, length):
            if f"{day}T{to_hhmm(m)}" < earliest:
                continue
            if not any(m < end and m + length > start for start, end in busy):
                free.add(to_hhmm(m))
    return sorted(free)


@dataclass
class Slot:
    doctor_id: int
    doctor: str
    start: str


def find_slots(
    *, doctor_id: int | None = None, from_date: str | None = None, part: Part = "any",
    on_weekday: int | None = None, time: str | None = None, limit: int = 4,
) -> list[Slot]:  # fmt: skip
    """The best few openings: nearest to the asked time if there is one, otherwise spread across the first open days."""
    first = from_date if from_date and is_date(from_date) and from_date > today() else today()
    doctors = [get_doctor(doctor_id)] if doctor_id else fetch_all("SELECT * FROM doctors WHERE active = 1")
    found: list[Slot] = []
    for i in range(DAYS_AHEAD + 1):
        if len(found) >= limit:
            break
        day = add_days(first, i)
        if on_weekday is not None and weekday(day) != on_weekday:
            continue
        slots = [
            Slot(d["id"], d["name"], f"{day}T{t}")
            for d in doctors
            for t in free_times(d["id"], day)
            if in_part(t, part)
        ]
        if time:
            want = to_minutes(time)
            slots.sort(key=lambda s: (abs(to_minutes(s.start[11:]) - want), s.start))
            slots = slots[:3]
        elif len(slots) > 2:
            slots.sort(key=lambda s: s.start)
            slots = [slots[0], slots[len(slots) // 2]]
        found += slots
    return sorted(found[:limit], key=lambda s: s.start)


def assert_free(doctor_id: int, start: str, *, owner: str = "", ignore: int = 0) -> None:
    if not is_local_time(start):
        raise BookingError("The time must look like 2026-01-31T14:30.")
    if start[11:] not in free_times(doctor_id, start[:10], owner=owner, ignore=ignore):
        raise BookingError("That time is not free. Check availability and offer another.")


def hold(owner: str, doctor_id: int, start: str, ignore: int = 0) -> None:
    with transaction():
        run("DELETE FROM holds WHERE owner = ? OR expires <= ?", owner, clock.ms())
        assert_free(doctor_id, start, owner=owner, ignore=ignore)
        end = add_minutes(start, get_doctor(doctor_id)["slot_minutes"])
        run(
            "INSERT INTO holds (doctor_id, start, end, owner, expires) VALUES (?, ?, ?, ?, ?)",
            doctor_id, start, end, owner, clock.ms() + HOLD_MS,
        )  # fmt: skip


def release_holds(owner: str) -> None:
    run("DELETE FROM holds WHERE owner = ?", owner)


def edit_distance(a: str, b: str) -> int:
    previous = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        row = [i]
        for j, y in enumerate(b, 1):
            row.append(min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (x != y)))
        previous = row
    return previous[-1]


def find_or_add_patient(name: str, phone: str, dob: str) -> int:
    """Same phone, same birth date and a similar first name is the same person; a twin on one phone is not."""
    clean = " ".join(name.split())
    if len(clean) < 2:
        raise BookingError("Ask for the patient's full name.")
    phone = clean_phone(phone)
    dob = check_birth_date(dob)
    first = clean.lower().split(" ")[0]
    for p in fetch_all("SELECT * FROM patients WHERE phone = ? AND dob = ?", phone, dob):
        if edit_distance(p["name"].lower().split(" ")[0], first) <= 2:
            return int(p["id"])
    return insert(
        "INSERT INTO patients (name, phone, dob, created_at) VALUES (?, ?, ?, ?)", clean, phone, dob, now_local()
    )


def get_appointment(appointment_id: int) -> Row:
    a = fetch_one(
        """SELECT a.*, p.name patient, p.phone, d.name doctor, d.fee FROM appointments a
        JOIN patients p ON p.id = a.patient_id JOIN doctors d ON d.id = a.doctor_id WHERE a.id = ?""",
        appointment_id,
    )
    if not a:
        raise BookingError("No such appointment.")
    return a


def send_message(phone: str, kind: str, body: str, link: str | None = None) -> None:
    run(
        "INSERT INTO messages (phone, body, link, kind, created_at) VALUES (?, ?, ?, ?, ?)",
        phone, body, link, kind, now_local(),
    )  # fmt: skip


def assert_no_clash(patient_id: int, start: str, end: str, ignore: int = 0) -> None:
    clash = fetch_one(
        """SELECT d.name FROM appointments a JOIN doctors d ON d.id = a.doctor_id
        WHERE a.patient_id = ? AND a.status = 'booked' AND a.start < ? AND a.end > ? AND a.id != ?""",
        patient_id, end, start, ignore,
    )  # fmt: skip
    if clash:
        raise BookingError(f"This patient already has a visit with {clash['name']} at that time.")


def is_soon(start: str) -> int:
    """1 when the visit is less than a day away, so it needs no reminder."""
    return int(start < add_minutes(now_local(), 1440))


def book(
    *, patient_id: int, doctor_id: int, start: str, reason: str, source: str,
    call_id: str | None = None, owner: str = "",
) -> Row:  # fmt: skip
    with transaction():
        assert_free(doctor_id, start, owner=owner)
        end = add_minutes(start, get_doctor(doctor_id)["slot_minutes"])
        assert_no_clash(patient_id, start, end)
        appointment_id = insert(
            """INSERT INTO appointments
            (ref, token, patient_id, doctor_id, start, end, reason, reminded, source, call_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            new_ref(), new_token(), patient_id, doctor_id, start, end, reason, is_soon(start), source, call_id,
            now_local(),
        )  # fmt: skip
        if owner:
            release_holds(owner)
    a = get_appointment(appointment_id)
    body = f"Booked: {a['doctor']}, {say_when(a['start'])}. Reference {a['ref']}. To cancel, use the link."
    send_message(a["phone"], "confirmation", body, f"/a/{a['token']}")
    return a


def reschedule(appointment_id: int, start: str, owner: str = "") -> Row:
    old = get_appointment(appointment_id)
    if old["status"] != "booked":
        raise BookingError("That appointment is no longer active.")
    with transaction():
        assert_free(old["doctor_id"], start, owner=owner, ignore=appointment_id)
        end = add_minutes(start, get_doctor(old["doctor_id"])["slot_minutes"])
        assert_no_clash(old["patient_id"], start, end, appointment_id)
        run(
            "UPDATE appointments SET start = ?, end = ?, confirmed = 0, reminded = ? WHERE id = ?",
            start, end, is_soon(start), appointment_id,
        )  # fmt: skip
        if owner:
            release_holds(owner)
    a = get_appointment(appointment_id)
    body = f"Moved: {a['doctor']}, now {say_when(a['start'])}. Reference {a['ref']}."
    send_message(a["phone"], "change", body, f"/a/{a['token']}")
    offer_freed_slot(old["doctor_id"], old["start"])
    return a


def cancel(appointment_id: int) -> Row:
    a = get_appointment(appointment_id)
    if a["status"] != "booked":
        raise BookingError("That appointment is no longer active.")
    run("UPDATE appointments SET status = 'cancelled' WHERE id = ?", appointment_id)
    send_message(a["phone"], "cancellation", f"Cancelled: {a['doctor']}, {say_when(a['start'])}. Reference {a['ref']}.")
    offer_freed_slot(a["doctor_id"], a["start"])
    return {**a, "status": "cancelled"}


def join_waitlist(
    *, patient_id: int, doctor_id: int, from_date: str, to_date: str, part: Part, reason: str
) -> int:  # fmt: skip
    get_doctor(doctor_id)
    if not is_date(from_date) or not is_date(to_date) or to_date < from_date or to_date < today():
        raise BookingError("The waiting list dates are not valid.")
    return insert(
        """INSERT INTO waitlist (token, patient_id, doctor_id, from_date, to_date, part, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        new_token(), patient_id, doctor_id, from_date, to_date, part, reason, now_local(),
    )  # fmt: skip


def offer_freed_slot(doctor_id: int, start: str) -> None:
    """Give an opening to the first person waiting for it, and hold it for them."""
    day, time = start[:10], start[11:]
    if not fetch_one("SELECT 1 FROM doctors WHERE id = ? AND active = 1", doctor_id):
        return
    if time not in free_times(doctor_id, day):
        return
    waiting = fetch_all(
        """SELECT w.*, p.phone, d.name doctor, d.slot_minutes FROM waitlist w
        JOIN patients p ON p.id = w.patient_id JOIN doctors d ON d.id = w.doctor_id
        WHERE w.status = 'waiting' AND w.doctor_id = ? AND ? BETWEEN w.from_date AND w.to_date ORDER BY w.id""",
        doctor_id, day,
    )  # fmt: skip
    person = next((w for w in waiting if in_part(time, w["part"])), None)
    if not person:
        return
    expires = clock.ms() + OFFER_MS
    with transaction():
        run(
            "UPDATE waitlist SET status = 'offered', offered_start = ?, offer_expires = ? WHERE id = ?",
            start, expires, person["id"],
        )  # fmt: skip
        run(
            "INSERT INTO holds (doctor_id, start, end, owner, expires) VALUES (?, ?, ?, ?, ?)",
            doctor_id, start, add_minutes(start, person["slot_minutes"]), f"wait-{person['id']}", expires,
        )  # fmt: skip
    body = f"A visit opened up: {person['doctor']}, {say_when(start)}. It is held for you for 2 hours."
    send_message(person["phone"], "waiting list", body, f"/a/{person['token']}")


def accept_offer(w: Row) -> Row:
    if w["status"] != "offered" or w["offer_expires"] < clock.ms():
        raise BookingError("This offer has ended.")
    a = book(
        patient_id=w["patient_id"], doctor_id=w["doctor_id"], start=w["offered_start"], reason=w["reason"],
        source="waiting list", owner=f"wait-{w['id']}",
    )  # fmt: skip
    run("UPDATE waitlist SET status = 'done' WHERE id = ?", w["id"])
    return a


def decline_offer(w: Row) -> None:
    if w["status"] != "offered":
        raise BookingError("This offer has ended.")
    close_offer(w, "declined")


def close_offer(w: Row, status: str) -> None:
    run("UPDATE waitlist SET status = ? WHERE id = ?", status, w["id"])
    release_holds(f"wait-{w['id']}")
    offer_freed_slot(w["doctor_id"], w["offered_start"])


def run_schedule() -> None:
    """Runs every minute: reminders for tomorrow, and offers nobody accepted go to the next person."""
    now = now_local()
    due = fetch_all(
        "SELECT id FROM appointments WHERE status = 'booked' AND reminded = 0 AND start > ? AND start <= ?",
        now, add_minutes(now, 1440),
    )  # fmt: skip
    for row in due:
        a = get_appointment(row["id"])
        run("UPDATE appointments SET reminded = 1 WHERE id = ?", a["id"])
        body = f"Reminder: {a['doctor']}, {say_when(a['start'])}. Please confirm or cancel with the link."
        send_message(a["phone"], "reminder", body, f"/a/{a['token']}")
    for w in fetch_all("SELECT * FROM waitlist WHERE status = 'offered' AND offer_expires <= ?", clock.ms()):
        close_offer(w, "expired")
    run("DELETE FROM holds WHERE expires <= ?", clock.ms())
