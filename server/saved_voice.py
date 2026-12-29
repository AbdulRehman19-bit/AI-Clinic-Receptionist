"""Keeps the sentences she says word for word as sound files on this computer, so they play at once and never stall."""

import asyncio
import hashlib
import json
import logging
from pathlib import Path

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

from .channel import secure, to_json
from .config import config
from .prompt import NO_ANSWER, STILL_THERE, emergency_line, greeting
from .speech import Unpacker, speak_url

log = logging.getLogger("speaking")

_sounds: dict[str, bytes] = {}


def _sentences() -> list[str]:
    return [greeting(True), greeting(False), emergency_line(), STILL_THERE, NO_ANSWER]


def _folder() -> Path:
    return config.data_dir / "voice"


def _name(text: str) -> str:
    """Changes with the words and with the voice, so an old recording is never used by mistake."""
    return hashlib.sha256(f"{config.deepgram.voice}\n{text}".encode()).hexdigest()[:24] + ".pcm"


def saved_sound(text: str) -> bytes | None:
    """24 kHz sound, if this sentence has been saved."""
    return _sounds.get(_name(text))


async def _make(text: str, light: bool) -> bytes:
    unpack = Unpacker()
    sound = b""
    url = speak_url(light)
    async with connect(
        url,
        additional_headers={"Authorization": f"Token {config.deepgram.key}"},
        ssl=secure() if url.startswith("wss:") else None,
        compression=None,
        ping_interval=None,
        max_size=None,
    ) as ws:
        await ws.send(to_json({"type": "Speak", "text": text}))
        await ws.send(to_json({"type": "Flush"}))
        async for data in ws:
            if isinstance(data, bytes):
                sound += unpack(data) if light else data
            elif json.loads(data)["type"] == "Flushed":
                return sound
    raise OSError("the connection closed early")


async def save_sentences() -> bool:
    """Makes whatever is missing. Returns True when everything is there."""
    wanted = {_name(text): text for text in _sentences()}
    folder = _folder()
    folder.mkdir(parents=True, exist_ok=True)
    for old in folder.glob("*.pcm"):
        if old.name not in wanted:
            old.unlink(missing_ok=True)
    for name in set(_sounds) - set(wanted):
        del _sounds[name]
    for name, text in wanted.items():
        file = folder / name
        if name in _sounds:
            continue
        if not file.exists():
            for light in (False, True):
                try:
                    async with asyncio.timeout(40):
                        sound = await _make(text, light)
                except (OSError, WebSocketException, TimeoutError) as e:
                    log.info("a sentence could not be saved yet: %s", e or type(e).__name__)
                    continue
                part = file.with_suffix(".part")
                part.write_bytes(sound)
                part.replace(file)  # Never leaves half a file behind.
                break
            else:
                return False
        _sounds[name] = file.read_bytes()
    return True


async def keep_sentences_saved() -> None:
    """Runs with the server. Also picks up a new clinic name, emergency number or voice."""
    while True:
        try:
            await save_sentences()
        except Exception:
            log.exception("the saved sentences could not be updated")
        await asyncio.sleep(30)
