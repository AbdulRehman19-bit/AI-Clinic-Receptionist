"""The web API for the call page, the links in texts, and the staff dashboard."""

import asyncio
import re
from datetime import UTC, datetime
from itertools import pairwise
from pathlib import Path
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import AfterValidator, BaseModel, Field, StringConstraints

from . import booking, hub
from .auth import SignInError, audit, cookie, hash_password, sign_in, sign_out, who_is
from .clinic_time import add_days, clock, is_date, is_time, now_local, say_when, today
from .config import config
from .db import Row, fetch_all, fetch_one, insert, run, settings, transaction
from .llm import llm_ready

OK = {"ok": True}


def _check(test: Any, message: str) -> AfterValidator:
    def check(value: str) -> str:
        if not test(value):
            raise ValueError(message)
        return value

    return AfterValidator(check)


def _matching(pattern: str, message: str) -> AfterValidator:
    return _check(lambda v: re.fullmatch(pattern, v), message)


Date = Annotated[str, _check(is_date, "must be a date")]
Time = Annotated[str, _check(is_time, "must be a time")]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Money = Annotated[int, Field(ge=0, le=100_000)]


def explain(error: dict[str, Any]) -> str:
    """What was wrong with the input, in words the staff can act on: "Name cannot be empty"."""
    limit = error.get("ctx", {})
    message = {
        "json_invalid": "",
        "missing": "is missing",
        "string_type": "must be text",
        "string_too_short": f"must have at least {limit.get('min_length')} characters",
        "string_too_long": f"must be at most {limit.get('max_length')} characters",
        "int_type": "must be a whole number",
        "int_parsing": "must be a whole number",
        "int_from_float": "must be a whole number",
        "greater_than_equal": f"must be at least {limit.get('ge')}",
        "less_than_equal": f"must be at most {limit.get('le')}",
        "too_long": "has too many entries",
        "literal_error": f"must be {limit.get('expected')}",
    }.get(error["type"], error["msg"].removeprefix("Value error, "))
    if error["type"] == "json_invalid":
        return "That was not valid JSON."
    if limit.get("min_length") == 1:
        message = "cannot be empty"
    name = str(error["loc"][-1]).replace("_", " ") if error["loc"] else "input"
    return f"{name[:1].upper()}{name[1:]} {message}"


def _need(row: Row | None) -> Row:
    if not row:
        raise HTTPException(404, "Not found.")
    return row


# ---- Who is asking


async def _signed_in(request: Request) -> Row:
    me = who_is(request.headers)
    if not me:
        raise HTTPException(401, "Please sign in.")
    return me


Me = Annotated[Row, Depends(_signed_in)]


async def _manager_only(me: Me) -> Row:
    if me["role"] != "manager":
        raise HTTPException(403, "Only the manager can do this.")
    return me


Manager = Annotated[Row, Depends(_manager_only)]

public = APIRouter(prefix="/api")
staff = APIRouter(prefix="/api", dependencies=[Depends(_signed_in)])


# ---- The call page and the links in texts


@public.get("/status")
async def status() -> dict[str, Any]:
    s = settings()
    return {
        "speech": bool(config.deepgram.key),
        "ai": llm_ready(),
        "clinic": s["clinic_name"],
        "receptionist": s["receptionist_name"],
        "emergency": s["emergency_number"],
        "recorded": s["record_calls"] == "yes",
        "keepDays": int(s["keep_days"]),
        "currency": s["currency"],
        "doctors": fetch_all("SELECT name, specialty, about, fee, follow_up_fee FROM doctors WHERE active = 1"),
        "sample": fetch_one(
            "SELECT name, phone, dob FROM patients WHERE phone = '5550142' AND name = 'Emily Carter'"
        ),
    }  # fmt: skip


class Login(BaseModel):
    username: Annotated[str, Field(max_length=100)]
    password: Annotated[str, Field(max_length=200)]


