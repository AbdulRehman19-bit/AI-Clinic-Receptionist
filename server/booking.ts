import { randomBytes, randomInt } from 'node:crypto'
import { all, get, insert, run, transaction } from './db.ts'
import type { Row } from './db.ts'
import { addDays, addMinutes, clock, isDate, isLocalTime, nowLocal, sayWhen, toHhmm, today, toMinutes, weekday } from './time.ts'

export class BookingError extends Error {}

const LEAD_MINUTES = 30
export const DAYS_AHEAD = 60
const HOLD_MS = 3 * 60_000
const OFFER_MS = 2 * 60 * 60_000

export type Part = 'any' | 'morning' | 'afternoon' | 'evening'

const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'
export function newRef(): string {
  for (;;) {
    const ref = `${LETTERS[randomInt(23)]}${LETTERS[randomInt(23)]}${randomInt(100, 1000)}`
    if (!get('SELECT 1 FROM appointments WHERE ref = ?', ref)) return ref
  }
}
export const newToken = () => randomBytes(16).toString('base64url')

export function cleanPhone(input: string): string {
  const digits = input.replace(/\D/g, '')
  if (digits.length < 7 || digits.length > 15) throw new BookingError('That phone number is incomplete. Ask for the full number.')
  return digits
}
export function checkBirthDate(dob: string): string {
  if (!isDate(dob) || dob > today() || dob < '1900-01-01') throw new BookingError('That date of birth is not valid. Ask for it again.')
  return dob
}

export const listDoctors = () => all('SELECT id, specialty FROM doctors WHERE active = 1') as { id: number; specialty: string }[]

export function getDoctor(id: number): Row {
  const d = get('SELECT * FROM doctors WHERE id = ? AND active = 1', id)
  if (!d) throw new BookingError('No such doctor.')
  return d
}

function inPart(hhmm: string, part: Part): boolean {
  if (part === 'morning') return hhmm < '12:00'
  if (part === 'afternoon') return hhmm >= '12:00' && hhmm < '17:00'
  if (part === 'evening') return hhmm >= '17:00'
  return true
}

/** Free start times for one doctor on one day. `ignore` skips an appointment being moved; `owner` sees its own hold as free. */
export function freeTimes(doctorId: number, date: string, opts: { owner?: string; ignore?: number } = {}): string[] {
  const d = getDoctor(doctorId)
  if (date < today() || date > addDays(today(), DAYS_AHEAD)) return []
  if (get('SELECT 1 FROM doctor_leave WHERE doctor_id = ? AND ? BETWEEN from_date AND to_date', doctorId, date)) return []
  const busy = [
    ...all(`SELECT start, end FROM appointments WHERE doctor_id = ? AND status = 'booked' AND substr(start, 1, 10) = ? AND id != ?`, doctorId, date, opts.ignore ?? 0),
    ...all('SELECT start, end FROM holds WHERE doctor_id = ? AND substr(start, 1, 10) = ? AND expires > ? AND owner != ?', doctorId, date, clock.now().getTime(), opts.owner ?? ''),
  ].map(b => [toMinutes(b.start.slice(11)), toMinutes(b.end.slice(11))])
  const earliest = addMinutes(nowLocal(), LEAD_MINUTES)
  const free = new Set<string>()
  for (const h of all('SELECT start, end FROM doctor_hours WHERE doctor_id = ? AND weekday = ? ORDER BY start', doctorId, weekday(date))) {
    for (let m = toMinutes(h.start); m + d.slot_minutes <= toMinutes(h.end); m += d.slot_minutes) {
      if (`${date}T${toHhmm(m)}` < earliest) continue
      if (!busy.some(([s, e]) => m < e && m + d.slot_minutes > s)) free.add(toHhmm(m))
    }
  }
  return [...free].sort()
}

export interface Slot { doctorId: number; doctor: string; start: string }

/** The best few openings: nearest to the asked time if there is one, otherwise spread across the first open days. */
export function findSlots(q: { doctorId?: number; from?: string; part?: Part; weekday?: number; time?: string; limit?: number }): Slot[] {
  const limit = q.limit ?? 4
  const from = q.from && isDate(q.from) && q.from > today() ? q.from : today()
  const doctors = q.doctorId ? [getDoctor(q.doctorId)] : all('SELECT * FROM doctors WHERE active = 1')
  const found: Slot[] = []
  for (let i = 0; i <= DAYS_AHEAD && found.length < limit; i++) {
    const date = addDays(from, i)
    if (q.weekday !== undefined && weekday(date) !== q.weekday) continue
    let day = doctors.flatMap(d => freeTimes(d.id, date).filter(t => inPart(t, q.part ?? 'any')).map(t => ({ doctorId: d.id, doctor: d.name, start: `${date}T${t}` })))
    if (q.time) {
      const want = toMinutes(q.time)
      day.sort((a, b) => Math.abs(toMinutes(a.start.slice(11)) - want) - Math.abs(toMinutes(b.start.slice(11)) - want) || a.start.localeCompare(b.start))
      day = day.slice(0, 3)
    } else if (day.length > 2) {
      day.sort((a, b) => a.start.localeCompare(b.start))
      day = [day[0], day[Math.floor(day.length / 2)]]
    }
    found.push(...day)
  }
  return found.slice(0, limit).sort((a, b) => a.start.localeCompare(b.start))
}

