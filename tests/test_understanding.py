"""What counts as an emergency, a clear answer, a goodbye or an echo."""

import numpy as np
import pytest

from server.echo import Loudness, is_clear_word, split_echo
from server.heard import (
    digits_in,
    doctor_for,
    is_goodbye,
    is_half_answer,
    read_birth_date,
    read_details,
    read_name,
    read_phone,
    read_reason,
    said_birth_date,
    said_name,
    said_phone,
    said_yes,
)
from server.safety import is_emergency, is_filler, is_listening_noise
from server.speech import Unpacker, text_left
from server.text import Chunker, for_reading, tidy_heard

EMERGENCIES = """
I have chest pain
My husband can't breathe
she is having trouble breathing
my chest hurts really bad
I think he is having a heart attack
He's bleeding heavily
the cut won't stop bleeding
my son passed out
she is unconscious
my mother's face is drooping
my baby is having a seizure
I want to kill myself
I am feeling suicidal
my daughter swallowed bleach
I took too many pills
his throat is closing
he's choking
the baby is turning blue
I have no appointment but I have chest pain
I can’t breathe
shortness of breath since this morning
I am coughing up blood
I'm not breathing well
"""
ORDINARY = """
I would like to book an appointment
I have no chest pain
I don't have any chest pain
my father had a heart attack last year
I need a follow-up after my heart attack
I have a sore throat
my knee hurts
I want to book a blood test
she used to have trouble breathing
do you treat back pain
my nose was bleeding a little yesterday
I have a history of seizures
can you move my appointment to the left
without any difficulty breathing
"""


@pytest.mark.parametrize("text", EMERGENCIES.strip().splitlines())
def test_emergency(text: str) -> None:
    assert is_emergency(text)


@pytest.mark.parametrize("text", ORDINARY.strip().splitlines())
def test_not_an_emergency(text: str) -> None:
    assert not is_emergency(text)


def test_listening_noises_do_not_interrupt_and_answers_do() -> None:
    for t in ["mm-hmm", "Uh-huh.", "um", "Right.", ""]:
        assert is_listening_noise(t), t
    for t in ["yes", "No", "okay", "555", "wait", "um yes", "stop"]:
        assert not is_listening_noise(t), t
    assert not is_filler("uh-huh")
    assert is_filler("Um, uh")
    assert not is_filler("5")


def cut(text: str) -> list[str]:
    out: list[str] = []
    c = Chunker(out.append)
    for letter in text:
        c.push(letter)
    c.end()
    return out


def test_speech_is_cut_at_natural_places() -> None:
    said = "Dr. Ahmed is free at 2:30 PM. The fee is $40.50. Is that okay?"
    assert cut(said) == ["Dr. Ahmed is free at 2:30 PM. ", "The fee is $40.50. ", "Is that okay? "]
    first = cut("I can offer you Tuesday at nine in the morning, or Wednesday at ten.")[0]
    assert first == "I can offer you Tuesday at nine in the morning, "
    assert cut("Sure, one moment.") == ["Sure, one moment. "]


def test_formatting_never_reaches_the_voice() -> None:
    assert "".join(cut("**Hello** 😀 [here](http://x.y)\n- one")) == "Hello here one "


def test_spaced_digits_are_joined_on_screen_and_other_numbers_left_alone() -> None:
    said = "Call 9 1 1 now. Phone 5 5 5, 0 1 4 2, born March 14, 1988 at 2:30 PM"
    assert for_reading(said) == "Call 911 now. Phone 555 0142, born March 14, 1988 at 2:30 PM"
    assert for_reading("January 5 2 people") == "January 5 2 people"


def test_the_first_one_is_written_as_people_say_it() -> None:
    assert tidy_heard("The 1st 1 works for me.") == "The first one works for me."
    assert tidy_heard("My 1st name is Laura") == "My first name is Laura"
    assert tidy_heard("I was born on the 1st 1 9 9 0") == "I was born on the 1st 1 9 9 0"


def test_only_numbers_and_dates_the_caller_said_are_accepted() -> None:
    assert digits_in("June the fifth, nineteen ninety") == "51990"
    assert digits_in("double five five, oh one four two") == "5550142"
    assert digits_in("the 3rd of May two thousand and seven") == "32007"
    assert digits_in("twenty third, nineteen eighty eight") == "231988"
    assert said_phone(["It is 555", "0142."], "5550142")
    assert not said_phone(["Laura Bennett"], "5550142")
    assert said_birth_date(["June the 5th 19 90."], "1990-06-05")
    assert said_birth_date(["14/03/88"], "1988-03-14")
    assert not said_birth_date(["My number is 5550188"], "1990-12-12")


