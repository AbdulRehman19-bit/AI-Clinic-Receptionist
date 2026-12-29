import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { all, get, insert, run, settings, transaction } from './db.ts'
import type { Row } from './db.ts'
import * as booking from './booking.ts'
import { audit, cookie, hashPassword, signIn, signOut, whoIs } from './auth.ts'
import { config } from './config.ts'
import { llmReady } from './llm.ts'
import { addDays, clock, isDate, nowLocal, sayWhen, today } from './time.ts'
import * as hub from './hub.ts'

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
interface Ctx { req: IncomingMessage; res: ServerResponse; url: URL; id: string; body: any; me: Row }
type Handler = (c: Ctx) => unknown

const date = z.string().refine(isDate, 'must be a date')
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time')
const text = z.string().trim().min(1, 'cannot be empty').max(500)
const need = (row: Row | undefined): Row => { if (!row) throw new HttpError(404, 'Not found.'); return row }
const recording = (id: string) => path.join(config.dataDir, 'recordings', `${id}.wav`)

export async function deleteCall(id: string) {
  await unlink(recording(id)).catch(() => {})
  run('DELETE FROM calls WHERE id = ?', id)
}
/** Recordings and transcripts are removed after the number of days set in Settings. */
export async function deleteOldCalls() {
  const before = addDays(today(), -Math.max(1, Number(settings().keep_days) || 30))
  for (const c of all('SELECT id FROM calls WHERE substr(started_at, 1, 10) < ?', before)) await deleteCall(c.id)
}

function fullDoctor(d: Row) {
  return {
    ...d, active: !!d.active,
    hours: all('SELECT weekday, start, end FROM doctor_hours WHERE doctor_id = ? ORDER BY weekday, start', d.id),
    leave: all('SELECT from_date, to_date FROM doctor_leave WHERE doctor_id = ? AND to_date >= ? ORDER BY from_date', d.id, today()),
  }
}
const DoctorBody = z.object({
  name: text, specialty: text, sees: z.string().trim().max(500), fee: z.number().int().min(0).max(100000), follow_up_fee: z.number().int().min(0).max(100000).nullable().default(null), about: z.string().trim().max(300).default(''), slot_minutes: z.number().int().min(5).max(240), active: z.boolean(),
  hours: z.array(z.object({ weekday: z.number().int().min(0).max(6), start: time, end: time })).max(30),
  leave: z.array(z.object({ from_date: date, to_date: date })).max(50),
})
function saveDoctor(id: number | null, body: unknown): number {
  const d = DoctorBody.parse(body)
  for (const h of d.hours) if (h.end <= h.start) throw new HttpError(400, 'Each working period must end after it starts.')
  for (const h of d.hours) if (d.hours.some(o => o !== h && o.weekday === h.weekday && o.start < h.end && o.end > h.start)) throw new HttpError(400, 'Working periods on the same day must not overlap.')
  for (const l of d.leave) if (l.to_date < l.from_date) throw new HttpError(400, 'Leave must end on or after its first day.')
  return transaction(() => {
    const doctorId = id ?? insert('INSERT INTO doctors (name, specialty, fee, slot_minutes) VALUES (?, ?, 0, 15)', d.name, d.specialty)
    run('UPDATE doctors SET name = ?, specialty = ?, sees = ?, fee = ?, follow_up_fee = ?, about = ?, slot_minutes = ?, active = ? WHERE id = ?', d.name, d.specialty, d.sees, d.fee, d.follow_up_fee, d.about, d.slot_minutes, d.active ? 1 : 0, doctorId)
    run('DELETE FROM doctor_hours WHERE doctor_id = ?', doctorId)
    run('DELETE FROM doctor_leave WHERE doctor_id = ?', doctorId)
    for (const h of d.hours) run('INSERT INTO doctor_hours (doctor_id, weekday, start, end) VALUES (?, ?, ?, ?)', doctorId, h.weekday, h.start, h.end)
    for (const l of d.leave) run('INSERT INTO doctor_leave (doctor_id, from_date, to_date) VALUES (?, ?, ?)', doctorId, l.from_date, l.to_date)
    return doctorId
  })
}

