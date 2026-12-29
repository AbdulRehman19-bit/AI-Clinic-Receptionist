"""The dashboard API and the links in texts: who may do what, and clear answers to bad input."""

import asyncio
import http.client
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest
import pytest_asyncio
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from server import auth
from server.api import delete_old_calls
from server.booking import find_slots
from server.db import Row, fetch_all, fetch_one, run
from server.prompt import emergency_line, system_prompt

from .stand_ins import Clinic

ADMIN = {"username": "admin", "password": "test-password-only"}


@pytest_asyncio.fixture(loop_scope="module")
async def web(clinic: Clinic) -> AsyncIterator[httpx.AsyncClient]:
    """A visitor who is not signed in."""
    auth._tries.clear()
    async with httpx.AsyncClient(base_url=clinic.url, trust_env=False) as client:
        yield client


@pytest_asyncio.fixture(loop_scope="module")
async def staff(web: httpx.AsyncClient) -> httpx.AsyncClient:
    """The manager, signed in."""
    assert (await web.post("/api/login", json=ADMIN)).status_code == 200
    return web


def one(sql: str, *args: object) -> Row:
    row = fetch_one(sql, *args)
    assert row
    return row


async def first_doctor(staff: httpx.AsyncClient) -> dict[str, Any]:
    return dict((await staff.get("/api/doctors")).json()[0])


async def test_patient_data_needs_a_sign_in(clinic: Clinic, web: httpx.AsyncClient) -> None:
    for p in (
        "appointments",
        "calls",
        "patients",
        "tasks",
        "messages",
        "reports",
        "settings",
        "audit",
        "calls/x/audio",
    ):
        assert (await web.get(f"/api/{p}")).status_code == 401, p
    with pytest.raises(InvalidStatus):
        await connect(f"ws://127.0.0.1:{clinic.port}/ws/desk")


async def test_signing_in_with_a_safe_cookie(web: httpx.AsyncClient) -> None:
    assert (await web.post("/api/login", json={**ADMIN, "password": "wrong"})).status_code == 401
    cookie = (await web.post("/api/login", json=ADMIN)).headers["set-cookie"]
    assert "HttpOnly; SameSite=Strict" in cookie
    assert (await web.get("/api/me")).json()["role"] == "manager"
    assert not any(s["token_hash"] in cookie for s in fetch_all("SELECT * FROM staff_sessions"))
    await web.post("/api/logout", json={})
    assert (await web.get("/api/me")).status_code == 401


async def test_other_websites_cannot_make_changes(clinic: Clinic, staff: httpx.AsyncClient) -> None:
    evil = {"origin": "http://evil.example"}
    assert (await staff.post("/api/labs", json={"patient_id": 1, "test": "x"}, headers=evil)).status_code == 403
    own = {"origin": clinic.url}
    assert (await staff.post("/api/labs", json={"patient_id": 1, "test": "x"}, headers=own)).status_code == 200
    with pytest.raises(InvalidStatus):
        await connect(f"ws://127.0.0.1:{clinic.port}/ws/call", additional_headers=evil)


async def test_front_desk_booking_moving_and_cancelling(staff: httpx.AsyncClient) -> None:
    first, second = find_slots(doctor_id=1)[:2]
    b = {
        "doctor_id": 1, "start": first.start, "name": "Walk In", "phone": "5550111", "dob": "1999-09-09",
        "reason": "Fever",
    }  # fmt: skip
    a = (await staff.post("/api/appointments", json=b)).json()
    taken = await staff.post("/api/appointments", json={**b, "name": "Someone Else", "phone": "5550112"})
    assert taken.status_code == 409
    url = f"/api/appointments/{a['id']}"
    assert (await staff.patch(url, json={"status": "completed"})).status_code == 409
    assert (await staff.patch(url, json={"start": second.start})).status_code == 200
    assert one("SELECT start FROM appointments WHERE id = ?", a["id"])["start"] == second.start

    link = f"/api/links/{a['token']}"
    shown = await staff.get(link)
    assert shown.json()["status"] == "booked"
    assert "Walk In" not in shown.text
    await staff.post(link, json={"action": "confirm"})
    assert one("SELECT confirmed FROM appointments WHERE id = ?", a["id"])["confirmed"] == 1
    await staff.post(link, json={"action": "cancel"})
    assert (await staff.post(link, json={"action": "cancel"})).status_code == 409
    assert (await staff.get("/api/links/nonsense")).status_code == 404


async def test_bad_input_gets_a_clear_message_not_a_crash(staff: httpx.AsyncClient) -> None:
    b = {"doctor_id": 1, "start": "x", "name": " ", "phone": "1", "dob": "1999-09-09", "reason": "x"}
    r = await staff.post("/api/appointments", json=b)
    assert (r.status_code, r.json()) == (400, {"error": "Name cannot be empty"})
    r = await staff.post("/api/appointments", json={**b, "name": "A B", "dob": "1999-02-30"})
    assert r.json() == {"error": "Dob must be a date"}
    assert (await staff.get("/api/appointments?from=nope")).status_code == 400
    d = await first_doctor(staff)
    url = f"/api/doctors/{d['id']}"
    backwards = [{"weekday": 1, "start": "10:00", "end": "09:00"}]
    assert "end after" in (await staff.put(url, json={**d, "hours": backwards})).json()["error"]
    twice = [{"weekday": 1, "start": "09:00", "end": "12:00"}, {"weekday": 1, "start": "11:00", "end": "13:00"}]
    assert "overlap" in (await staff.put(url, json={**d, "hours": twice})).json()["error"]
    is_json = {"content-type": "application/json"}
    assert (await staff.post("/api/login", content="{", headers=is_json)).status_code == 400
    assert (await staff.post("/api/login", content="a=b")).status_code == 415
    assert (await staff.post("/api/login", content=b" " * 300_000, headers=is_json)).status_code == 413
    assert (await staff.get("/api/nothing-here")).json() == {"error": "Not found."}


