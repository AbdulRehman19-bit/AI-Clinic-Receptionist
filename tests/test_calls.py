"""Whole calls through the real server, with stand-in speech and AI: booking, privacy, interruptions, handover."""

import asyncio
import json
import re
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

import httpx
import pytest
import pytest_asyncio
from websockets.asyncio.client import connect

from server import hub
from server.booking import book, find_slots
from server.db import Row, fetch_one
from server.llm import unpause_all
from server.tools import CallState, run_tool

from .stand_ins import Caller, Clinic, Messages, Says, call_page, until

# What a caller says to give the details below.
DETAILS = "Book me in please. Maria Lopez, 555 0190, born May 5th 1985"


def slot() -> str:
    return find_slots(doctor_id=1)[0].start


def details() -> dict[str, Any]:
    return {
        "doctor_id": 1,
        "start": slot(),
        "patient_name": "Maria Lopez",
        "phone": "555 0190",
        "date_of_birth": "1985-05-05",
        "reason": "Check-up",
    }


def last_user(m: Messages) -> str:
    return str([x for x in m if x["role"] == "user"][-1]["content"])


def last_tool(m: Messages) -> dict[str, Any] | None:
    return dict(json.loads(m[-1]["content"])) if m[-1]["role"] == "tool" else None


def booked(start: str) -> Row | None:
    return fetch_one(
        "SELECT a.*, p.name, p.phone FROM appointments a JOIN patients p ON p.id = a.patient_id "
        "WHERE a.start = ? AND a.doctor_id = 1 AND a.status = 'booked'",
        start,
    )


def patient_id(phone: str) -> int:
    row = fetch_one("SELECT id FROM patients WHERE phone = ?", phone)
    assert row
    return int(row["id"])


def uses(*tools: tuple[str, dict[str, Any]], text: str = "") -> Says:
    return Says(text, list(tools))


@pytest_asyncio.fixture(autouse=True, loop_scope="module")
async def fresh(clinic: Clinic) -> AsyncIterator[None]:
    unpause_all()
    clinic.think(lambda m: Says("Okay."))
    clinic.backup.brain = lambda m, body: Says("Backup here.")
    clinic.ai.requests.clear()
    clinic.backup.requests.clear()
    clinic.speech.spoken.clear()
    yield
    for c in clinic.calls:
        await c.close()
    clinic.calls.clear()
    await until("calls to end", lambda: not hub.calls)


# ---- Booking


async def test_greets_first_and_says_it_is_automated_and_recorded(clinic: Clinic) -> None:
    c = await clinic.call()
    assert re.search("automated receptionist.*recorded", c.agent()[0])
    assert c.audio > 0


async def test_a_full_booking(clinic: Clinic) -> None:
    d = details()
    clinic.think(
        lambda m: uses(("confirm_change", {})) if "yes" in last_user(m).lower() else uses(("prepare_booking", d))
    )
    c = await clinic.call()
    await c.say(DETAILS)
    await c.answered(r"Is that right")
    assert not booked(d["start"])
    assert slot() != d["start"], "the time is held while the caller decides"
    await c.say("Yes that is right")
    await c.answered(r"^You're booked with")
    a = booked(d["start"])
    assert a and (a["name"], a["phone"]) == ("Maria Lopez", "5550190")
    assert fetch_one("SELECT 1 FROM messages WHERE phone = '5550190' AND kind = 'confirmation'")
    assert c.got("action", title="Appointment booked")


async def test_the_model_cannot_book_without_asking_the_caller(clinic: Clinic) -> None:
    d = details()
    clinic.think(lambda m: uses(("prepare_booking", d), ("confirm_change", {})))
    c = await clinic.call()
    await c.say(DETAILS)
    await c.answered(r"Is that right")
    assert not booked(d["start"])


async def test_invented_details_are_ignored_and_clear_answers_need_no_model(clinic: Clinic) -> None:
    d = details()
    # This model makes up everything the caller has not said yet.
    clinic.think(lambda m: uses(("prepare_booking", d)))
    c = await clinic.call()
    await c.say("The first one please")
    await c.answered("full name")
    assert slot() != d["start"], "the time is held already"
    used = len(clinic.ai.requests)
    await c.say("Maria Lopez.")
    await c.answered("phone number")
    await c.say("It's 555 0190")
    await c.answered("date of birth")
    await c.say("May the 5th 19 85")
    await c.answered(r"Maria Lopez.*5 ?5 ?5,? 0190.*May 5, 1985.*Is that right")
    await c.say("Yes, that is right, thank you.")
    await c.answered("You're booked")
    assert len(clinic.ai.requests) == used, "none of those answers needed the model"
    assert booked(d["start"])