const publicRoutes: Record<string, Handler> = {
  'GET /api/status': () => {
    const s = settings()
    return {
      speech: !!config.deepgram.key, ai: llmReady(), clinic: s.clinic_name, receptionist: s.receptionist_name, emergency: s.emergency_number, recorded: s.record_calls === 'yes', keepDays: Number(s.keep_days),
      currency: s.currency,
      doctors: all('SELECT name, specialty, about, fee, follow_up_fee FROM doctors WHERE active = 1'),
      sample: get(`SELECT name, phone, dob FROM patients WHERE phone = '5550142' AND name = 'Emily Carter'`) ?? null,
    }
  },
  'POST /api/login': c => {
    const b = z.object({ username: z.string().max(100), password: z.string().max(200) }).parse(c.body)
    const r = signIn(c.req.socket.remoteAddress ?? '', b.username, b.password)
    if ('error' in r) throw new HttpError(r.status, r.error)
    c.res.setHeader('Set-Cookie', cookie(c.req, r.token))
    return { ok: true }
  },
  // Messages belong to a call only while it is live; the call page shows them as the caller's phone would.
  'GET /api/calls/:id/messages': c => {
    const live = hub.calls.get(c.id)
    const call = need(get('SELECT patient_id FROM calls WHERE id = ?', c.id))
    if (!live || !call.patient_id) return []
    return all(`SELECT m.id, m.body, m.link, m.kind FROM messages m JOIN patients p ON p.phone = m.phone WHERE p.id = ? AND m.created_at >= ? ORDER BY m.id`,
      call.patient_id, nowLocal(new Date(live.startedAt)))
  },
  'GET /api/links/:id': c => {
    const a = get('SELECT id FROM appointments WHERE token = ?', c.id)
    if (a) {
      const x = booking.getAppointment(a.id)
      return { kind: 'appointment', clinic: settings().clinic_name, doctor: x.doctor, when: sayWhen(x.start), status: x.status === 'booked' && x.start < nowLocal() ? 'past' : x.status, confirmed: !!x.confirmed, ref: x.ref }
    }
    const w = need(get('SELECT w.*, d.name doctor FROM waitlist w JOIN doctors d ON d.id = w.doctor_id WHERE w.token = ?', c.id))
    const open = w.status === 'offered' && w.offer_expires > clock.now().getTime()
    return { kind: 'offer', clinic: settings().clinic_name, doctor: w.doctor, when: w.offered_start ? sayWhen(w.offered_start) : '', status: open ? 'offered' : w.status === 'done' ? 'done' : 'ended' }
  },
  'POST /api/links/:id': c => {
    const { action } = z.object({ action: z.enum(['confirm', 'cancel', 'accept', 'decline']) }).parse(c.body)
    const a = get('SELECT * FROM appointments WHERE token = ?', c.id)
    if (a) {
      if (a.status !== 'booked' || a.start < nowLocal()) throw new HttpError(409, 'This appointment is no longer active.')
      if (action === 'confirm') run('UPDATE appointments SET confirmed = 1 WHERE id = ?', a.id)
      else if (action === 'cancel') booking.cancel(a.id)
      else throw new HttpError(400, 'That is not possible here.')
    } else {
      const w = need(get('SELECT * FROM waitlist WHERE token = ?', c.id))
      if (action === 'accept') booking.acceptOffer(w)
      else if (action === 'decline') booking.declineOffer(w)
      else throw new HttpError(400, 'That is not possible here.')
    }
    hub.changed()
    return { ok: true }
  },
}

const APPOINTMENTS = `SELECT a.id, a.ref, a.start, a.end, a.reason, a.status, a.confirmed, a.source, a.call_id, a.doctor_id, p.id patient_id, p.name patient, p.phone, p.dob, d.name doctor
  FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN doctors d ON d.id = a.doctor_id`