function assertFree(doctorId: number, start: string, opts: { owner?: string; ignore?: number }) {
  if (!isLocalTime(start)) throw new BookingError('The time must look like 2026-01-31T14:30.')
  if (!freeTimes(doctorId, start.slice(0, 10), opts).includes(start.slice(11))) {
    throw new BookingError('That time is not free. Check availability and offer another.')
  }
}

export function hold(owner: string, doctorId: number, start: string, ignore?: number) {
  transaction(() => {
    run('DELETE FROM holds WHERE owner = ? OR expires <= ?', owner, clock.now().getTime())
    assertFree(doctorId, start, { owner, ignore })
    run('INSERT INTO holds (doctor_id, start, end, owner, expires) VALUES (?, ?, ?, ?, ?)',
      doctorId, start, addMinutes(start, getDoctor(doctorId).slot_minutes), owner, clock.now().getTime() + HOLD_MS)
  })
}
export const releaseHolds = (owner: string) => run('DELETE FROM holds WHERE owner = ?', owner)

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = row
  }
  return prev[b.length]
}

/** Same phone, same birth date and a similar first name is the same person; a twin on one phone is not. */
export function findOrAddPatient(name: string, phoneInput: string, dobInput: string): number {
  const clean = name.trim().replace(/\s+/g, ' ')
  if (clean.length < 2) throw new BookingError("Ask for the patient's full name.")
  const phone = cleanPhone(phoneInput)
  const dob = checkBirthDate(dobInput)
  const first = clean.toLowerCase().split(' ')[0]
  const match = all('SELECT * FROM patients WHERE phone = ? AND dob = ?', phone, dob).find(p => distance(p.name.toLowerCase().split(' ')[0], first) <= 2)
  return match ? match.id : insert('INSERT INTO patients (name, phone, dob, created_at) VALUES (?, ?, ?, ?)', clean, phone, dob, nowLocal())
}

export function getAppointment(id: number): Row {
  const a = get(`SELECT a.*, p.name patient, p.phone, d.name doctor, d.fee FROM appointments a
    JOIN patients p ON p.id = a.patient_id JOIN doctors d ON d.id = a.doctor_id WHERE a.id = ?`, id)
  if (!a) throw new BookingError('No such appointment.')
  return a
}

export function sendMessage(phone: string, kind: string, body: string, link?: string) {
  return insert('INSERT INTO messages (phone, body, link, kind, created_at) VALUES (?, ?, ?, ?, ?)', phone, body, link ?? null, kind, nowLocal())
}

function assertNoClash(patientId: number, start: string, end: string, ignore = 0) {
  const clash = get(`SELECT d.name FROM appointments a JOIN doctors d ON d.id = a.doctor_id
    WHERE a.patient_id = ? AND a.status = 'booked' AND a.start < ? AND a.end > ? AND a.id != ?`, patientId, end, start, ignore)
  if (clash) throw new BookingError(`This patient already has a visit with ${clash.name} at that time.`)
}

