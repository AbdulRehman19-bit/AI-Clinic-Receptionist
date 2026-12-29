"""How well do calls survive noise, echo, accents and interruptions? python -m scripts.sound_check [part of a name]

Real speech services, scripted AI. Uses about 10 cents of speech credit and no AI requests.
"""

import asyncio
import json
import os
import re
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any

os.environ.update(
    TIMING="1",
    DATA_DIR=tempfile.mkdtemp(prefix="clinic-sound-"),
    GROQ_API_KEY="x",
    GROQ_MODELS="stand-in",
    GROQ_LAST_RESORT="none",
    GEMINI_API_KEY="",
    MAX_LIVE_CALLS="20",
)

import uvicorn

from scripts.phone import SILENCE, Phone, matches, voice
from server import llm
from server.__main__ import server_config
from server.app import create_app
from server.config import config
from server.db import Row, fetch_one
from tests.stand_ins import FakeAi, Messages, Says, running

LONG = (
    "We are open Monday to Friday from nine in the morning until seven in the evening, and on Saturday from nine until "
    "five. Parking is free for patients behind the building, and there is a step free entrance at the front. "
    "The bus stop is right across the road."
)
_weeks = 0


def brain(m: Messages, body: dict[str, Any]) -> Says:
    global _weeks
    if not body.get("tools"):
        return Says("Test call.")
    if m[-1]["role"] == "tool":
        r = json.loads(m[-1]["content"])
        return Says(f"{r['offer']}. Which suits you?" if "free" in r else "Which detail should I change?")
    said = m[-1]["content"].split("\n(System note")[0].lower()
    if matches("open|hours", said):
        return Says(LONG)
    if matches("knee|appointment|see someone", said):
        _weeks += 1  # Each caller books in a different week.
        day = date.today() + timedelta(weeks=_weeks)
        find = {"doctor_id": 4, "reason": "Knee pain", "from_date": day.isoformat()}
        return Says(tools=[("check_availability", find)])
    if matches("first|that one|tomorrow", said):
        found = json.loads([x for x in m if x["role"] == "tool"][-1]["content"])
        return Says(tools=[("prepare_booking", {"doctor_id": 4, "start": found["free"][0]["start"]})])
    return Says(f"You said: {said}. Is there anything else?")


@dataclass
class Step:
    on: str
    say: str = ""
    type: str = ""
    # Typed into the box for the phone number.
    phone: str = ""
    # Speak while she is talking, this far into her reply.
    after_ms: int = 0


@dataclass
class Result:
    heard: list[str] = field(default_factory=list)
    agent: list[str] = field(default_factory=list)
    delays: list[int] = field(default_factory=list)
    clears: int = 0
    pauses: int = 0
    stop_ms: int | None = None
    gap_ms: int = 0
    booked: Row | None = None


@dataclass
class Scene:
    name: str
    steps: list[Step]
    check: Callable[[Result], str]
    who: str = "arcas"
    gain: float = 1
    noise: float = 20
    echo: float = 0
    chatter: str = ""


def _booked(r: Result) -> str:
    b = r.booked
    if not b:
        return "NOT BOOKED"
    right = "Bennett" in b["name"] and (b["phone"], b["dob"]) == ("5550188", "1990-06-05")
    verdict = "ok" if right else "booked, with a detail misheard and read back"
    return f"{verdict}: {b['name']}, {b['phone']}, {b['dob']}"


def _finished(r: Result) -> str:
    cut = r.clears or len(r.heard) > 1
    return f"CUT OFF {r.clears}x, heard {r.heard[1:]}" if cut else "ok: finished her answer"


def _kept_talking(r: Result) -> str:
    return f"CUT OFF {r.clears}x, heard {r.heard[1:]}" if r.clears else "ok: kept talking"


def _stopped(r: Result) -> str:
    if r.stop_ms is None:
        return "DID NOT STOP"
    return f"ok: went quiet after {r.stop_ms} ms, heard {r.heard[-1]!r}"