@pytest.mark.parametrize(
    ("text", "name"),
    [
        ("Laura Bennett.", "Laura Bennett"),
        ("Laura Bennett,", "Laura Bennett"),
        ("My name is Mary Ann O'Neil", "Mary Ann O'Neil"),
        ("Yes, it's James Okafor.", "James Okafor"),
        ("Laura", None),
        ("What for?", None),
        ("Can You wait", None),
        ("It is for my son Lucas Martin", None),
        ("Hello There", None),
    ],
)
def test_reads_a_name(text: str, name: str | None) -> None:
    assert read_name(text) == name


@pytest.mark.parametrize(
    ("text", "phone"),
    [
        ("5550188.", "5550188"),
        ("Sure, my number is five five five, oh one double eight", "5550188"),
        ("555 01", None),
        ("5550188 but call after 5", None),
        ("Why do you need it?", None),
    ],
)
def test_reads_a_phone_number(text: str, phone: str | None) -> None:
    assert read_phone(text) == phone


@pytest.mark.parametrize(
    ("text", "date"),
    [
        ("June the 5th 19 90", "1990-06-05"),
        ("March fourteenth, nineteen eighty eight", "1988-03-14"),
        ("I was born on the 2nd of May, 2007", "2007-05-02"),
        ("June the 5th 19", None),
        ("1990", None),
        ("05/06/1990", "1990-05-06"),
        ("09/13/2004", "2004-09-13"),
        ("13/09/2004", "2004-09-13"),
        ("The date of birth is 01-12-2004.", "2004-01-12"),
        ("33/14/2004", None),
        ("June or July 5 1990", None),
    ],
)
def test_reads_a_birth_date(text: str, date: str | None) -> None:
    assert read_birth_date(text) == date


@pytest.mark.parametrize(
    ("text", "found", "only"),
    [
        (
            "The full name of the patient is John Labric, and the date of birth is 12th of January 2004.",
            {"name": "John Labric", "dob": "2004-01-12"},
            True,
        ),
        (
            "My name is John Smith, born March 14th 1988, phone 5550142",
            {"name": "John Smith", "dob": "1988-03-14", "phone": "5550142"},
            True,
        ),
        ("The patient name is Abdul Rahman.", {"name": "Abdul Rahman"}, True),
        ("No, the date of birth is 13th of January 2004.", {"dob": "2004-01-13"}, True),
        ("My name is Laura Bennett and I have a rash", {"name": "Laura Bennett"}, False),
        ("I have already provided the date of birth.", {}, False),
        ("Yes. Tomorrow at 2 PM works for me.", {}, False),
        ("Abdul Rahman", {}, False),
        ("No.", {}, False),
    ],
)
def test_reads_several_details_from_one_answer(text: str, found: dict[str, str], only: bool) -> None:
    assert read_details(text) == (found, only)


def test_reads_a_reason_and_a_yes() -> None:
    assert read_reason("My knee has been hurting for 2 weeks.") == "My knee has been hurting for 2 weeks"
    for t in ["Actually can we do Friday", "What do you mean?", "Knee"]:
        assert read_reason(t) is None, t
    for t in ["Yes.", "Yes, that is right. Thank you.", "That's correct", "Yep, go ahead", "Yes please"]:
        assert said_yes(t), t
    for t in ["No", "Yes but at 3", "No, that's right", "That's not right", "okay", "Yes, my name is Nora"]:
        assert not said_yes(t), t
    for t in ["Is that right?", "It isn't right"]:
        assert not said_yes(t), t
    assert said_name(["No, my first name is Laura"], "Laura Bennett")
    assert said_name(["L. A. U. R. A."], "Laura Bennett")
    assert not said_name(["The first one"], "John Doe")


def test_an_answer_that_stops_partway_is_recognised() -> None:
    name, born, phone = "What is the patient's full name?", "And the date of birth?", "What's the best phone number?"
    for text, question in [("Laura.", name), ("March 14th.", born), ("June the 5th 19", born), ("555", phone)]:
        assert is_half_answer(text, question), text
    for text, question in [
        ("Laura Bennett", name),
        ("No.", name),
        ("Why?", name),
        ("Laura.", phone),
        ("June 5th 1990", born),
        ("5550188", phone),
        ("I forgot", phone),
    ]:
        assert not is_half_answer(text, question), text


def test_goodbyes_are_recognised_only_when_nothing_else_is_said() -> None:
    for t in ["Bye.", "No, that is all. Thank you, bye.", "That's it, thanks", "Okay, goodbye then"]:
        assert is_goodbye(t), t
    for t in [
        "No",
        "Thank you",
        "Bye the way, one more thing",
        "Before I say goodbye, where do I park?",
        "Is that all?",
    ]:
        assert not is_goodbye(t), t


