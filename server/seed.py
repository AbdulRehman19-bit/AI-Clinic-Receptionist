"""Sample data for a new database: an invented clinic, its doctors, patients and two weeks of visits."""

from typing import Any

from .booking import new_ref, new_token
from .clinic_time import add_days, add_minutes, now_local, today, weekday
from .db import fetch_all, fetch_one, has_old_doctors, insert, run, transaction

SETTINGS = {
    "clinic_name": "Northgate Family Clinic",
    "receptionist_name": "Nora",
    "address": "42 Northgate Road, next to the public library",
    "phone": "555 0100",
    "emergency_number": "911",
    "currency": "$",
    "record_calls": "yes",
    "keep_days": "30",
}

DOCTORS: list[dict[str, Any]] = [
    {
        "name": "Dr. Sara Ahmed",
        "specialty": "General medicine",
        "sees": "fever, colds, check-ups, vaccinations, blood pressure, anything unsure",
        "fee": 40,
        "follow_up_fee": 25,
        "about": "Family doctor for 12 years. Speaks English and Urdu.",
        "slot_minutes": 20,
        "days": [1, 2, 3, 4, 5, 6],
        "hours": [("09:00", "13:00"), ("14:00", "17:00")],
    },
    {
        "name": "Dr. Daniel Reyes",
        "specialty": "Children",
        "sees": "patients under 16, child vaccinations",
        "fee": 45,
        "follow_up_fee": 30,
        "about": "Children's doctor for 9 years. Speaks English and Spanish.",
        "slot_minutes": 20,
        "days": [1, 2, 3, 4, 5],
        "hours": [("10:00", "13:00"), ("14:00", "18:00")],
    },
    {
        "name": "Dr. Priya Nair",
        "specialty": "Skin",
        "sees": "rashes, acne, moles, hair and nails",
        "fee": 60,
        "follow_up_fee": 40,
        "about": "Skin specialist for 11 years. Speaks English and Hindi.",
        "slot_minutes": 30,
        "days": [2, 4, 6],
        "hours": [("11:00", "16:00")],
    },
    {
        "name": "Dr. Thomas Keller",
        "specialty": "Bones and joints",
        "sees": "back pain, joint pain, sports injuries, fracture follow-up",
        "fee": 70,
        "follow_up_fee": 45,
        "about": "Orthopedic specialist for 18 years. Speaks English and German.",
        "slot_minutes": 30,
        "days": [1, 3, 5],
        "hours": [("13:00", "19:00")],
    },
]

FEES = (
    "Fees",
    "A doctor's fee covers the consultation only. Tests, vaccines and procedures cost extra, and the front desk gives the price first. The follow-up fee applies to a visit with the same doctor within 14 days.",
)
ANSWERS = [
    FEES,
    (
        "Opening hours",
        "The front desk is open Monday to Friday 9 AM to 7 PM and Saturday 9 AM to 5 PM. Closed on Sunday.",
    ),
    (
        "Parking",
        "Free parking for patients behind the building, entrance from Mill Lane. Step-free entrance at the front.",
    ),
    (
        "Payment",
        "Cash, cards and contactless. Payment is taken at the front desk after the visit.",
    ),
    (
        "Insurance",
        "We accept Harbor Health, Unity Care and MediPlan. Bring your insurance card. For other insurers you pay first and claim it back.",
    ),
    (
        "What to bring",
        "Photo ID, insurance card if you have one, and a list of current medicines. Arrive 10 minutes early for a first visit.",
    ),
    (
        "Fasting blood test",
        "No food for 8 to 12 hours before the test. Water is fine. Ask the doctor about regular medicines. Blood tests are done Monday to Saturday 9 to 11 AM.",
    ),
    (
        "Late or missed visits",
        "If you are more than 15 minutes late we may need to rebook. Cancelling is free up to 2 hours before.",
    ),
]