export function book(b: { patientId: number; doctorId: number; start: string; reason: string; source: string; callId?: string; owner?: string }): Row {
  const id = transaction(() => {
    assertFree(b.doctorId, b.start, { owner: b.owner })
    const end = addMinutes(b.start, getDoctor(b.doctorId).slot_minutes)
    assertNoClash(b.patientId, b.start, end)
    const id = insert(`INSERT INTO appointments (ref, token, patient_id, doctor_id, start, end, reason, reminded, source, call_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, newRef(), newToken(), b.patientId, b.doctorId, b.start, end, b.reason,
      b.start < addMinutes(nowLocal(), 1440) ? 1 : 0, b.source, b.callId ?? null, nowLocal())
    if (b.owner) releaseHolds(b.owner)
    return id
  })
  const a = getAppointment(id)
  sendMessage(a.phone, 'confirmation', `Booked: ${a.doctor}, ${sayWhen(a.start)}. Reference ${a.ref}. To cancel, use the link.`, `/a/${a.token}`)
  return a
}

export function reschedule(id: number, start: string, owner?: string): Row {
  const old = getAppointment(id)
  if (old.status !== 'booked') throw new BookingError('That appointment is no longer active.')
  transaction(() => {
    assertFree(old.doctor_id, start, { owner, ignore: id })
    const end = addMinutes(start, getDoctor(old.doctor_id).slot_minutes)
    assertNoClash(old.patient_id, start, end, id)
    run('UPDATE appointments SET start = ?, end = ?, confirmed = 0, reminded = ? WHERE id = ?', start, end, start < addMinutes(nowLocal(), 1440) ? 1 : 0, id)
    if (owner) releaseHolds(owner)
  })
  const a = getAppointment(id)
  sendMessage(a.phone, 'change', `Moved: ${a.doctor}, now ${sayWhen(a.start)}. Reference ${a.ref}.`, `/a/${a.token}`)
  offerFreedSlot(old.doctor_id, old.start)
  return a
}

export function cancel(id: number): Row {
  const a = getAppointment(id)
  if (a.status !== 'booked') throw new BookingError('That appointment is no longer active.')
  run(`UPDATE appointments SET status = 'cancelled' WHERE id = ?`, id)
  sendMessage(a.phone, 'cancellation', `Cancelled: ${a.doctor}, ${sayWhen(a.start)}. Reference ${a.ref}.`)
  offerFreedSlot(a.doctor_id, a.start)
  return { ...a, status: 'cancelled' }
}

export function joinWaitlist(w: { patientId: number; doctorId: number; from: string; to: string; part: Part; reason: string }) {
  getDoctor(w.doctorId)
  if (!isDate(w.from) || !isDate(w.to) || w.to < w.from || w.to < today()) throw new BookingError('The waiting list dates are not valid.')
  return insert(`INSERT INTO waitlist (token, patient_id, doctor_id, from_date, to_date, part, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    newToken(), w.patientId, w.doctorId, w.from, w.to, w.part, w.reason, nowLocal())
}

/** Give an opening to the first person waiting for it, and hold it for them. */
export function offerFreedSlot(doctorId: number, start: string) {
  const date = start.slice(0, 10)
  if (!freeTimes(doctorId, date).includes(start.slice(11))) return
  const next = all(`SELECT w.*, p.phone, d.name doctor, d.slot_minutes FROM waitlist w JOIN patients p ON p.id = w.patient_id JOIN doctors d ON d.id = w.doctor_id
    WHERE w.status = 'waiting' AND w.doctor_id = ? AND ? BETWEEN w.from_date AND w.to_date ORDER BY w.id`, doctorId, date).find(w => inPart(start.slice(11), w.part))
  if (!next) return
  const expires = clock.now().getTime() + OFFER_MS
  transaction(() => {
    run(`UPDATE waitlist SET status = 'offered', offered_start = ?, offer_expires = ? WHERE id = ?`, start, expires, next.id)
    run('INSERT INTO holds (doctor_id, start, end, owner, expires) VALUES (?, ?, ?, ?, ?)', doctorId, start, addMinutes(start, next.slot_minutes), `wait-${next.id}`, expires)
  })
  sendMessage(next.phone, 'waiting list', `A visit opened up: ${next.doctor}, ${sayWhen(start)}. It is held for you for 2 hours.`, `/a/${next.token}`)
}

export function acceptOffer(w: Row): Row {
  if (w.status !== 'offered' || w.offer_expires < clock.now().getTime()) throw new BookingError('This offer has ended.')
  const a = book({ patientId: w.patient_id, doctorId: w.doctor_id, start: w.offered_start, reason: w.reason, source: 'waiting list', owner: `wait-${w.id}` })
  run(`UPDATE waitlist SET status = 'done' WHERE id = ?`, w.id)
  return a
}

export function declineOffer(w: Row) {
  if (w.status !== 'offered') throw new BookingError('This offer has ended.')
  run(`UPDATE waitlist SET status = 'declined' WHERE id = ?`, w.id)
  releaseHolds(`wait-${w.id}`)
  offerFreedSlot(w.doctor_id, w.offered_start)
}

/** Runs every minute: reminders for tomorrow, and offers nobody accepted go to the next person. */
export function runSchedule() {
  const now = nowLocal()
  for (const { id } of all(`SELECT id FROM appointments WHERE status = 'booked' AND reminded = 0 AND start > ? AND start <= ?`, now, addMinutes(now, 1440))) {
    const a = getAppointment(id)
    run('UPDATE appointments SET reminded = 1 WHERE id = ?', id)
    sendMessage(a.phone, 'reminder', `Reminder: ${a.doctor}, ${sayWhen(a.start)}. Please confirm or cancel with the link.`, `/a/${a.token}`)
  }
  for (const w of all(`SELECT * FROM waitlist WHERE status = 'offered' AND offer_expires <= ?`, clock.now().getTime())) {
    run(`UPDATE waitlist SET status = 'expired' WHERE id = ?`, w.id)
    releaseHolds(`wait-${w.id}`)
    offerFreedSlot(w.doctor_id, w.offered_start)
  }
  run('DELETE FROM holds WHERE expires <= ?', clock.now().getTime())
}