@pytest.mark.parametrize(
    ("text", "doctor"),
    [
        ("Hi I want a doctor for my bones", 4),
        ("I'd like to see someone about my knee", 4),
        ("My son has a rash", 2),
        ("I have a rash", 3),
        ("I feel unwell", None),
        ("My knee hurts but any doctor is fine", None),
        ("Can I come back tomorrow", None),
    ],
)
def test_a_named_problem_finds_its_doctor(text: str, doctor: int | None) -> None:
    specialties = ["General medicine", "Children", "Skin", "Bones and joints"]
    assert doctor_for(text, [{"id": i, "specialty": s} for i, s in enumerate(specialties, 1)]) == doctor


# ---- Her own voice, picked up by the microphone

HOURS = "We are open Monday to Friday from nine in the morning until seven in the evening. Parking is free."


@pytest.mark.parametrize(
    "heard",
    [
        "We are open Monday",
        "We are open Mon",
        "Friday from 9 in the morning until 7",
        "open Monday to friday for nine in the morning",
        "parking is free",
    ],
)
def test_her_own_voice_is_recognised_even_half_heard(heard: str) -> None:
    r = split_echo(heard, HOURS)
    assert r.matched >= 3
    assert r.rest.strip() == ""


def test_what_the_caller_adds_after_an_echo_is_kept_word_for_word() -> None:
    heard = "We are open Monday to Friday sorry, do you do X-rays?"
    assert split_echo(heard, HOURS).rest == "sorry, do you do X-rays?"
    r = split_echo("Is that right? Yes, that is right.", "Phone 5 5 5, 0 1 8 8. Is that right?")
    assert r.rest == "Yes, that is right."


def test_an_echo_is_followed_past_a_misheard_word() -> None:
    said = (
        "Thank you. Please type the phone number in the box on your screen, then press Send. "
        "And the patient's date of birth?"
    )
    heard = "Thank you. Please type the phone number in the box on your screen and press send, and the"
    assert split_echo(heard, said).rest == ""
    assert split_echo(f"{heard} patient's date of birth? June the 5th", said).rest == "June the 5th"


def test_ordinary_replies_are_not_mistaken_for_an_echo() -> None:
    for heard in ["Can I bring my son on Saturday?", "What about the weekend", "No, I need to cancel it"]:
        assert split_echo(heard, HOURS).rest == heard


def test_clear_short_words_count_and_stray_ones_do_not() -> None:
    for t in ["Stop.", "yes", "No!", "5 5 5"]:
        assert is_clear_word(t), t
    for t in ["the", "clinic", "you"]:
        assert not is_clear_word(t), t


def test_quiet_speech_is_background_only_once_the_caller_has_been_heard() -> None:
    def hear(level: int, times: int) -> None:
        for _ in range(times):
            loudness.add(np.tile(np.array([level, -level], "<i2"), 640).tobytes())

    loudness = Loudness()
    hear(400, 12)
    assert not loudness.is_background()
    hear(6000, 40)
    loudness.learn()
    hear(400, 15)
    assert loudness.is_background()
    hear(5000, 15)
    assert not loudness.is_background()


# ---- Her voice on a weak connection


def test_light_sound_is_the_same_whatever_size_the_pieces_arrive_in() -> None:
    light = bytes(np.random.default_rng(1).integers(0, 256, 4801, dtype=np.uint8))
    whole = Unpacker()(light)
    assert len(whole) == 4800 * 3  # 24 kHz in two bytes, from 16 kHz in one.
    unpack = Unpacker()
    pieces = b"".join(unpack(light[i : i + 7]) for i in range(0, len(light), 7))
    assert np.abs(np.frombuffer(whole, "<i2").astype(int) - np.frombuffer(pieces, "<i2")).max() <= 1
    assert Unpacker()(b"\xff" * 3) == bytes(6), "silence stays silent"


@pytest.mark.parametrize(
    ("sound_ms", "left"),
    [
        (0, "Dr. Thomas Keller is free tomorrow, at 1 PM. Does that suit you?"),
        (900, "Dr. Thomas Keller is free tomorrow, at 1 PM. Does that suit you?"),
        (2600, "at 1 PM. Does that suit you?"),
        (3500, "Does that suit you?"),
        (9000, ""),
    ],
)
def test_the_rest_starts_at_the_phrase_where_the_sound_stopped(sound_ms: int, left: str) -> None:
    assert text_left("Dr. Thomas Keller is free tomorrow, at 1 PM. Does that suit you?", sound_ms) == left
