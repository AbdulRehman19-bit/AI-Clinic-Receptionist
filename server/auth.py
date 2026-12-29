"""Staff sign-in."""

import asyncio
import hashlib
import hmac
import logging
import re
import secrets
import time
from collections.abc import Mapping
from dataclasses import dataclass

from .clinic_time import now_local
from .config import config
from .db import Row, fetch_one, run

log = logging.getLogger("staff")

SESSION_SECONDS = 12 * 60 * 60


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _scrypt(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    return f"{salt.hex()}:{_scrypt(password, salt).hex()}"


def _matches(password: str, stored: str) -> bool:
    salt, key = stored.split(":")
    return hmac.compare_digest(_scrypt(password, bytes.fromhex(salt)), bytes.fromhex(key))


def sync_admin() -> None:
    """Keeps the manager account in step with .env."""
    if not config.staff_password:
        log.warning("STAFF_PASSWORD is empty in .env, so nobody can sign in at /staff.")
        return
    s = fetch_one("SELECT * FROM staff WHERE username = ?", config.staff_username)
    if not s:
        run(
            "INSERT INTO staff (username, name, role, pass_hash) VALUES (?, 'Front desk manager', 'manager', ?)",
            config.staff_username, hash_password(config.staff_password),
        )  # fmt: skip
    elif not _matches(config.staff_password, s["pass_hash"]):
        run("UPDATE staff SET pass_hash = ? WHERE id = ?", hash_password(config.staff_password), s["id"])


class SignInError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


@dataclass
class Tries:
    count: int
    until: float


NOBODY = hash_password(secrets.token_hex(8))
_tries: dict[str, Tries] = {}


async def sign_in(ip: str, username: str, password: str) -> str:
    """Returns the token for the cookie."""
    now = time.time()
    t = _tries.get(ip)
    if t and t.until <= now:
        t = None
    if t and t.count >= 5:
        raise SignInError(429, "Too many attempts. Wait a few minutes and try again.")
    # Counted before the password is checked, so guesses sent at the same moment all count.
    _tries[ip] = Tries((t.count if t else 0) + 1, now + 5 * 60)
    s = fetch_one("SELECT * FROM staff WHERE username = ?", username)
    # Check a password either way, so timing doesn't reveal which usernames exist. The check is slow on purpose, so it
    # runs in its own thread and calls in progress don't wait for it.
    if not await asyncio.to_thread(_matches, password, s["pass_hash"] if s else NOBODY) or not s:
        raise SignInError(401, "Wrong username or password.")
    _tries.pop(ip, None)
    token = secrets.token_urlsafe(32)
    now_ms = int(now * 1000)
    run("DELETE FROM staff_sessions WHERE expires < ?", now_ms)
    run("INSERT INTO staff_sessions VALUES (?, ?, ?)", _hash(token), s["id"], now_ms + SESSION_SECONDS * 1000)
    audit(s["name"], "Signed in")
    return token


def _token_of(headers: Mapping[str, str]) -> str | None:
    m = re.search(r"(?:^|;\s*)desk=([^;]+)", headers.get("cookie", ""))
    return m[1] if m else None


def who_is(headers: Mapping[str, str]) -> Row | None:
    token = _token_of(headers)
    if not token:
        return None
    return fetch_one(
        """SELECT s.id, s.username, s.name, s.role FROM staff_sessions x JOIN staff s ON s.id = x.staff_id
        WHERE x.token_hash = ? AND x.expires > ?""",
        _hash(token), int(time.time() * 1000),
    )  # fmt: skip


def sign_out(headers: Mapping[str, str]) -> None:
    token = _token_of(headers)
    if token:
        run("DELETE FROM staff_sessions WHERE token_hash = ?", _hash(token))


def cookie(headers: Mapping[str, str], token: str) -> str:
    age = SESSION_SECONDS if token else 0
    secure = "; Secure" if headers.get("x-forwarded-proto") == "https" else ""
    return f"desk={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={age}{secure}"


def audit(name: str, action: str) -> None:
    run("INSERT INTO audit (staff_name, action, at) VALUES (?, ?, ?)", name, action, now_local())