async def test_a_reason_given_at_the_start_is_not_asked_for_again(clinic: Clinic) -> None:
    d = details()
    del d["reason"]

    def brain(m: Messages) -> Says:
        if (t := last_tool(m)) and "free" in t:
            return Says("Tomorrow at 9. Does that suit you?")
        if "rash" in last_user(m):
            return uses(("check_availability", {"doctor_id": 1, "reason": "Rash"}))
        return uses(("prepare_booking", d))

    clinic.think(brain)
    c = await clinic.call()
    await c.say("I have a rash")
    await c.answered("suit")
    await c.say("Yes. Maria Lopez, 555 0190, May 5th 1985")
    await c.answered("Is that right")


async def test_a_detail_can_be_corrected_after_the_read_back(clinic: Clinic) -> None:
    d = details()
    clinic.think(lambda m: uses(("prepare_booking", {"patient_name": "Pedro Lopez"} if "Pedro" in last_user(m) else d)))
    c = await clinic.call()
    await c.say(DETAILS)
    await c.answered("Maria Lopez.*right")
    await c.say("No, it is Pedro")
    await c.answered("Pedro Lopez.*right")
    await c.say("Yes")
    a = await until("booked", lambda: booked(d["start"]))
    assert a and a["name"] == "Pedro Lopez"


async def test_no_never_confirms_but_no_that_is_fine_does(clinic: Clinic) -> None:
    d = details()
    refusals: list[str] = []

    def brain(m: Messages) -> Says:
        t = last_tool(m)
        if t and "error" in t:
            refusals.append(t["error"])
            return Says("What should I change?")
        if t:
            return Says("Is that right?")
        return uses(("prepare_booking", d)) if "book" in last_user(m).lower() else uses(("confirm_change", {}))

    clinic.think(brain)
    c = await clinic.call()
    await c.say(DETAILS)
    await c.answered("right")
    await c.say("No, a different day")
    await c.answered("What should I change")
    assert "did not agree" in refusals[0]
    assert not booked(d["start"])
    await c.say("no no that is fine")
    await until("booked", lambda: booked(d["start"]))


async def _hears(c: Caller, share: float) -> None:
    """Plays only part of what she is saying."""
    await until("her words", lambda: c.state == "speaking" and c.got("audio_end", gen=c.gen))
    await c.send(t="pos", gen=c.gen, ms=round(c.played_ms(c.gen) * share))
    await asyncio.sleep(0.03)


@pytest.mark.parametrize("answer", ["yes", "right"])
async def test_a_typed_yes_counts_because_the_details_are_on_the_screen(clinic: Clinic, answer: str) -> None:
    d = details()
    clinic.think(lambda m: uses(("prepare_booking", d)))
    c = await call_page(clinic.port, mic=False)
    clinic.calls.append(c)
    await c.answered("How can I help")
    c.slow = True
    await c.send(t="text", text=DETAILS)
    await _hears(c, 0.2)
    await asyncio.sleep(1.1)
    used = len(clinic.ai.requests)
    await c.send(t="text", text=answer)
    await until("booked", lambda: booked(d["start"]))
    assert len(clinic.ai.requests) == used, "a plain yes needs no model"
    assert sum("right?" in x for x in c.agent()) == 1, c.agent()
    assert not any(x.endswith("...") for x in c.agent()), "the caller read all of it"


async def test_a_time_chosen_without_naming_the_doctor_is_held_with_the_right_one(clinic: Clinic) -> None:
    def brain(m: Messages) -> Says:
        if "knee" in last_user(m):
            t = last_tool(m)
            return Says("Does the first one suit you?") if t else uses(("check_availability", {"doctor_id": 4}))
        return uses(("prepare_booking", {"start": find_slots(doctor_id=4)[0].start}))

    clinic.think(brain)
    c = await clinic.call()
    await c.say("I'd like to see someone about my knee")
    await c.answered("suit you")
    await c.say("The first one works for me")
    await c.answered("full name")
    assert fetch_one("SELECT doctor_id FROM holds") == {"doctor_id": 4}


