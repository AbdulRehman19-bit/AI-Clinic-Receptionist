"""The database: one SQLite file, in this process, so a lookup takes well under a millisecond."""

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from .config import config

Row = dict[str, Any]

SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS doctors (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, specialty TEXT NOT NULL, sees TEXT NOT NULL DEFAULT '',
  fee INTEGER NOT NULL, slot_minutes INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS doctor_hours (
  id INTEGER PRIMARY KEY, doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
  weekday INTEGER NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS doctor_leave (
  id INTEGER PRIMARY KEY, doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
  from_date TEXT NOT NULL, to_date TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers (id INTEGER PRIMARY KEY, topic TEXT NOT NULL, answer TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS patients (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, dob TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS patient_phone ON patients(phone);
CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, started_at TEXT NOT NULL, seconds INTEGER, channel TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'in progress', summary TEXT NOT NULL DEFAULT '',
  patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL, recording INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS call_lines (
  id INTEGER PRIMARY KEY, call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  role TEXT NOT NULL, text TEXT NOT NULL, at_ms INTEGER NOT NULL, reply_ms INTEGER);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY, ref TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE,
  patient_id INTEGER NOT NULL REFERENCES patients(id), doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  start TEXT NOT NULL, end TEXT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked', confirmed INTEGER NOT NULL DEFAULT 0, reminded INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL, call_id TEXT REFERENCES calls(id) ON DELETE SET NULL, created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_booking_per_slot ON appointments(doctor_id, start) WHERE status = 'booked';
CREATE TABLE IF NOT EXISTS holds (
  id INTEGER PRIMARY KEY, doctor_id INTEGER NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL,
  owner TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS waitlist (
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, patient_id INTEGER NOT NULL REFERENCES patients(id),
  doctor_id INTEGER NOT NULL REFERENCES doctors(id), from_date TEXT NOT NULL, to_date TEXT NOT NULL,
  part TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'waiting',
  offered_start TEXT, offer_expires INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, call_id TEXT REFERENCES calls(id) ON DELETE SET NULL, kind TEXT NOT NULL,
  name TEXT NOT NULL, phone TEXT NOT NULL, detail TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL, body TEXT NOT NULL, link TEXT, kind TEXT NOT NULL,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lab_reports (
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), test TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL,
  pass_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, staff_name TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL);
"""


class Database:
    """One connection, used only from the event loop."""

    connection: sqlite3.Connection
    # True when the file was made before doctors had fees for follow-ups and an "about" text.
    old_doctors = False


_db = Database()


def open_database(path: Path | str | None = None) -> None:
    if path is None:
        (config.data_dir / "recordings").mkdir(parents=True, exist_ok=True)
        path = config.data_dir / "clinic.db"
    connection = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    connection.row_factory = lambda cursor, row: {c[0]: v for c, v in zip(cursor.description, row, strict=True)}
    connection.executescript(SCHEMA)
    _db.connection = connection
    _db.old_doctors = not any(c["name"] == "about" for c in fetch_all("PRAGMA table_info(doctors)"))
    if _db.old_doctors:
        run("ALTER TABLE doctors ADD COLUMN follow_up_fee INTEGER")
        run("ALTER TABLE doctors ADD COLUMN about TEXT NOT NULL DEFAULT ''")


def has_old_doctors() -> bool:
    return _db.old_doctors


def fetch_all(sql: str, *args: Any) -> list[Row]:
    return _db.connection.execute(sql, args).fetchall()


def fetch_one(sql: str, *args: Any) -> Row | None:
    row: Row | None = _db.connection.execute(sql, args).fetchone()
    return row


def run(sql: str, *args: Any) -> None:
    _db.connection.execute(sql, args)


def insert(sql: str, *args: Any) -> int:
    """Runs an INSERT and returns the new row's id."""
    row_id = _db.connection.execute(sql, args).lastrowid
    assert row_id is not None
    return row_id


@contextmanager
def transaction() -> Iterator[None]:
    run("BEGIN IMMEDIATE")
    try:
        yield
    except BaseException:
        run("ROLLBACK")
        raise
    run("COMMIT")


def settings() -> dict[str, str]:
    return {r["key"]: r["value"] for r in fetch_all("SELECT key, value FROM settings")}