@public.post("/login")
async def login(body: Login, request: Request, response: Response) -> dict[str, bool]:
    try:
        token = await sign_in(request.client.host if request.client else "", body.username, body.password)
    except SignInError as e:
        raise HTTPException(e.status, str(e)) from None
    response.headers["set-cookie"] = cookie(request.headers, token)
    return OK


@public.get("/calls/{call_id}/messages")
async def call_messages(call_id: str) -> list[Row]:
    """Messages belong to a call only while it is live; the call page shows them as the caller's phone would."""
    live = hub.calls.get(call_id)
    call = _need(fetch_one("SELECT patient_id FROM calls WHERE id = ?", call_id))
    if not live or not call["patient_id"]:
        return []
    return fetch_all(
        """SELECT m.id, m.body, m.link, m.kind FROM messages m JOIN patients p ON p.phone = m.phone
        WHERE p.id = ? AND m.created_at >= ? ORDER BY m.id""",
        call["patient_id"], now_local(datetime.fromtimestamp(live.started_at / 1000, UTC)),
    )  # fmt: skip


@public.get("/links/{token}")
async def link(token: str) -> dict[str, Any]:
    clinic = settings()["clinic_name"]
    a = fetch_one("SELECT id FROM appointments WHERE token = ?", token)
    if a:
        x = booking.get_appointment(a["id"])
        past = x["status"] == "booked" and x["start"] < now_local()
        return {
            "kind": "appointment",
            "clinic": clinic,
            "doctor": x["doctor"],
            "when": say_when(x["start"]),
            "status": "past" if past else x["status"],
            "confirmed": bool(x["confirmed"]),
            "ref": x["ref"],
        }
    w = _need(
        fetch_one("SELECT w.*, d.name doctor FROM waitlist w JOIN doctors d ON d.id = w.doctor_id WHERE w.token = ?", token)
    )  # fmt: skip
    is_open = w["status"] == "offered" and w["offer_expires"] > clock.ms()
    return {
        "kind": "offer",
        "clinic": clinic,
        "doctor": w["doctor"],
        "when": say_when(w["offered_start"]) if w["offered_start"] else "",
        "status": "offered" if is_open else "done" if w["status"] == "done" else "ended",
    }


class LinkAction(BaseModel):
    action: Literal["confirm", "cancel", "accept", "decline"]


@public.post("/links/{token}")
async def use_link(token: str, body: LinkAction) -> dict[str, bool]:
    a = fetch_one("SELECT * FROM appointments WHERE token = ?", token)
    w = None if a else _need(fetch_one("SELECT * FROM waitlist WHERE token = ?", token))
    if a and (a["status"] != "booked" or a["start"] < now_local()):
        raise HTTPException(409, "This appointment is no longer active.")
    if a and body.action == "confirm":
        run("UPDATE appointments SET confirmed = 1 WHERE id = ?", a["id"])
    elif a and body.action == "cancel":
        booking.cancel(a["id"])
    elif w and body.action == "accept":
        booking.accept_offer(w)
    elif w and body.action == "decline":
        booking.decline_offer(w)
    else:
        raise HTTPException(400, "That is not possible here.")
    hub.changed()
    return OK


# ---- The dashboard: visits


@staff.get("/me")
async def me(me: Me) -> Row:
    return me


@staff.post("/logout")
async def logout(request: Request, response: Response) -> dict[str, bool]:
    sign_out(request.headers)
    response.headers["set-cookie"] = cookie(request.headers, "")
    return OK


@staff.get("/appointments")
async def appointments(request: Request) -> list[Row]:
    query = request.query_params
    first = _date_from(query.get("from", today()))
    last = _date_from(query.get("to", first))
    return fetch_all(
        """SELECT a.id, a.ref, a.start, a.end, a.reason, a.status, a.confirmed, a.source, a.call_id, a.doctor_id,
        p.id patient_id, p.name patient, p.phone, p.dob, d.name doctor
        FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN doctors d ON d.id = a.doctor_id
        WHERE substr(a.start, 1, 10) BETWEEN ? AND ? ORDER BY a.start, d.name""",
        first, last,
    )  # fmt: skip