async def test_a_typed_yes_sent_before_the_details_could_be_read_is_checked(clinic: Clinic) -> None:
    d = details()
    clinic.think(lambda m: uses(("prepare_booking", d)))
    c = await call_page(clinic.port, mic=False)
    clinic.calls.append(c)
    await c.answered("How can I help")
    c.slow = True
    await c.send(t="text", text=DETAILS)
    await _hears(c, 0.05)
    await c.send(t="text", text="yes")
    await c.answered(r"^That's .* Is that right", listening=False)
    assert not booked(d["start"])


@pytest.mark.parametrize(
    ("share", "question"), [(0.3, r"^That's .* with Dr\. Sara Ahmed"), (0.65, r"^And the phone is 555 0190")]
)
async def test_an_early_yes_gets_one_short_check_and_never_a_second(
    clinic: Clinic, share: float, question: str
) -> None:
    d = details()
    clinic.think(lambda m: uses(("prepare_booking", d)))
    c = await clinic.call()
    c.slow = True
    await c.say(DETAILS)
    await _hears(c, share)
    used = len(clinic.ai.requests)
    await c.say("yes")
    await c.answered(question, listening=False)
    assert not booked(d["start"])
    # Early again, but this time she has only one short thing to say.
    await _hears(c, 0.6)
    await c.say("yes")
    await until("booked", lambda: booked(d["start"]))
    assert len(clinic.ai.requests) == used, "the wording never comes from the model"


async def test_yes_in_two_parts_does_not_cut_off_the_confirmation(clinic: Clinic) -> None:
    d = details()
    clinic.think(lambda m: uses(("prepare_booking", d)))
    c = await clinic.call()
    await c.say(DETAILS)
    await c.answered("Is that right")
    c.slow = True
    await c.say("Yes.")
    await c.hear("StartOfTurn", "That")
    await c.hear("EndOfTurn", "That is right.")
    await _hears(c, 0.3)
    await c.hear("StartOfTurn", "Yes")
    await c.hear("EndOfTurn", "Yes.")
    await asyncio.sleep(0.05)
    assert booked(d["start"])
    assert re.search("^You're booked with .* anything else", c.last), c.last
    await c.say("wait what time was that")
    await until("silence", lambda: c.got("clear"))


async def test_hearing_something_else_does_not_count_as_hearing_the_details(clinic: Clinic) -> None:
    d = details()

    def brain(m: Messages) -> Says:
        said = last_user(m).lower()
        if "parking" in said:
            return Says("Parking is free.")
        return uses(("prepare_booking", d)) if "book" in said else uses(("confirm_change", {}))

    clinic.think(brain)
    c = await clinic.call()
    c.slow = True
    await c.say(DETAILS)
    await _hears(c, 0.1)
    c.slow = False
    await c.say("wait is there parking")
    await c.answered("Parking is free")
    await c.say("yes")
    await c.answered(r"^That's .* Is that right")
    assert not booked(d["start"])
    await c.say("yes")
    await until("booked", lambda: booked(d["start"]))


async def test_times_come_from_the_right_doctor_even_when_the_ai_leaves_the_doctor_out(clinic: Clinic) -> None:
    found: list[dict[str, Any]] = []

    def brain(m: Messages) -> Says:
        if t := last_tool(m):
            found.append(t)
            return Says("Which time suits you?")
        return uses(("check_availability", {"reason": None}))

    clinic.think(brain)
    c = await clinic.call()
    await c.say("I'd like to see someone about my knee.")
    await c.answered("suits you")
    assert {f["doctor"] for f in found[0]["free"]} == {"Dr. Thomas Keller"}


# ---- Privacy


async def test_appointments_stay_private_until_phone_and_birth_date_match(clinic: Clinic) -> None:
    a = book(patient_id=patient_id("5550142"), doctor_id=1, start=slot(), reason="x", source="test")
    results: list[dict[str, Any]] = []
    script: list[tuple[str, dict[str, Any]]] = [
        ("prepare_cancel", {"appointment_ref": a["ref"]}),
        ("verify_patient", {"phone": "5550142", "date_of_birth": "1988-03-14"}),
        ("prepare_cancel", {"appointment_ref": a["ref"]}),
    ]

    def brain(m: Messages) -> Says:
        if t := last_tool(m):
            results.append(t)
        return uses(script.pop(0))

    clinic.think(brain)
    c = await clinic.call()
    await c.say("Cancel my visit. 555 0142, March 14th 1988")
    await c.answered("Is that right")
    assert "verify_patient first" in results[0]["error"]
    assert results[1]["verified"]
    assert a["ref"] in [x["ref"] for x in results[1]["patients"][0]["upcoming"]]
    assert "I'll cancel Emily Carter" in c.last
    still = fetch_one("SELECT status FROM appointments WHERE id = ?", a["id"])
    assert still and still["status"] == "booked"


