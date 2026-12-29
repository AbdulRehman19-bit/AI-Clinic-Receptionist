"""Tests your keys against the real services and measures the delay: python -m scripts.check"""

import asyncio
import logging
import statistics
import sys
import time
from typing import Any

import httpx
import numpy as np

from server.channel import secure
from server.config import Service, config, safe_console
from server.speech import Stt, Tts

LINE = "Hello, I would like to book an appointment for Friday morning."
TOOL = {
    "type": "function",
    "function": {
        "name": "check_availability",
        "description": "Find free times",
        "parameters": {"type": "object", "properties": {"day": {"type": "string"}}, "required": ["day"]},
    },
}
failed = False


def ok(text: str) -> None:
    print(f"  OK    {text}")


def fail(text: str) -> None:
    global failed
    failed = True
    print(f"  FAIL  {text}")


async def try_model(name: str, service: Service, model: str, effort: str) -> float | None:
    """How long the model takes to start answering, or None if it can't be used."""
    body = {
        "model": model,
        "stream": True,
        "max_tokens": 500,
        "reasoning_effort": effort,
        "messages": [
            {"role": "system", "content": "You are a clinic receptionist. Use the tool to look up free times."},
            {"role": "user", "content": "What is free on Friday?"},
        ],
        "tools": [TOOL],
    }
    times = []
    async with httpx.AsyncClient(
        timeout=15, verify=secure(), headers={"Authorization": f"Bearer {service.key}"}
    ) as web:
        for _ in range(3):
            start = time.perf_counter()
            first = 0.0
            answer = b""
            try:
                async with web.stream("POST", f"{service.url}/chat/completions", json=body) as r:
                    async for data in r.aiter_bytes():
                        first = first or time.perf_counter() - start
                        answer += data
            except httpx.HTTPError as e:
                print(f"  ----  {name} {model}: {e or type(e).__name__}")
                return None
            if r.is_error:
                print(
                    f"  ----  {name} {model}: {r.status_code} {' '.join(answer.decode(errors='replace').split())[:180]}"
                )
                return None
            if b"check_availability" not in answer:
                print(f"  ----  {name} {model}: answered, but did not use the tool")
                return None
            times.append(first * 1000)
    ok(f"{name} {model}: starts answering in {statistics.median(times):.0f} ms")
    return statistics.median(times)


async def check_models() -> None:
    print("\nAI model")
    tries = [
        try_model("Groq", config.groq, m, "low" if "gpt-oss" in m else "none")
        for m in config.groq.models
        if config.groq.key
    ]
    gemini = list(dict.fromkeys([config.gemini.model, "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]))
    if config.gemini.key:
        tries += [try_model("Gemini", config.gemini, m, "minimal") for m in gemini]
    if not tries:
        fail("No key yet. Add GROQ_API_KEY or GEMINI_API_KEY to .env")
        return
    times = await asyncio.gather(*tries)
    if not any(times):
        fail("No AI model worked.")
    if config.gemini.key:
        found = [(ms, m) for ms, m in zip(times[-len(gemini) :], gemini, strict=True) if ms]
        if found and min(found)[1] != config.gemini.model:
            best = min(found)[1]
            print(f"  Tip: {best} was fastest. Set GEMINI_MODEL={best} in .env to use it.")


class Listener:
    """Notes what the speech service reports, and ignores the rest."""

    def __init__(self) -> None:
        self.heard = ""
        self.silence_ms = 0

    def on_voice_turn(self, text: str, silence_ms: int) -> None:
        # A pause after "Hello" can end a turn, so keep adding to it.
        self.heard = f"{self.heard} {text}".strip()
        self.silence_ms = silence_ms

    def on_speech_start(self, text: str) -> None: ...
    def on_speech(self, text: str) -> None: ...
    def on_probably_finished(self, text: str) -> None: ...
    def on_resumed(self) -> None: ...
    def on_hearing_failed(self) -> None: ...


class Speaker:
    def __init__(self) -> None:
        self.sound = b""
        self.first_at = 0.0
        self.done = asyncio.Event()

    def on_audio(self, generation: int, pcm: bytes) -> None:
        self.first_at = self.first_at or time.perf_counter()
        self.sound += pcm

    def on_all_audio(self, generation: int) -> None:
        self.done.set()

    def on_cannot_speak(self, generation: int, text: str) -> None:
        self.done.set()


async def check_speech() -> None:
    print("\nSpeech")
    if not config.deepgram.key:
        fail("No key yet. Add DEEPGRAM_API_KEY to .env")
        return
    speaker = Speaker()
    tts = Tts(speaker)
    await asyncio.sleep(1.5)  # Connect first, as in a call, so this measures speaking and not connecting.
    start = time.perf_counter()
    tts.speak(1, LINE)
    tts.flush(1, True)
    try:
        await asyncio.wait_for(speaker.done.wait(), 10)
    except TimeoutError:
        pass
    tts.close()
    if not speaker.sound:
        fail("Speaking did not work. Check DEEPGRAM_API_KEY.")
        return
    ok(f"Speaking: first sound in {(speaker.first_at - start) * 1000:.0f} ms")

    said = np.frombuffer(speaker.sound, "<i2")
    mic: Any = np.concatenate([said[np.arange(len(said) * 2 // 3) * 3 // 2], np.zeros(48_000, "<i2")])
    listener = Listener()
    stt = Stt(listener, [])
    begun = time.perf_counter()
    for step in range(len(mic) // 1280):
        stt.send(mic[step * 1280 : (step + 1) * 1280].tobytes())
        await asyncio.sleep(max(0, (step + 1) * 0.08 - (time.perf_counter() - begun)))
        if "appointment" in listener.heard.lower():
            break
    stt.close()
    if "appointment" in listener.heard.lower():
        ok(f'Hearing: understood "{listener.heard}", knew you had finished after {listener.silence_ms} ms')
    else:
        fail(f'Hearing did not work. Heard: "{listener.heard}"')


async def main() -> None:
    await check_models()
    await check_speech()
    if failed:
        sys.exit("\nFix the items marked FAIL, then run this again.\n")
    print("\nEverything works. Start with: python -m server\n")


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING, format="  [%(name)s] %(message)s")
    safe_console()
    asyncio.run(main())