def _date_from(text: str | None) -> str:
    if not text or not is_date(text):
        raise HTTPException(400, "Input must be a date")
    return text


class NewAppointment(BaseModel):
    doctor_id: int
    start: str
    name: Text
    phone: str
    dob: Date
    reason: Text


@staff.post("/appointments")
async def add_appointment(body: NewAppointment, me: Me) -> Row:
    patient_id = booking.find_or_add_patient(body.name, body.phone, body.dob)
    a = booking.book(
        patient_id=patient_id, doctor_id=body.doctor_id, start=body.start, reason=body.reason, source="front desk"
    )
    audit(me["name"], f"Booked {a['ref']} for {a['patient']}")
    return a


class AppointmentChange(BaseModel):
    status: Literal["completed", "no_show", "cancelled"] | None = None
    start: str | None = None


@staff.patch("/appointments/{appointment_id}")
async def change_appointment(appointment_id: int, body: AppointmentChange, me: Me) -> dict[str, bool]:
    a = booking.get_appointment(appointment_id)
    if body.start:
        booking.reschedule(a["id"], body.start)
        done = "Moved"
    elif body.status == "cancelled":
        booking.cancel(a["id"])
        done = "Marked as cancelled"
    elif body.status:
        if a["start"] > now_local():
            raise HTTPException(409, "This visit has not started yet.")
        if a["status"] == "cancelled":
            raise HTTPException(409, "This visit was cancelled.")
        run("UPDATE appointments SET status = ? WHERE id = ?", body.status, a["id"])
        done = f"Marked as {body.status.replace('_', ' ')}"
    else:
        raise HTTPException(400, "Nothing to change.")
    audit(me["name"], f"{done}: {a['ref']}, {a['patient']}")
    return OK


@staff.get("/doctors/{doctor_id}/free")
async def free(doctor_id: int, date: str | None = None) -> list[str]:
    return booking.free_times(doctor_id, _date_from(date))


# ---- Calls


def _recording(call_id: str) -> Path:
    return config.data_dir / "recordings" / f"{call_id}.wav"


def delete_call(call_id: str) -> None:
    _recording(call_id).unlink(missing_ok=True)
    run("DELETE FROM calls WHERE id = ?", call_id)


def delete_old_calls() -> None:
    """Recordings and transcripts are removed after the number of days set in Settings."""
    before = add_days(today(), -int(settings()["keep_days"]))
    for c in fetch_all("SELECT id FROM calls WHERE substr(started_at, 1, 10) < ?", before):
        delete_call(c["id"])


@staff.get("/calls")
async def calls() -> list[Row]:
    return fetch_all(
        """SELECT c.*, p.name patient,
        (SELECT ROUND(AVG(reply_ms)) FROM call_lines WHERE call_id = c.id) reply_ms
        FROM calls c LEFT JOIN patients p ON p.id = c.patient_id
        WHERE c.seconds IS NOT NULL ORDER BY c.started_at DESC, c.rowid DESC LIMIT 200"""
    )


@staff.get("/calls/{call_id}")
async def call(call_id: str, me: Me) -> Row:
    c = _need(
        fetch_one(
            "SELECT c.*, p.name patient, p.phone FROM calls c LEFT JOIN patients p ON p.id = c.patient_id "
            "WHERE c.id = ?",
            call_id,
        )
    )
    audit(me["name"], f"Opened the call of {c['patient'] or 'an unknown caller'}, {c['started_at'].replace('T', ' ')}")
    lines = fetch_all("SELECT id, role, text, at_ms, reply_ms FROM call_lines WHERE call_id = ? ORDER BY id", call_id)
    return {**c, "lines": lines}


@staff.get("/calls/{call_id}/audio")
async def call_audio(call_id: str, me: Me, request: Request) -> FileResponse:
    _need(fetch_one("SELECT id FROM calls WHERE id = ? AND recording = 1", call_id))
    file = _recording(call_id)
    if not file.exists():
        raise HTTPException(404, "The recording has been deleted.")
    if "range" not in request.headers:
        audit(me["name"], f"Played the recording of call {call_id}")
    return FileResponse(file, media_type="audio/wav")