async def test_one_patient_cannot_touch_anothers_visit_and_guessing_is_limited(clinic: Clinic) -> None:
    a = book(patient_id=patient_id("5550167"), doctor_id=1, start=slot(), reason="x", source="test")
    c = CallState(id="none", staff_online=lambda: False, on_action=lambda title, detail: None, on_alert=lambda: None)
    c.turn = 1
    c.said = ["555 0142", "14 March 1988, 1 2 3 January 1990"]

    def verify(dob: str) -> bool:
        c.check_from = 0
        found = run_tool("verify_patient", json.dumps({"phone": "5550142", "date_of_birth": dob}), c)
        return bool(found.result["verified"])

    assert verify("1988-03-14")
    refused = run_tool("prepare_cancel", json.dumps({"appointment_ref": a["ref"]}), c)
    assert "no appointment" in refused.result["error"]
    c.verified.clear()
    for day in (1, 2, 3):
        assert not verify(f"1990-01-0{day}")
    assert not verify("1988-03-14"), "even the right answer is refused after three wrong ones"


async def test_the_identity_check_asks_waits_and_gives_nothing_away(clinic: Clinic) -> None:
    shown: list[dict[str, Any]] = []

    def brain(m: Messages) -> Says:
        if t := last_tool(m):
            shown.append(t)
            return Says("Your next visit is tomorrow.")
        return uses(("verify_patient", {"phone": "5550142", "date_of_birth": "1988-03-14"}))

    clinic.think(brain)
    c = await clinic.call()
    await c.say("When is my next visit")
    await c.answered("phone number")
    await c.say("555 0142")
    await c.answered("date of birth")
    await c.say("March 15th 1988")
    await c.answered("couldn't find a match")
    assert not shown
    assert "Emily" not in c.last
    await c.say("555 0142")
    await c.answered("date of birth")
    await c.say("March 14th.")
    await asyncio.sleep(0.06)
    assert c.state == "listening", "still waiting for the year"
    await c.say("1988")
    await c.answered("next visit is tomorrow")
    assert shown[0]["verified"]


# ---- Safety


async def test_an_emergency_gets_fixed_words_without_the_model_and_alerts_staff(clinic: Clinic) -> None:
    c = await clinic.call()
    await c.say("My father has chest pain and he cannot breathe")
    await c.answered("call 911 now", listening=False)
    assert not clinic.ai.asked()
    assert fetch_one("SELECT 1 FROM tasks WHERE kind = 'emergency' AND urgent = 1 AND detail LIKE '%chest pain%'")


async def test_an_emergency_reported_after_a_question_still_goes_through(clinic: Clinic) -> None:
    report = ("report_emergency", {"situation": "Collapsed"})
    clinic.think(lambda m: Says("Please call now.") if last_tool(m) else uses(report, text="Is he awake?"))
    c = await clinic.call()
    await c.say("Something is wrong with my dad")
    await until("the alert", lambda: fetch_one("SELECT 1 FROM tasks WHERE detail LIKE '%Collapsed%'"))


# ---- Interruptions and drafts


async def test_talking_over_her_stops_her_and_she_remembers_only_what_was_heard(clinic: Clinic) -> None:
    hours = (
        "We are open Monday to Friday from nine until seven, and on Saturday from nine until five, "
        "and parking is free behind the building."
    )
    clinic.think(lambda m: Says("Sure.") if "second" in last_user(m) else Says(hours))
    c = await clinic.call()
    c.slow = True
    await c.say("When are you open")
    await until("speech", lambda: c.state == "speaking" and c.got("audio_end", gen=c.gen))
    await c.send(t="pos", gen=c.gen, ms=2000)
    await asyncio.sleep(0.03)
    await c.hear("StartOfTurn", "wait")
    await until("silence", lambda: c.got("clear"))
    assert c.last.endswith("...")
    assert "parking" not in c.last
    c.slow = False
    await c.hear("EndOfTurn", "wait second question")
    await c.answered(r"^Sure\.$")
    said = [m["content"] for m in clinic.ai.requests[-1]["messages"] if m["role"] == "assistant"][-1]
    assert "We are open" in said
    assert "parking" not in said


