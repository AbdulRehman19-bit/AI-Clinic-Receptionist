"""Settings from .env. The file is created on the first start."""

import io
import os
import secrets
import sys
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT / ".env"

if os.environ.get("CLINIC_ENV") != "test":
    if not ENV_FILE.exists():
        example = (ROOT / ".env.example").read_text(encoding="utf-8")
        ENV_FILE.write_text(
            example.replace("STAFF_PASSWORD=", f"STAFF_PASSWORD={secrets.token_urlsafe(9)}"),
            encoding="utf-8",
        )
    load_dotenv(ENV_FILE)


def safe_console() -> None:
    """Some Windows consoles can't show every character. Printing one must never stop a call."""
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(errors="replace")


def env(name: str, fallback: str = "") -> str:
    return os.environ.get(name, "").strip() or fallback


@dataclass
class Service:
    key: str
    url: str


@dataclass
class Deepgram(Service):
    voice: str


@dataclass
class Gemini(Service):
    model: str


@dataclass
class Groq(Service):
    # Each model has its own free limits, so using two allows twice as many calls.
    models: list[str]
    # Makes more mistakes, so it is used only when every other model is unavailable.
    last_resort: str


@dataclass
class Config:
    port: int = field(default_factory=lambda: int(env("PORT", "3000")))
    data_dir: Path = field(default_factory=lambda: Path(env("DATA_DIR", str(ROOT / "data"))))
    # Empty means the timezone of this computer.
    timezone: str = field(default_factory=lambda: env("CLINIC_TIMEZONE"))
    staff_username: str = field(default_factory=lambda: env("STAFF_USERNAME", "admin"))
    staff_password: str = field(default_factory=lambda: env("STAFF_PASSWORD"))
    deepgram: Deepgram = field(
        default_factory=lambda: Deepgram(
            key=env("DEEPGRAM_API_KEY"),
            url=env("DEEPGRAM_URL", "wss://api.deepgram.com"),
            voice=env("VOICE", "aura-2-thalia-en"),
        )
    )
    gemini: Gemini = field(
        default_factory=lambda: Gemini(
            key=env("GEMINI_API_KEY"),
            url=env("GEMINI_URL", "https://generativelanguage.googleapis.com/v1beta/openai"),
            model=env("GEMINI_MODEL", "gemini-3.5-flash-lite"),
        )
    )
    groq: Groq = field(
        default_factory=lambda: Groq(
            key=env("GROQ_API_KEY"),
            url=env("GROQ_URL", "https://api.groq.com/openai/v1"),
            models=[
                m.strip() for m in env("GROQ_MODELS", "openai/gpt-oss-120b,qwen/qwen3.8-27b").split(",") if m.strip()
            ],
            last_resort=env("GROQ_LAST_RESORT", "openai/gpt-oss-20b"),
        )
    )
    # Start drafting a reply when the caller has probably finished. Uses more AI requests, saves delay.
    eager_replies: bool = field(default_factory=lambda: env("EAGER_REPLIES", "true") == "true")
    max_live_calls: int = field(default_factory=lambda: int(env("MAX_LIVE_CALLS", "3")))
    max_call_minutes: float = field(default_factory=lambda: float(env("MAX_CALL_MINUTES", "10")))
    silence_ms: int = field(default_factory=lambda: int(env("SILENCE_MS", "12000")))
    ring_ms: int = field(default_factory=lambda: int(env("RING_MS", "30000")))
    # Keep the greeting and a few other fixed sentences as sound files in the data folder.
    save_voice: bool = field(default_factory=lambda: env("SAVE_VOICE", "true") == "true")
    # Prints what the AI and the caller did, with times.
    timing: bool = field(default_factory=lambda: bool(env("TIMING")))


config = Config()