@staff.delete("/calls/{call_id}")
async def remove_call(call_id: str, me: Me) -> dict[str, bool]:
    _need(fetch_one("SELECT id FROM calls WHERE id = ?", call_id))
    if call_id in hub.calls:
        raise HTTPException(409, "This call is still going on.")
    delete_call(call_id)
    audit(me["name"], f"Deleted call {call_id}")
    return OK


# ---- Things to do


@staff.get("/tasks")
async def tasks() -> list[Row]:
    return fetch_all("SELECT * FROM tasks ORDER BY status = 'done', urgent DESC, id DESC LIMIT 200")


class TaskChange(BaseModel):
    status: Literal["open", "done"]


@staff.patch("/tasks/{task_id}")
async def change_task(task_id: int, body: TaskChange, me: Me) -> dict[str, bool]:
    t = _need(fetch_one("SELECT * FROM tasks WHERE id = ?", task_id))
    if t["status"] == body.status:
        return OK
    run("UPDATE tasks SET status = ? WHERE id = ?", body.status, task_id)
    if t["kind"] == "refill" and body.status == "done":
        medicine = t["detail"].removeprefix("Refill request: ").split(".")[0]
        booking.send_message(t["phone"], "refill", f"Your {medicine} refill is approved and ready to collect.")
    audit(me["name"], f"{'Finished' if body.status == 'done' else 'Reopened'}: {t['kind']} for {t['name']}")
    return OK


@staff.get("/messages")
async def messages() -> list[Row]:
    return fetch_all("SELECT * FROM messages ORDER BY id DESC LIMIT 200")


@staff.get("/waitlist")
async def waitlist() -> list[Row]:
    return fetch_all(
        """SELECT w.id, w.from_date, w.to_date, w.part, w.reason, w.status, w.offered_start, p.name patient, p.phone,
        d.name doctor FROM waitlist w JOIN patients p ON p.id = w.patient_id JOIN doctors d ON d.id = w.doctor_id
        ORDER BY w.status NOT IN ('waiting', 'offered'), w.id LIMIT 200"""
    )


LABS = "SELECT l.*, p.name patient, p.phone FROM lab_reports l JOIN patients p ON p.id = l.patient_id"


@staff.get("/labs")
async def labs() -> list[Row]:
    return fetch_all(f"{LABS} ORDER BY l.id DESC")


class NewLab(BaseModel):
    patient_id: int
    test: Text


@staff.post("/labs")
async def add_lab(body: NewLab) -> dict[str, bool]:
    _need(fetch_one("SELECT id FROM patients WHERE id = ?", body.patient_id))
    insert(
        "INSERT INTO lab_reports (patient_id, test, created_at) VALUES (?, ?, ?)",
        body.patient_id, body.test, now_local(),
    )  # fmt: skip
    return OK


@staff.patch("/labs/{lab_id}")
async def lab_ready(lab_id: int, me: Me) -> dict[str, bool]:
    report = _need(fetch_one(f"{LABS} WHERE l.id = ?", lab_id))
    if report["status"] == "ready":
        return OK
    run("UPDATE lab_reports SET status = 'ready' WHERE id = ?", lab_id)
    body = "Your lab report is ready. Please call us or book a visit to go through it with your doctor."
    booking.send_message(report["phone"], "lab report", body)
    audit(me["name"], f"Marked a lab report ready for {report['patient']}")
    return OK


@staff.get("/patients")
async def patients() -> list[Row]:
    return fetch_all("SELECT id, name, phone, dob FROM patients ORDER BY name")


# ---- Doctors and settings


class Hours(BaseModel):
    weekday: Annotated[int, Field(ge=0, le=6)]
    start: Time
    end: Time


class Leave(BaseModel):
    from_date: Date
    to_date: Date