async def test_mm_hmm_pauses_for_a_moment_and_then_carries_on(clinic: Clinic) -> None:
    c = await clinic.call()
    c.slow = True
    await c.say("Tell me about parking")
    await until("speech", lambda: c.state == "speaking")
    await c.hear("StartOfTurn", "mm-hmm")
    await c.hear("EndOfTurn", "mm-hmm")
    await until("resume", lambda: c.got("resume"))
    assert not c.got("clear")
    assert c.state == "speaking"


async def test_an_early_draft_is_used_once_and_thrown_away_if_the_caller_goes_on(clinic: Clinic) -> None:
    c = await clinic.call()
    await c.hear("StartOfTurn", "I")
    await c.hear("EagerEndOfTurn", "I need a visit")
    await asyncio.sleep(0.06)
    assert len(c.agent()) == 1, "nothing is said before the turn is over"
    await c.hear("TurnResumed", "I need a visit on")
    await c.hear("EagerEndOfTurn", "I need a visit on Friday")
    await asyncio.sleep(0.06)
    await c.hear("EndOfTurn", "I need a visit on Friday")
    await until("one answer", lambda: len(c.agent()) == 2 and c.state == "listening")
    assert len(clinic.ai.asked()) == 2
    assert all(m["content"] != "I need a visit" for m in clinic.ai.asked()[1]["messages"])


async def test_a_draft_never_changes_records(clinic: Clinic) -> None:
    d = details()
    clinic.think(lambda m: Says("Is that right?") if last_tool(m) else uses(("prepare_booking", d)))
    c = await clinic.call()
    await c.hear("StartOfTurn", "Book")
    await c.hear("EagerEndOfTurn", DETAILS)
    await asyncio.sleep(0.08)
    assert slot() == d["start"], "no hold yet"
    await c.hear("EndOfTurn", DETAILS)
    await until("the hold", lambda: slot() != d["start"])


async def test_a_phrase_voiced_early_is_never_heard_if_the_caller_carries_on(clinic: Clinic) -> None:
    clinic.think(lambda m: Says("Both of you, then." if "and my son" in last_user(m) else "Just you, then."))
    c = await clinic.call()
    await c.hear("StartOfTurn", "It is for me")
    await c.hear("EagerEndOfTurn", "It is for me")
    await until("voiced early", lambda: any("Just you" in t for t in clinic.speech.spoken))
    await c.hear("TurnResumed", "It is for me")
    await c.hear("EndOfTurn", "It is for me and my son")
    await c.answered("Both of you")
    assert not any("Just you" in e.get("text", "") for e in c.events)


async def test_waits_longer_while_the_caller_reads_out_a_number(clinic: Clinic) -> None:
    clinic.think(lambda m: Says("What is your phone number?"))
    c = await clinic.call()
    clinic.speech.configs.clear()
    await c.say("Book a visit")
    m = await until("the new setting", lambda: clinic.speech.configs[:1])
    assert m[0]["thresholds"]["eot_threshold"] == 0.85


# ---- When a service fails


@pytest.mark.parametrize("failure", [Says(status=429), Says(status=500), Says(cut_off=True)])
async def test_falls_over_to_the_backup_model(clinic: Clinic, failure: Says) -> None:
    clinic.think(lambda m: failure)
    c = await clinic.call()
    await c.say("Hello there")
    await c.answered(r"^Backup here\.$")


async def test_if_every_model_fails_it_apologises_then_leaves_a_task_and_ends(clinic: Clinic) -> None:
    clinic.think(lambda m: Says(status=500))
    clinic.backup.brain = lambda m, body: Says(status=500)
    c = await clinic.call()
    await c.say("Hello")
    await c.answered("had a problem")
    await c.say("Hello again")
    await c.answered("technical problem", listening=False)
    await until("the end", lambda: c.got("end"))
    assert fetch_one("SELECT 1 FROM tasks WHERE detail LIKE '%technical problem%'")


async def test_tool_calls_sent_whole_still_work_and_keep_their_signature(clinic: Clinic) -> None:
    clinic.think(lambda m: Says(status=500))
    look = Says(whole_calls=True, tools=[("check_availability", {"doctor_id": 1, "time": None})])
    clinic.backup.brain = lambda m, body: Says("Here are some times.") if last_tool(m) else look
    c = await clinic.call()
    await c.say("What is free")
    await c.answered("^(Let me check|One moment|Let me look).*Here are some times")
    sent = next(m for m in clinic.backup.asked()[-1]["messages"] if m.get("tool_calls"))["tool_calls"][0]
    assert sent["extra_content"]["google"]["thought_signature"] == "sig"


