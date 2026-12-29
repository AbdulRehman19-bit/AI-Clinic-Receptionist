import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { config } from './config.ts'

mkdirSync(path.join(config.dataDir, 'recordings'), { recursive: true })
export const db = new DatabaseSync(process.env.NODE_ENV === 'test' ? ':memory:' : path.join(config.dataDir, 'clinic.db'))

db.exec(`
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
  id INTEGER PRIMARY KEY, phone TEXT NOT NULL, body TEXT NOT NULL, link TEXT, kind TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lab_reports (
  id INTEGER PRIMARY KEY, patient_id INTEGER NOT NULL REFERENCES patients(id), test TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, pass_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL REFERENCES staff(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY, staff_name TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL);
`)

/** True when this database was made before doctors had these details. */
export const oldDoctors = !(db.prepare('PRAGMA table_info(doctors)').all() as { name: string }[]).some(c => c.name === 'about')
if (oldDoctors) db.exec("ALTER TABLE doctors ADD COLUMN follow_up_fee INTEGER; ALTER TABLE doctors ADD COLUMN about TEXT NOT NULL DEFAULT ''")

export type Row = Record<string, any>
export const all = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).all(...args) as Row[]
export const get = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).get(...args) as Row | undefined
export const run = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).run(...args)
export const insert = (sql: string, ...args: SQLInputValue[]) => Number(run(sql, ...args).lastInsertRowid)

export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export function settings(): Record<string, string> {
  return Object.fromEntries(all('SELECT key, value FROM settings').map(r => [r.key, r.value]))
}