class Doctor(BaseModel):
    name: Text
    specialty: Text
    sees: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]
    fee: Money
    follow_up_fee: Money | None = None
    about: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] = ""
    slot_minutes: Annotated[int, Field(ge=5, le=240)]
    active: bool
    hours: Annotated[list[Hours], Field(max_length=30)]
    leave: Annotated[list[Leave], Field(max_length=50)]


@staff.get("/doctors")
async def doctors() -> list[Row]:
    return [
        {
            **d,
            "active": bool(d["active"]),
            "hours": fetch_all(
                "SELECT weekday, start, end FROM doctor_hours WHERE doctor_id = ? ORDER BY weekday, start", d["id"]
            ),
            "leave": fetch_all(
                "SELECT from_date, to_date FROM doctor_leave WHERE doctor_id = ? AND to_date >= ? ORDER BY from_date",
                d["id"], today(),
            ),
        }
        for d in fetch_all("SELECT * FROM doctors ORDER BY active DESC, id")
    ]  # fmt: skip


def _save_doctor(doctor_id: int | None, d: Doctor) -> int:
    if any(h.end <= h.start for h in d.hours):
        raise HTTPException(400, "Each working period must end after it starts.")
    in_order = sorted(d.hours, key=lambda h: (h.weekday, h.start))
    for a, b in pairwise(in_order):
        if a.weekday == b.weekday and b.start < a.end:
            raise HTTPException(400, "Working periods on the same day must not overlap.")
    if any(x.to_date < x.from_date for x in d.leave):
        raise HTTPException(400, "Leave must end on or after its first day.")
    with transaction():
        if doctor_id is None:
            doctor_id = insert("INSERT INTO doctors (name, specialty, fee, slot_minutes) VALUES ('', '', 0, 15)")
        run(
            """UPDATE doctors SET name = ?, specialty = ?, sees = ?, fee = ?, follow_up_fee = ?, about = ?,
            slot_minutes = ?, active = ? WHERE id = ?""",
            d.name, d.specialty, d.sees, d.fee, d.follow_up_fee, d.about, d.slot_minutes, int(d.active), doctor_id,
        )  # fmt: skip
        run("DELETE FROM doctor_hours WHERE doctor_id = ?", doctor_id)
        run("DELETE FROM doctor_leave WHERE doctor_id = ?", doctor_id)
        for h in d.hours:
            run(
                "INSERT INTO doctor_hours (doctor_id, weekday, start, end) VALUES (?, ?, ?, ?)",
                doctor_id, h.weekday, h.start, h.end,
            )  # fmt: skip
        for x in d.leave:
            run(
                "INSERT INTO doctor_leave (doctor_id, from_date, to_date) VALUES (?, ?, ?)",
                doctor_id, x.from_date, x.to_date,
            )  # fmt: skip
    return doctor_id


@staff.post("/doctors")
async def add_doctor(body: Doctor, me: Me) -> dict[str, int]:
    doctor_id = _save_doctor(None, body)
    audit(me["name"], f"Added {body.name}")
    return {"id": doctor_id}


@staff.put("/doctors/{doctor_id}")
async def change_doctor(doctor_id: int, body: Doctor, me: Me) -> dict[str, bool]:
    _need(fetch_one("SELECT id FROM doctors WHERE id = ?", doctor_id))
    _save_doctor(doctor_id, body)
    audit(me["name"], f"Changed {body.name}")
    return OK


class ClinicSettings(BaseModel):
    clinic_name: Text
    receptionist_name: Text
    address: Text
    phone: Text
    emergency_number: Annotated[str, _matching(r"[0-9]{2,6}", "must be 2 to 6 digits")]
    currency: Annotated[str, StringConstraints(strip_whitespace=True, max_length=5)]
    record_calls: Literal["yes", "no"]
    keep_days: Annotated[str, _matching(r"[1-9][0-9]{0,3}", "must be a number of days")]


class ClinicAnswer(BaseModel):
    topic: Text
    answer: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]


class SettingsBody(BaseModel):
    settings: ClinicSettings
    answers: Annotated[list[ClinicAnswer], Field(max_length=60)]