async def test_a_slow_model_is_raced_and_only_one_is_heard(clinic: Clinic) -> None:
    clinic.think(lambda m: Says("Slow answer.", delay=1.1))
    clinic.backup.brain = lambda m, body: Says("Quick answer.", delay=0.02)
    c = await clinic.call()
    await c.say("Hello there")
    await c.answered(r"^Quick answer\.$")
    await asyncio.sleep(0.4)
    assert c.last == "Quick answer."
    assert not any("Slow" in t for t in clinic.speech.spoken)


async def test_a_model_that_has_used_up_its_free_limit_is_skipped(clinic: Clinic) -> None:
    limits = {
        "x-ratelimit-remaining-tokens": "5",
        "x-ratelimit-reset-tokens": "30s",
        "x-ratelimit-remaining-requests": "50",
        "x-ratelimit-reset-requests": "10m",
    }
    clinic.think(lambda m: Says("Last one.", headers=limits))
    c = await clinic.call()
    await c.say("Hello")
    await c.answered(r"^Last one\.$")
    used = len(clinic.ai.requests)
    await c.say("And again")
    await c.answered(r"^Backup here\.$")
    assert len(clinic.ai.requests) == used


async def test_a_question_ends_the_turn_even_if_the_model_answers_it_itself(clinic: Clinic) -> None:
    text = (
        "And your phone number, please?Also, what is the reason?The visit is ready for Laura. "
        "The phone number is . Is that right?"
    )
    clinic.think(lambda m: uses(("end_call", {}), text=text))
    c = await clinic.call()
    clinic.speech.spoken.clear()
    await c.say("Laura Bennett")
    await c.answered("phone number")
    assert c.last == "And your phone number, please?"
    assert not re.search("reason|ready", "".join(clinic.speech.spoken))
    await asyncio.sleep(0.1)
    assert c.state == "listening"


async def test_speech_drops_then_the_browser_voice_takes_over(clinic: Clinic) -> None:
    c = await clinic.call()
    clinic.speech.mute_next = True
    await c.say("Hello")
    await c.answered(r"^Okay\.$")
    assert [t.strip() for t in clinic.speech.spoken].count("Okay.") >= 2, "the sentence is tried again"
    clinic.speech.refuse = True
    clinic.speech.mouths[-1].transport.abort()
    await asyncio.sleep(0.15)
    await c.say("And again")
    await until("the browser voice", lambda: c.got("say_local"))
    clinic.speech.refuse = False


async def test_hearing_drops_and_the_call_continues(clinic: Clinic) -> None:
    c = await clinic.call()
    ears = len(clinic.speech.ears)
    c.ear.transport.abort()
    await until("reconnect", lambda: len(clinic.speech.ears) > ears)
    c.ear = clinic.speech.ears[-1]
    await c.say("Still here")
    await c.answered(r"^Okay\.$")


# ---- Beginnings and endings


async def test_silence_gets_one_check_then_a_goodbye(clinic: Clinic) -> None:
    c = await clinic.call()
    await until("the check", lambda: "Are you still there?" in c.agent())
    await until("the end", lambda: c.got("end"))


async def test_typing_works_with_no_microphone(clinic: Clinic) -> None:
    c = await clinic.call(mic=False)
    await c.send(t="text", text="Where are you")
    await c.answered(r"^Okay\.$")
    row = fetch_one("SELECT channel FROM calls ORDER BY rowid DESC LIMIT 1")
    assert row and row["channel"] == "typed"


async def test_goodbye_ends_the_call_after_the_words_are_heard(clinic: Clinic) -> None:
    clinic.think(lambda m: uses(("end_call", {}), text="Take care, goodbye."))
    c = await clinic.call()
    await c.say("I have everything I need")
    await until("the end", lambda: c.got("end"))
    assert c.last == "Take care, goodbye."


