"""Runs the whole app with stand-in speech and AI, to look at the pages without keys: python -m scripts.demo

Sign in to the dashboard with admin and test-password-only. Nothing is saved.
"""

import asyncio
import json
import re
from typing import Any

import tests.environment  # noqa: F401  Must come before anything from `server`.
from server import clinic_time
from server.config import config
from tests.stand_ins import Messages, Says, open_clinic

PORT = 3100
EMILY = {
    "doctor_id": 4,
    "patient_name": "Emily Carter",
    "phone": "5550142",
    "date_of_birth": "1988-03-14",
    "reason": "Knee pain",
}


def brain(m: Messages, body: dict[str, Any]) -> Says:
    if not body.get("tools"):
        return Says("The caller booked a visit for knee pain and asked about parking.")
    if m[-1]["role"] == "tool":
        r = json.loads(m[-1]["content"])
        if "free" in r:
            return Says(f"{r['offer']}. Which suits you?", delay=0.25)
        return Says(r.get("next") or r.get("error") or "Done.")
    said = [x for x in m if x["role"] == "user"][-1]["content"].split("\n(System note")[0].lower()
    if re.search("person|human", said):
        return Says(tools=[("transfer_to_staff", {"reason": "asked for a person"})])
    if re.search("knee|appointment|visit", said):
        return Says(tools=[("check_availability", {"doctor_id": 4})], delay=0.25)
    if re.search("first|book", said):
        found = json.loads([x for x in m if x["role"] == "tool"][-1]["content"])
        return Says(tools=[("prepare_booking", {**EMILY, "start": found["free"][0]["start"]})])
    if "yes" in said:
        return Says(tools=[("confirm_change", {})])
    if "bye" in said:
        return Says("Thank you for calling. Goodbye.", [("end_call", {})])
    return Says(
        "Parking is free behind the building, with the entrance on Mill Lane. Can I help with anything else?", delay=0.3
    )


async def main() -> None:
    config.ring_ms, config.silence_ms = 20_000, 12_000
    clinic_time.ZONE = None  # This computer's own time.
    async with open_clinic(port=PORT) as clinic:
        clinic.ai.brain = clinic.backup.brain = brain
        print(f"http://localhost:{PORT}", flush=True)
        await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