@staff.get("/settings")
async def get_settings() -> dict[str, Any]:
    return {"settings": settings(), "answers": fetch_all("SELECT * FROM answers ORDER BY id")}


@staff.put("/settings")
async def change_settings(body: SettingsBody, me: Me) -> dict[str, bool]:
    with transaction():
        for item in body.settings.model_dump().items():
            run("INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", *item)
        run("DELETE FROM answers")
        for a in body.answers:
            run("INSERT INTO answers (topic, answer) VALUES (?, ?)", a.topic, a.answer)
    audit(me["name"], "Changed clinic settings")
    delete_old_calls()
    return OK


# ---- Reports


@staff.get("/reports")
async def reports(request: Request) -> dict[str, Any]:
    asked = request.query_params.get("days", "")
    days = min(90, max(1, int(asked))) if re.fullmatch(r"[0-9]{1,4}", asked) and int(asked) else 7
    first = add_days(today(), 1 - days)
    finished = "seconds IS NOT NULL AND substr(started_at, 1, 10) >= ?"
    replies = fetch_all(
        """SELECT l.reply_ms ms FROM call_lines l JOIN calls c ON c.id = l.call_id
        WHERE l.reply_ms IS NOT NULL AND substr(c.started_at, 1, 10) >= ? ORDER BY ms""",
        first,
    )
    sample = "SELECT COUNT(*) n FROM appointments WHERE source = 'sample' AND substr(start, 1, 10) >= ?"
    return {
        "from": first,
        "days": days,
        "calls": fetch_one(f"SELECT COUNT(*) n, ROUND(AVG(seconds)) seconds FROM calls WHERE {finished}", first),
        "outcomes": fetch_all(
            f"SELECT outcome, COUNT(*) n FROM calls WHERE {finished} GROUP BY outcome ORDER BY n DESC", first
        ),
        "replies": [r["ms"] for r in replies],
        "visits": fetch_all(
            "SELECT status, COUNT(*) n FROM appointments WHERE substr(start, 1, 10) BETWEEN ? AND ? GROUP BY status",
            first, today(),
        ),
        "sampleVisits": _need(fetch_one(sample, first))["n"],
    }  # fmt: skip


# ---- Staff accounts, for the manager


class NewStaff(BaseModel):
    username: Annotated[
        str,
        StringConstraints(strip_whitespace=True),
        _matching(r"(?i)[a-z0-9._-]{3,30}", "must be 3 to 30 letters or numbers"),
    ]
    name: Text
    password: Annotated[str, Field(min_length=10, max_length=200)]


@staff.get("/staff")
async def staff_list(me: Manager) -> list[Row]:
    return fetch_all("SELECT id, username, name, role FROM staff ORDER BY id")


@staff.post("/staff")
async def add_staff(body: NewStaff, me: Manager) -> dict[str, bool]:
    if fetch_one("SELECT 1 FROM staff WHERE username = ?", body.username):
        raise HTTPException(409, "That username is taken.")
    pass_hash = await asyncio.to_thread(hash_password, body.password)
    insert(
        "INSERT INTO staff (username, name, role, pass_hash) VALUES (?, ?, 'staff', ?)",
        body.username, body.name, pass_hash,
    )  # fmt: skip
    audit(me["name"], f"Added staff member {body.name}")
    return OK


@staff.delete("/staff/{staff_id}")
async def remove_staff(staff_id: int, me: Manager) -> dict[str, bool]:
    s = _need(fetch_one("SELECT * FROM staff WHERE id = ?", staff_id))
    if s["role"] == "manager":
        raise HTTPException(409, "The manager account cannot be removed.")
    run("DELETE FROM staff WHERE id = ?", staff_id)
    audit(me["name"], f"Removed staff member {s['name']}")
    return OK


@staff.get("/audit")
async def audit_log(me: Manager) -> list[Row]:
    return fetch_all("SELECT * FROM audit ORDER BY id DESC LIMIT 300")


def error_response(status: int, message: str) -> JSONResponse:
    return JSONResponse({"error": message}, status)