async def test_thanks_over_her_goodbye_does_not_keep_the_call_open(clinic: Clinic) -> None:
    c = await clinic.call()
    c.slow = True
    await c.say("No, that is all.")
    await until("goodbye", lambda: "Goodbye" in c.last and c.state == "speaking")
    assert not clinic.ai.asked(), "no AI needed"
    await c.say("Thank you.")
    await c.say("Bye.")
    assert not c.got("clear")
    await c.send(t="done", gen=c.gen)
    await until("the end", lambda: c.got("end"))


async def test_extra_calls_are_refused_politely(clinic: Clinic) -> None:
    await clinic.call()
    await clinic.call()
    third = await call_page(clinic.port)
    clinic.calls.append(third)
    await until("busy", lambda: third.got("busy"))


async def test_a_finished_call_has_an_outcome_a_summary_a_recording_and_reply_times(clinic: Clinic) -> None:
    clinic.think(lambda m: Says("We have free parking."))
    c = await clinic.call()

    async def talk() -> None:
        for _ in range(6):
            await c.ws.send(b"\1" * 2560)
            await asyncio.sleep(0.08)

    await talk()
    await c.say("Is there parking")
    await c.answered("parking")
    await talk()
    await c.say("Thank you very much")
    await until("the second answer", lambda: len(c.agent()) >= 3 and c.state == "listening")
    call_id = next(e for e in c.events if e["t"] == "ready")["callId"]
    await c.send(t="hangup")
    done = "SELECT * FROM calls WHERE id = ? AND recording = 1 AND summary = 'Asked about parking.'"
    row = await until("the summary", lambda: fetch_one(done, call_id))
    assert row and row["outcome"] == "question"
    assert fetch_one("SELECT 1 FROM call_lines WHERE call_id = ? AND reply_ms IS NOT NULL", call_id)
    async with signed_in(clinic) as web:
        r = await web.get(f"/api/calls/{call_id}/audio", headers={"range": "bytes=0-43"})
    assert r.status_code == 206
    assert r.content[:4] == b"RIFF"


# ---- Handing over to a person


@asynccontextmanager
async def signed_in(clinic: Clinic) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(base_url=clinic.url, trust_env=False) as web:
        await web.post("/api/login", json={"username": "admin", "password": "test-password-only"})
        yield web


class Desk:
    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.audio = 0
        self.send: Callable[..., Any]
        self.talk: Callable[[bytes], Any]


@asynccontextmanager
async def staff_desk(clinic: Clinic) -> AsyncIterator[Desk]:
    """A member of staff with the dashboard open, ready to take calls."""
    async with signed_in(clinic) as web:
        cookie = "; ".join(f"{k}={v}" for k, v in web.cookies.items())
    d = Desk()
    async with connect(f"ws://127.0.0.1:{clinic.port}/ws/desk", additional_headers={"cookie": cookie}) as ws:

        async def read() -> None:
            async for data in ws:
                if isinstance(data, bytes):
                    d.audio += len(data)
                else:
                    d.events.append(json.loads(data))

        reader = asyncio.create_task(read())
        d.send = lambda **m: ws.send(json.dumps(m))
        d.talk = ws.send
        await d.send(t="available", on=True)
        await until("available", hub.staff_available)
        yield d
        await ws.close()
        await reader


async def test_handover_both_hear_each_other_then_the_assistant_returns(clinic: Clinic) -> None:
    clinic.think(lambda m: uses(("transfer_to_staff", {"reason": "billing"})))
    async with staff_desk(clinic) as d:
        c = await clinic.call()
        await c.say("Let me talk to a person")
        alert = await until("the alert", lambda: [e for e in d.events if e.get("kind") == "waiting"])
        await d.send(t="join", callId=alert[0]["callId"])
        await until("joined", lambda: c.state == "staff")
        await c.ws.send(bytes(2560))
        await until("staff to hear the caller", lambda: d.audio > 0)
        before = c.audio
        await d.talk(bytes(2560))
        await until("the caller to hear staff", lambda: c.audio > before)
        asked = len(clinic.ai.requests)
        await c.say("I have a question about my bill")
        await asyncio.sleep(0.05)
        assert len(clinic.ai.requests) == asked, "the assistant stays out of it"
        await d.send(t="leave")
        await c.answered("automated receptionist again", listening=False)


async def test_nobody_picks_up_so_it_offers_to_take_a_message(clinic: Clinic) -> None:
    clinic.think(lambda m: uses(("transfer_to_staff", {"reason": "x"})))
    async with staff_desk(clinic):
        c = await clinic.call()
        await c.say("A person please")
        await c.answered("nobody is free", listening=False)
