"""The calendar rules: free times, holds, moving, the waiting list and reminders."""

import sqlite3
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest

from server import booking as b
from server.booking import BookingError
from server.clinic_time import (
    clock,
    is_date,
    is_local_time,
    now_local,
    say_birth_date,
    say_phone,
    say_time,
    say_when,
    weekday,
)
from server.db import Row, fetch_all, fetch_one, open_database, run
from server.seed import seed

# Monday 11 January 2027, 8:00 in New York.
MONDAY = "2027-01-11"
EIGHT = datetime(2027, 1, 11, 13, tzinfo=UTC)
AHMED, NAIR = 1, 3


@pytest.fixture(autouse=True)
def monday(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """A clinic with no visits, early on a Monday."""
    monkeypatch.setattr(clock, "now", lambda: EIGHT)
    open_database(":memory:")
    seed()
    for table in ("appointments", "holds", "waitlist", "messages", "doctor_leave"):
        run(f"DELETE FROM {table}")
    yield


@pytest.fixture
def patient() -> int:
    return b.find_or_add_patient("Test Person", "555-0199", "1990-02-03")


@pytest.fixture
def later(monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    return lambda **time: monkeypatch.setattr(clock, "now", lambda: EIGHT + timedelta(**time))


def book(start: str, patient: int, doctor: int = AHMED) -> Row:
    return b.book(patient_id=patient, doctor_id=doctor, start=start, reason="x", source="test")


def one(sql: str, *args: object) -> Row:
    row = fetch_one(sql, *args)
    assert row
    return row


def test_clinic_time_follows_the_clinic_not_the_computer() -> None:
    assert now_local() == "2027-01-11T08:00"


def test_real_dates_and_times_only() -> None:
    assert is_date("2028-02-29")
    assert not is_date("2027-02-29")
    assert not is_date("2027-13-01")
    assert is_local_time("2027-01-11T09:00")
    assert not is_local_time("2027-01-11T24:00")
    assert not is_local_time("2027-01-11 09:00")


def test_dates_are_spoken_naturally() -> None:
    assert say_when("2027-01-11T14:30") == "today, Monday, January 11 at 2:30 PM"
    assert say_phone("5550142") == "5 5 5, 0 1 4 2"
    assert say_phone("2125550142") == "2 1 2, 5 5 5, 0 1 4 2"
    assert say_phone("03360001234") == "0 3 3 6, 0 0 0, 1 2 3 4"
    assert say_phone("923360001234") == "9 2, 3 3 6, 0 0 0, 1 2 3 4"
    assert say_birth_date("1988-03-14") == "March 14, 1988"
    assert say_time("12:00") == "12 PM"
    assert say_time("00:05") == "12:05 AM"


def test_free_times_follow_working_hours_and_lunch() -> None:
    times = b.free_times(AHMED, MONDAY)
    assert times[0] == "09:00"
    assert "12:40" in times
    assert "13:00" not in times
    assert "14:00" in times
    assert times[-1] == "16:40"


def test_no_times_on_days_off_on_leave_in_the_past_or_too_far_ahead() -> None:
    assert b.free_times(AHMED, "2027-01-17") == []
    assert b.free_times(NAIR, MONDAY) == []
    assert b.free_times(AHMED, "2027-01-10") == []
    assert b.free_times(AHMED, "2027-06-07") == []
    run("INSERT INTO doctor_leave (doctor_id, from_date, to_date) VALUES (?, ?, ?)", AHMED, MONDAY, "2027-01-12")
    assert b.free_times(AHMED, "2027-01-12") == []
    assert b.free_times(AHMED, "2027-01-13")


def test_times_too_close_to_now_are_not_offered(later) -> None:  # type: ignore[no-untyped-def]
    later(hours=1, minutes=45)
    assert b.free_times(AHMED, MONDAY)[0] == "10:20"


def test_a_slot_can_be_booked_once(patient: int) -> None:
    book(f"{MONDAY}T09:00", patient)
    other = b.find_or_add_patient("Other Person", "5550198", "1991-02-03")
    with pytest.raises(BookingError):
        book(f"{MONDAY}T09:00", other)
    assert one("SELECT COUNT(*) n FROM appointments")["n"] == 1
    with pytest.raises(sqlite3.IntegrityError, match="UNIQUE"):
        run(
            "INSERT INTO appointments (ref, token, patient_id, doctor_id, start, end, reason, source, created_at) "
            "SELECT 'X', 'X', patient_id, doctor_id, start, end, reason, source, created_at FROM appointments"
        )


@pytest.mark.parametrize("start", [f"{MONDAY}T09:10", f"{MONDAY}T13:00", f"{MONDAY}T03:00", "tomorrow"])
def test_times_that_are_not_on_the_schedule_are_refused(start: str, patient: int) -> None:
    with pytest.raises(BookingError):
        book(start, patient)


def test_one_patient_cannot_be_in_two_places_at_once(patient: int) -> None:
    book("2027-01-12T11:00", patient)
    with pytest.raises(BookingError, match="already has a visit"):
        book("2027-01-12T11:00", patient, NAIR)


def test_a_held_time_is_hidden_from_others_and_returns_when_the_hold_ends(later) -> None:  # type: ignore[no-untyped-def]
    b.hold("call-1", AHMED, f"{MONDAY}T09:00")
    assert "09:00" not in b.free_times(AHMED, MONDAY)
    with pytest.raises(BookingError):
        b.hold("call-2", AHMED, f"{MONDAY}T09:00")
    assert "09:00" in b.free_times(AHMED, MONDAY, owner="call-1")
    later(minutes=4)
    assert "09:00" in b.free_times(AHMED, MONDAY)


def test_moving_frees_the_old_time_and_takes_the_new_one(patient: int) -> None:
    a = book(f"{MONDAY}T09:00", patient)
    moved = b.reschedule(a["id"], f"{MONDAY}T09:20")
    assert (moved["start"], moved["ref"]) == (f"{MONDAY}T09:20", a["ref"])
    times = b.free_times(AHMED, MONDAY)
    assert "09:00" in times
    assert "09:20" not in times


def test_cancelling_twice_is_refused(patient: int) -> None:
    a = book(f"{MONDAY}T09:00", patient)
    b.cancel(a["id"])
    with pytest.raises(BookingError):
        b.cancel(a["id"])
    with pytest.raises(BookingError):
        b.reschedule(a["id"], f"{MONDAY}T10:00")


def test_a_visit_with_a_doctor_who_has_left_can_still_be_cancelled(patient: int) -> None:
    a = book(f"{MONDAY}T09:00", patient)
    run("UPDATE doctors SET active = 0 WHERE id = ?", AHMED)
    assert b.cancel(a["id"])["status"] == "cancelled"


def test_a_freed_time_goes_to_the_waiting_list_in_order(patient: int) -> None:
    a = book(f"{MONDAY}T09:00", patient)
    second = b.find_or_add_patient("Second Person", "5550177", "1980-01-01")
    third = b.find_or_add_patient("Third Person", "5550178", "1980-01-02")
    wanted: list[tuple[int, b.Part]] = [(third, "afternoon"), (second, "morning"), (third, "any")]
    for who, part in wanted:
        b.join_waitlist(patient_id=who, doctor_id=AHMED, from_date=MONDAY, to_date=MONDAY, part=part, reason="x")
    b.cancel(a["id"])
    offer = one("SELECT * FROM waitlist WHERE status = 'offered'")
    assert offer["patient_id"] == second
    assert "09:00" not in b.free_times(AHMED, MONDAY)
    b.decline_offer(offer)
    offer = one("SELECT * FROM waitlist WHERE status = 'offered'")
    assert offer["patient_id"] == third
    assert b.accept_offer(offer)["start"] == f"{MONDAY}T09:00"
    with pytest.raises(BookingError):
        b.accept_offer(one("SELECT * FROM waitlist WHERE id = ?", offer["id"]))


def test_an_unanswered_offer_expires(patient: int, later) -> None:  # type: ignore[no-untyped-def]
    a = book(f"{MONDAY}T15:00", patient)
    b.join_waitlist(patient_id=patient, doctor_id=AHMED, from_date=MONDAY, to_date=MONDAY, part="any", reason="x")
    b.cancel(a["id"])
    later(hours=3)
    b.run_schedule()
    assert one("SELECT status FROM waitlist")["status"] == "expired"
    assert "15:00" in b.free_times(AHMED, MONDAY)


def test_one_reminder_the_day_before(patient: int, later) -> None:  # type: ignore[no-untyped-def]
    def reminders() -> int:
        return len(fetch_all("SELECT 1 FROM messages WHERE kind = 'reminder'"))

    book("2027-01-13T09:00", patient)
    b.run_schedule()
    assert reminders() == 0
    later(hours=26)
    b.run_schedule()
    b.run_schedule()
    assert reminders() == 1


def test_patients_are_matched_by_phone_birth_date_and_a_similar_name(patient: int) -> None:
    assert b.find_or_add_patient("Tesst Person", "(555) 0199", "1990-02-03") == patient
    assert b.find_or_add_patient("Olivia Person", "5550199", "1990-02-03") != patient
    for phone in ["123", "five five five"]:
        with pytest.raises(BookingError, match="phone number"):
            b.find_or_add_patient("A Person", phone, "1990-02-03")
    for dob in ["1990-02-30", "2030-01-01", "1850-01-01", "March"]:
        with pytest.raises(BookingError, match="date of birth"):
            b.find_or_add_patient("A Person", "5550199", dob)


def test_suggested_times_are_near_the_asked_time_and_part_of_the_day() -> None:
    assert b.find_slots(doctor_id=AHMED, from_date=MONDAY, time="15:00", limit=1)[0].start == f"{MONDAY}T15:00"
    assert all(s.start[11:] >= "17:00" for s in b.find_slots(part="evening"))
    assert all(s.start > now_local() for s in b.find_slots(from_date="2020-01-01"))


def test_a_named_weekday_gives_only_that_weekday() -> None:
    found = b.find_slots(doctor_id=AHMED, on_weekday=4, limit=3)
    assert len(found) == 3
    assert all(weekday(s.start) == 4 for s in found)