PATIENTS = [
    ("Emily Carter", "5550142", "1988-03-14"),
    ("James Okafor", "5550167", "1975-11-02"),
    ("Hannah Lee", "5550183", "1993-07-21"),
    ("Omar Farooq", "5550118", "1969-01-30"),
    ("Lucas Martin", "5550126", "2017-05-09"),
    ("Grace Miller", "5550155", "1954-09-17"),
    ("Noah Bennett", "5550171", "2000-12-05"),
    ("Aisha Khan", "5550139", "1981-06-26"),
]

REASONS = [
    "Check-up",
    "Follow-up visit",
    "Fever and cough",
    "Knee pain",
    "Skin rash",
    "Vaccination",
    "Blood pressure check",
    "Back pain",
]


def _fill_details() -> None:
    """Gives the sample doctors in an older database the details added since. Doctors the staff added are left alone."""
    for d in DOCTORS:
        run("UPDATE doctors SET follow_up_fee = ?, about = ? WHERE name = ?", d["follow_up_fee"], d["about"], d["name"])
    if not fetch_one("SELECT 1 FROM answers WHERE topic = ?", FEES[0]):
        run("INSERT INTO answers (topic, answer) VALUES (?, ?)", *FEES)


def seed() -> None:
    if fetch_one("SELECT 1 FROM settings LIMIT 1"):
        if has_old_doctors():
            _fill_details()
        return
    with transaction():
        for item in SETTINGS.items():
            run("INSERT INTO settings VALUES (?, ?)", *item)
        for d in DOCTORS:
            doctor_id = insert(
                """INSERT INTO doctors (name, specialty, sees, fee, follow_up_fee, about, slot_minutes)
                VALUES (?, ?, ?, ?, ?, ?, ?)""",
                d["name"], d["specialty"], d["sees"], d["fee"], d["follow_up_fee"], d["about"], d["slot_minutes"],
            )  # fmt: skip
            for day in d["days"]:
                for start, end in d["hours"]:
                    run(
                        "INSERT INTO doctor_hours (doctor_id, weekday, start, end) VALUES (?, ?, ?, ?)",
                        doctor_id, day, start, end,
                    )  # fmt: skip
        for answer in ANSWERS:
            run("INSERT INTO answers (topic, answer) VALUES (?, ?)", *answer)
        patients = [
            insert("INSERT INTO patients (name, phone, dob, created_at) VALUES (?, ?, ?, ?)", *p, now_local())
            for p in PATIENTS
        ]
        for patient, test, status in [
            (patients[0], "Fasting blood test", "ready"),
            (patients[1], "Cholesterol panel", "pending"),
        ]:
            run(
                "INSERT INTO lab_reports (patient_id, test, status, created_at) VALUES (?, ?, ?, ?)",
                patient, test, status, now_local(),
            )  # fmt: skip
        _sample_visits(patients)


def _sample_visits(patients: list[int]) -> None:
    """Visits from a week ago to a week ahead, always inside each doctor's hours."""
    child = patients[4]
    adults = [p for p in patients if p != child]
    n = 0
    for offset in range(-7, 8):
        day = add_days(today(), offset)
        for d in fetch_all("SELECT * FROM doctors"):
            hours = fetch_one(
                "SELECT * FROM doctor_hours WHERE doctor_id = ? AND weekday = ? ORDER BY start", d["id"], weekday(day)
            )
            if not hours:
                continue
            for i in range(2):
                n += 1
                start = add_minutes(f"{day}T{hours['start']}", d["slot_minutes"] * (i * 3 + n % 3))
                for_child = d["specialty"] == "Children"
                status = "booked" if start >= now_local() else "no_show" if n % 9 == 0 else "completed"
                run(
                    """INSERT INTO appointments
                    (ref, token, patient_id, doctor_id, start, end, reason, status, reminded, source, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'sample', ?)""",
                    new_ref(), new_token(), child if for_child else adults[n % 7], d["id"], start,
                    add_minutes(start, d["slot_minutes"]),
                    "Vaccination" if for_child else REASONS[n % len(REASONS)], status, add_minutes(start, -2880),
                )  # fmt: skip