async def test_settings_reach_the_receptionist_on_the_next_call(staff: httpx.AsyncClient) -> None:
    now = (await staff.get("/api/settings")).json()
    new = {
        "settings": {**now["settings"], "emergency_number": "112"},
        "answers": [*now["answers"], {"topic": "Wifi", "answer": "Free guest wifi."}],
    }
    assert (await staff.put("/api/settings", json=new)).status_code == 200
    assert "Free guest wifi" in system_prompt(True)
    assert "1 1 2" in emergency_line()


async def test_fees_and_doctor_details_can_be_edited_and_reach_the_receptionist(staff: httpx.AsyncClient) -> None:
    d = await first_doctor(staff)
    url = f"/api/doctors/{d['id']}"
    changed = {**d, "fee": 52, "follow_up_fee": 31, "about": "Speaks French."}
    assert (await staff.put(url, json=changed)).status_code == 200
    assert f"Speaks French. Visit {d['slot_minutes']} minutes. Fee $52, follow-up $31." in system_prompt(True)
    await staff.put(url, json={**d, "fee": 52, "follow_up_fee": None})
    assert "Fee $52. Hours" in system_prompt(True)
    assert (await staff.put(url, json={**d, "fee": -5})).status_code == 400
    shown = (await staff.get("/api/status")).json()
    doctor = shown["doctors"][0]
    assert (shown["currency"], doctor["fee"], doctor["follow_up_fee"]) == ("$", 52, None)
    await staff.put(url, json=d)


async def test_approving_a_refill_texts_the_patient(staff: httpx.AsyncClient) -> None:
    run(
        "INSERT INTO tasks (kind, name, phone, detail, created_at) "
        "VALUES ('refill', 'A', '5550142', 'Refill request: Metformin. Two boxes', '2027-01-01T09:00')"
    )
    task = one("SELECT id FROM tasks WHERE kind = 'refill'")
    await staff.patch(f"/api/tasks/{task['id']}", json={"status": "done"})
    assert "Your Metformin refill" in one("SELECT body FROM messages WHERE kind = 'refill'")["body"]
    assert any("Finished: refill" in a["action"] for a in (await staff.get("/api/audit")).json())


async def test_old_calls_are_deleted(clinic: Clinic) -> None:
    run("INSERT INTO calls (id, started_at, seconds, channel) VALUES ('old', '2020-01-01T09:00', 5, 'voice')")
    delete_old_calls()
    assert not fetch_one("SELECT 1 FROM calls WHERE id = 'old'")


async def test_staff_accounts_are_not_managers_and_are_shut_out_when_removed(
    clinic: Clinic, staff: httpx.AsyncClient
) -> None:
    sam = {"username": "sam", "password": "long-enough-1"}
    assert (await staff.post("/api/staff", json={**sam, "name": "Sam", "password": "short"})).status_code == 400
    assert (await staff.post("/api/staff", json={**sam, "name": "Sam"})).status_code == 200
    async with httpx.AsyncClient(base_url=clinic.url, trust_env=False) as his:
        await his.post("/api/login", json=sam)
        assert (await his.get("/api/staff")).status_code == 403
        assert (await his.get("/api/tasks")).status_code == 200
        sam_id = one("SELECT id FROM staff WHERE username = 'sam'")["id"]
        await staff.delete(f"/api/staff/{sam_id}")
        assert (await his.get("/api/tasks")).status_code == 401


async def test_repeated_wrong_passwords_are_slowed_down(web: httpx.AsyncClient) -> None:
    wrong = {**ADMIN, "password": "wrong"}
    answers = await asyncio.gather(*(web.post("/api/login", json=wrong) for _ in range(8)))
    assert sorted(a.status_code for a in answers) == [401] * 5 + [429] * 3
    assert (await web.post("/api/login", json=ADMIN)).status_code == 429


async def test_only_the_built_pages_can_be_downloaded(
    clinic: Clinic, web: httpx.AsyncClient, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    pages = tmp_path / "dist"
    (pages / "assets").mkdir(parents=True)
    (pages / "index.html").write_text("front page")
    (pages / "assets" / "app-1.js").write_text("code")
    (tmp_path / ".env").write_text("KEY=secret")
    monkeypatch.setattr("server.app.PAGES", pages)
    script = await web.get("/assets/app-1.js")
    assert (script.text, script.headers["content-type"].split(";")[0]) == ("code", "text/javascript")
    assert (await web.get("/staff")).text == "front page"

    def ask(path: str) -> str:
        """httpx tidies "../" away, so this sends the address as it is."""
        c = http.client.HTTPConnection("127.0.0.1", clinic.port, timeout=3)
        c.request("GET", path)
        return c.getresponse().read().decode()

    for path in ["/../.env", "/..%2f.env", "/%2e%2e/.env", "/..%5c.env", "/assets/../../.env"]:
        assert "secret" not in await asyncio.to_thread(ask, path), path