BOOK = [
    Step("how can i help", "Hi, I'd like to see someone about my knee."),
    Step("suits you", "The first one, please."),
    Step("full name", "Laura Bennett."),
    Step("phone number", phone="555 0188"),
    Step("date of birth", "June the fifth, nineteen ninety."),
    Step("is that right", "Yes, that is right."),
]
# Says her words back to her, as in a real call that went wrong, and gives two details at once.
REPEATS = [
    BOOK[0],
    Step("suits you", "Yes, tomorrow, the first one with Doctor Thomas Keller works for me."),
    Step(
        "full name",
        "The patient's full name is Laura Bennett, and the date of birth is June the fifth, nineteen ninety.",
    ),
    Step("phone number", "It is five five five, zero one eight eight."),
    Step("on your screen", phone="555 0188"),
    Step("is that right", "Yes, that is right."),
]
HOURS = Step("how can i help", type="When are you open?")
NEWS = (
    "And in other news tonight, the city council has voted to extend the tram line to the harbour, with work starting "
    "next spring."
)
SCENES = [
    Scene("clear American voice", BOOK, _booked),
    Scene("British voice, room noise", BOOK, _booked, who="draco", noise=250),
    Scene("Australian voice, loud noise", BOOK, _booked, who="hyperion", noise=700),
    Scene("Filipino voice, quiet talker", BOOK, _booked, who="amalthea", gain=0.15, noise=60),
    Scene("repeats her words", REPEATS, _booked),
    Scene("booking with speaker echo", BOOK, _booked, who="andromeda", echo=0.12, noise=60),
    *(Scene(f"hears herself at {echo:.0%}", [HOURS], _finished, echo=echo, noise=40) for echo in (0.05, 0.15, 0.4)),
    Scene(
        "caller interrupts",
        [HOURS, Step("we are open", "Sorry, one more question. Do you do vaccinations?", after_ms=4000)],
        _stopped,
        echo=0.05,
    ),
    Scene("caller says mm-hmm", [HOURS, Step("we are open", "Mm-hmm.", after_ms=4000)], _kept_talking, who="andromeda"),
    Scene("TV in the background", [Step("how can i help", "When are you open?")], _kept_talking, chatter=NEWS),
]


async def hold(s: Scene, port: int) -> Result:
    clips = {x.say: await voice(s.who, x.say) for x in s.steps if x.say}
    chatter = await voice("orion", s.chatter) if s.chatter else SILENCE
    phone = await Phone.call(port, gain=s.gain, noise=s.noise, echo=s.echo)
    r = Result()
    steps = list(s.steps)
    call_id = answered = ""
    spoke_at = last_voice = time.monotonic()
    interrupting = False

    def on_event(m: dict[str, Any]) -> None:
        nonlocal call_id
        match m["t"]:
            case "ready":
                call_id = m["callId"]
                print(f"          [{call_id[:4]} is {s.name}]")
            case "line":
                lines = r.heard if m["role"] == "caller" else r.agent
                if lines[-1:] != [m["text"]]:
                    lines.append(m["text"])
            case "latency":
                r.delays.append(m["total"])
            case "pause" | "clear":
                r.pauses += m["t"] == "pause"
                r.clears += m["t"] == "clear"
                if interrupting and r.stop_ms is None:
                    r.stop_ms = round((time.monotonic() - spoke_at) * 1000)

    def play_tv() -> None:
        phone.chatter = chatter

    async def each_step() -> bool:
        nonlocal answered, spoke_at, last_voice, interrupting
        if len(phone.track):
            last_voice = time.monotonic()
            return False
        if not steps:
            return phone.listening_for(1.8) and time.monotonic() - last_voice > 4
        step = steps[0]
        if not matches(step.on, phone.said):
            return False
        ready = (
            phone.started and phone.played_ms >= step.after_ms
            if step.after_ms
            else phone.said != answered and phone.listening_for(0.3)
        )
        if ready:
            steps.pop(0)
            answered = phone.said
            if len(chatter):
                asyncio.get_running_loop().call_later(7, play_tv)
            if step.phone:
                await phone.send(t="phone", text=step.phone)
            elif step.type:
                await phone.send(t="text", text=step.type)
            else:
                phone.track = clips[step.say]
                last_voice = spoke_at = time.monotonic()
                interrupting = step.after_ms > 0
        return False

    phone.on_event = on_event
    await phone.run(each_step, 75)
    r.gap_ms = phone.gap_ms
    r.booked = fetch_one(
        "SELECT p.name, p.phone, p.dob FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.call_id = ?",
        call_id,
    )
    await phone.close()
    return r


async def main(only: str) -> None:
    if not config.deepgram.key:
        sys.exit("Add DEEPGRAM_API_KEY to .env first.")
    delays: list[int] = []
    ai = uvicorn.Config(FakeAi(brain).app, port=0, log_level="error", lifespan="off")

    async def check(i: int, s: Scene, port: int) -> None:
        await asyncio.sleep(i * 0.3)
        r = await hold(s, port)
        delays.extend(r.delays)
        verdict = s.check(r)
        print(f"{s.name}: {verdict}  ({r.pauses} pauses, {r.gap_ms} ms of gaps)")
        if not verdict.startswith("ok"):
            print(f"     heard: {r.heard}\n     said:  {r.agent[-3:]}")

    async with running(ai) as ai_port:
        config.groq.url = f"http://127.0.0.1:{ai_port}"
        llm.load_providers()
        async with running(server_config(create_app(), 0)) as port:
            wanted = [s for s in SCENES if re.search(only, s.name, re.IGNORECASE)]
            await asyncio.gather(*(check(i, s, port) for i, s in enumerate(wanted)))
    delays.sort()
    if delays:
        half, most = delays[len(delays) // 2], delays[int(len(delays) * 0.9)]
        print(f"replies: half within {half} ms, 9 in 10 within {most} ms, {len(delays)} measured")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else ""))