const staffRoutes: Record<string, Handler> = {
  'GET /api/me': c => c.me,
  'POST /api/logout': c => { signOut(c.req); c.res.setHeader('Set-Cookie', cookie(c.req, '')); return { ok: true } },

  'GET /api/appointments': c => {
    const from = date.parse(c.url.searchParams.get('from') ?? today())
    const to = date.parse(c.url.searchParams.get('to') ?? from)
    return all(`${APPOINTMENTS} WHERE substr(a.start, 1, 10) BETWEEN ? AND ? ORDER BY a.start, d.name`, from, to)
  },
  'POST /api/appointments': c => {
    const b = z.object({ doctor_id: z.number().int(), start: z.string(), name: text, phone: z.string(), dob: date, reason: text }).parse(c.body)
    const patientId = booking.findOrAddPatient(b.name, b.phone, b.dob)
    const a = booking.book({ patientId, doctorId: b.doctor_id, start: b.start, reason: b.reason, source: 'front desk' })
    audit(c.me.name, `Booked ${a.ref} for ${a.patient}`)
    return a
  },
  'PATCH /api/appointments/:id': c => {
    const b = z.object({ status: z.enum(['completed', 'no_show', 'cancelled']).optional(), start: z.string().optional() }).parse(c.body)
    const a = booking.getAppointment(Number(c.id))
    if (b.start) booking.reschedule(a.id, b.start)
    else if (b.status === 'cancelled') booking.cancel(a.id)
    else if (b.status) {
      if (a.start > nowLocal()) throw new HttpError(409, 'This visit has not started yet.')
      if (a.status === 'cancelled') throw new HttpError(409, 'This visit was cancelled.')
      run('UPDATE appointments SET status = ? WHERE id = ?', b.status, a.id)
    }
    audit(c.me.name, `${b.start ? 'Moved' : `Marked as ${b.status?.replace('_', ' ')}`}: ${a.ref}, ${a.patient}`)
    return { ok: true }
  },
  'GET /api/doctors/:id/free': c => booking.freeTimes(Number(c.id), date.parse(c.url.searchParams.get('date'))),

  'GET /api/calls': () => all(`SELECT c.*, p.name patient, (SELECT ROUND(AVG(reply_ms)) FROM call_lines WHERE call_id = c.id) reply_ms
    FROM calls c LEFT JOIN patients p ON p.id = c.patient_id WHERE c.seconds IS NOT NULL ORDER BY c.started_at DESC, c.rowid DESC LIMIT 200`),
  'GET /api/calls/:id': c => {
    const call = need(get('SELECT c.*, p.name patient, p.phone FROM calls c LEFT JOIN patients p ON p.id = c.patient_id WHERE c.id = ?', c.id))
    audit(c.me.name, `Opened the call of ${call.patient ?? 'an unknown caller'}, ${call.started_at.replace('T', ' ')}`)
    return { ...call, lines: all('SELECT id, role, text, at_ms, reply_ms FROM call_lines WHERE call_id = ? ORDER BY id', c.id) }
  },
  'GET /api/calls/:id/audio': c => {
    need(get('SELECT id FROM calls WHERE id = ? AND recording = 1', c.id))
    const file = recording(c.id)
    if (!existsSync(file)) throw new HttpError(404, 'The recording has been deleted.')
    const size = statSync(file).size
    const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.headers.range ?? '')
    let start = 0
    let end = size - 1
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
      if (range[1] && range[2]) end = Math.min(end, Number(range[2]))
      if (start > end) { c.res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return undefined }
    } else audit(c.me.name, `Played the recording of call ${c.id}`)
    c.res.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) })
    createReadStream(file, { start, end }).pipe(c.res)
    return undefined
  },
  'DELETE /api/calls/:id': async c => {
    if (hub.calls.has(c.id)) throw new HttpError(409, 'This call is still going on.')
    await deleteCall(c.id)
    audit(c.me.name, `Deleted call ${c.id}`)
    return { ok: true }
  },

  'GET /api/tasks': () => all(`SELECT * FROM tasks ORDER BY status = 'done', urgent DESC, id DESC LIMIT 200`),
  'PATCH /api/tasks/:id': c => {
    const { status } = z.object({ status: z.enum(['open', 'done']) }).parse(c.body)
    const t = need(get('SELECT * FROM tasks WHERE id = ?', Number(c.id)))
    if (t.status === status) return { ok: true }
    run('UPDATE tasks SET status = ? WHERE id = ?', status, t.id)
    if (t.kind === 'refill' && status === 'done') booking.sendMessage(t.phone, 'refill', `Your ${t.detail.replace(/^Refill request: /, '').replace(/\..*$/, '')} refill is approved and ready to collect.`)
    audit(c.me.name, `${status === 'done' ? 'Finished' : 'Reopened'}: ${t.kind} for ${t.name}`)
    return { ok: true }
  },
  'GET /api/messages': () => all('SELECT * FROM messages ORDER BY id DESC LIMIT 200'),
  'GET /api/waitlist': () => all(`SELECT w.id, w.from_date, w.to_date, w.part, w.reason, w.status, w.offered_start, p.name patient, p.phone, d.name doctor
    FROM waitlist w JOIN patients p ON p.id = w.patient_id JOIN doctors d ON d.id = w.doctor_id ORDER BY w.status NOT IN ('waiting', 'offered'), w.id LIMIT 200`),

  'GET /api/labs': () => all('SELECT l.*, p.name patient, p.phone FROM lab_reports l JOIN patients p ON p.id = l.patient_id ORDER BY l.id DESC'),
  'POST /api/labs': c => {
    const b = z.object({ patient_id: z.number().int(), test: text }).parse(c.body)
    need(get('SELECT id FROM patients WHERE id = ?', b.patient_id))
    insert('INSERT INTO lab_reports (patient_id, test, created_at) VALUES (?, ?, ?)', b.patient_id, b.test, nowLocal())
    return { ok: true }
  },
  'PATCH /api/labs/:id': c => {
    const l = need(get('SELECT l.*, p.name patient, p.phone FROM lab_reports l JOIN patients p ON p.id = l.patient_id WHERE l.id = ?', Number(c.id)))
    if (l.status === 'ready') return { ok: true }
    run(`UPDATE lab_reports SET status = 'ready' WHERE id = ?`, l.id)
    booking.sendMessage(l.phone, 'lab report', 'Your lab report is ready. Please call us or book a visit to go through it with your doctor.')
    audit(c.me.name, `Marked a lab report ready for ${l.patient}`)
    return { ok: true }
  },
  'GET /api/patients': () => all('SELECT id, name, phone, dob FROM patients ORDER BY name'),

  'GET /api/doctors': () => all('SELECT * FROM doctors ORDER BY active DESC, id').map(fullDoctor),
  'POST /api/doctors': c => { const id = saveDoctor(null, c.body); audit(c.me.name, `Added ${c.body.name}`); return { id } },
  'PUT /api/doctors/:id': c => {
    need(get('SELECT id FROM doctors WHERE id = ?', Number(c.id)))
    saveDoctor(Number(c.id), c.body)
    audit(c.me.name, `Changed ${c.body.name}`)
    return { ok: true }
  },
  'GET /api/settings': () => ({ settings: settings(), answers: all('SELECT * FROM answers ORDER BY id') }),
  'PUT /api/settings': c => {
    const b = z.object({
      settings: z.object({
        clinic_name: text, receptionist_name: text, address: text, phone: text, emergency_number: z.string().regex(/^\d{2,6}$/, 'must be 2 to 6 digits'),
        currency: z.string().trim().max(5), record_calls: z.enum(['yes', 'no']), keep_days: z.string().regex(/^[1-9]\d{0,3}$/, 'must be a number of days'),
      }),
      answers: z.array(z.object({ topic: text, answer: z.string().trim().min(1, 'cannot be empty').max(1000) })).max(60),
    }).parse(c.body)
    transaction(() => {
      for (const [k, v] of Object.entries(b.settings)) run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v)
      run('DELETE FROM answers')
      for (const a of b.answers) run('INSERT INTO answers (topic, answer) VALUES (?, ?)', a.topic, a.answer)
    })
    audit(c.me.name, 'Changed clinic settings')
    void deleteOldCalls()
    return { ok: true }
  },

  'GET /api/reports': c => {
    const days = Math.min(90, Math.max(1, Number(c.url.searchParams.get('days')) || 7))
    const from = addDays(today(), 1 - days)
    const one = (sql: string) => get(sql, from) ?? {}
    return {
      from, days,
      calls: one(`SELECT COUNT(*) n, ROUND(AVG(seconds)) seconds FROM calls WHERE seconds IS NOT NULL AND substr(started_at, 1, 10) >= ?`),
      outcomes: all(`SELECT outcome, COUNT(*) n FROM calls WHERE seconds IS NOT NULL AND substr(started_at, 1, 10) >= ? GROUP BY outcome ORDER BY n DESC`, from),
      replies: all(`SELECT l.reply_ms ms FROM call_lines l JOIN calls c ON c.id = l.call_id WHERE l.reply_ms IS NOT NULL AND substr(c.started_at, 1, 10) >= ? ORDER BY ms`, from).map(r => r.ms),
      visits: all(`SELECT status, COUNT(*) n FROM appointments WHERE substr(start, 1, 10) BETWEEN ? AND ? GROUP BY status`, from, today()),
      sampleVisits: one(`SELECT COUNT(*) n FROM appointments WHERE source = 'sample' AND substr(start, 1, 10) >= ?`).n,
    }
  },

  'GET /api/staff': c => { managerOnly(c); return all('SELECT id, username, name, role FROM staff ORDER BY id') },
  'POST /api/staff': c => {
    managerOnly(c)
    const b = z.object({ username: z.string().trim().regex(/^[a-z0-9._-]{3,30}$/i, 'must be 3 to 30 letters or numbers'), name: text, password: z.string().min(10, 'must have at least 10 characters').max(200) }).parse(c.body)
    if (get('SELECT 1 FROM staff WHERE username = ?', b.username)) throw new HttpError(409, 'That username is taken.')
    insert(`INSERT INTO staff (username, name, role, pass_hash) VALUES (?, ?, 'staff', ?)`, b.username, b.name, hashPassword(b.password))
    audit(c.me.name, `Added staff member ${b.name}`)
    return { ok: true }
  },
  'DELETE /api/staff/:id': c => {
    managerOnly(c)
    const s = need(get('SELECT * FROM staff WHERE id = ?', Number(c.id)))
    if (s.role === 'manager') throw new HttpError(409, 'The manager account cannot be removed.')
    run('DELETE FROM staff WHERE id = ?', s.id)
    audit(c.me.name, `Removed staff member ${s.name}`)
    return { ok: true }
  },
  'GET /api/audit': c => { managerOnly(c); return all('SELECT * FROM audit ORDER BY id DESC LIMIT 300') },
}
const managerOnly = (c: Ctx) => { if (c.me.role !== 'manager') throw new HttpError(403, 'Only the manager can do this.') }

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method === 'GET' || req.method === 'DELETE') return {}
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Send JSON.')
  let size = 0
  const parts: Buffer[] = []
  for await (const p of req) {
    size += p.length
    if (size > 200_000) throw new HttpError(413, 'That is too much data.')
    parts.push(p)
  }
  try { return JSON.parse(Buffer.concat(parts).toString() || '{}') } catch { throw new HttpError(400, 'That was not valid JSON.') }
}

/** Requests must come from our own pages, not another site open in the same browser. */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  try { return new URL(origin).host === req.headers.host } catch { return false }
}

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
  try {
    if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Not allowed.')
    const p = url.pathname.split('/')
    const key = `${req.method} ${[...p.slice(0, 3), ...(p.length > 3 ? [':id', ...p.slice(4)] : [])].join('/')}`
    const open = publicRoutes[key]
    const me = whoIs(req)
    const handler = open ?? staffRoutes[key]
    if (!handler) throw new HttpError(404, 'Not found.')
    if (!open && !me) throw new HttpError(401, 'Please sign in.')
    const result = await handler({ req, res, url, id: decodeURIComponent(p[3] ?? ''), body: await readBody(req), me: me ?? {} })
    if (!open && req.method !== 'GET') hub.changed()
    if (result !== undefined) res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(result))
  } catch (e) {
    let status = 500
    let message = 'Something went wrong.'
    if (e instanceof HttpError) { status = e.status; message = e.message }
    else if (e instanceof booking.BookingError) { status = 409; message = e.message }
    else if (e instanceof z.ZodError) { status = 400; const i = e.issues[0]; message = `${String(i.path.at(-1) ?? 'Input').replace(/_/g, ' ')} ${i.message}`.replace(/^./, x => x.toUpperCase()) }
    else console.error('[api]', e)
    if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: message }))
    else res.end()
  }
}
