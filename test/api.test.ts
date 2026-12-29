import './helpers.ts'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'

const { createApp } = await import('../server/app.ts')
const { all, get, run } = await import('../server/db.ts')
const { findSlots } = await import('../server/booking.ts')
const { deleteOldCalls } = await import('../server/api.ts')
const app = createApp(() => (_q, r) => { r.end('page') })
await new Promise<void>(r => app.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
after(() => { app.closeAllConnections(); app.close(); setTimeout(() => process.exit(), 200).unref() })

let cookie = ''
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), cookie, ...headers }, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json().catch(() => null) as any, headers: r.headers }
}

test('patient data needs a sign-in', async () => {
  for (const p of ['appointments', 'calls', 'patients', 'tasks', 'messages', 'reports', 'settings', 'audit', 'staff', 'calls/x/audio']) assert.equal((await api('GET', `/api/${p}`)).status, 401, p)
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/desk`)
  await new Promise<void>((ok, no) => { ws.on('error', () => ok()); ws.on('open', () => no(new Error('opened'))) })
})
test('signing in, with a safe cookie', async () => {
  assert.equal((await api('POST', '/api/login', { username: 'admin', password: 'wrong' })).status, 401)
  const r = await api('POST', '/api/login', { username: 'admin', password: 'test-password-only' })
  assert.match(r.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/)
  cookie = r.headers.get('set-cookie')!.split(';')[0]
  assert.equal((await api('GET', '/api/me')).body.role, 'manager')
  assert.ok(!all('SELECT * FROM staff_sessions').some(s => cookie.includes(s.token_hash)))
})
test('other websites cannot make changes', async () => {
  assert.equal((await api('POST', '/api/labs', { patient_id: 1, test: 'x' }, { origin: 'http://evil.example' })).status, 403)
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/call`, { origin: 'http://evil.example' })
  await new Promise<void>((ok, no) => { ws.on('error', () => ok()); ws.on('open', () => no(new Error('opened'))) })
})
test('front desk booking, moving and cancelling', async () => {
  const [one, two] = findSlots({ doctorId: 1 })
  const b = { doctor_id: 1, start: one.start, name: 'Walk In', phone: '5550111', dob: '1999-09-09', reason: 'Fever' }
  const a = (await api('POST', '/api/appointments', b)).body
  assert.equal((await api('POST', '/api/appointments', { ...b, name: 'Someone Else', phone: '5550112' })).status, 409)
  assert.equal((await api('PATCH', `/api/appointments/${a.id}`, { status: 'completed' })).status, 409)
  assert.equal((await api('PATCH', `/api/appointments/${a.id}`, { start: two.start })).status, 200)
  assert.equal(get('SELECT start FROM appointments WHERE id = ?', a.id)!.start, two.start)
  const link = await api('GET', `/api/links/${a.token}`)
  assert.equal(link.body.status, 'booked'); assert.ok(!JSON.stringify(link.body).includes('Walk In'))
  await api('POST', `/api/links/${a.token}`, { action: 'confirm' })
  assert.equal(get('SELECT confirmed FROM appointments WHERE id = ?', a.id)!.confirmed, 1)
  await api('POST', `/api/links/${a.token}`, { action: 'cancel' })
  assert.equal((await api('POST', `/api/links/${a.token}`, { action: 'cancel' })).status, 409)
  assert.equal((await api('GET', '/api/links/nonsense')).status, 404)
})
test('bad input gets a clear message, not a crash', async () => {
  assert.match((await api('POST', '/api/appointments', { doctor_id: 1, start: 'x', name: '', phone: '1', dob: '1999-09-09', reason: 'x' })).body.error, /empty/)
  assert.equal((await api('GET', '/api/appointments?from=nope')).status, 400)
  const d = (await api('GET', '/api/doctors')).body[0]
  assert.match((await api('PUT', `/api/doctors/${d.id}`, { ...d, hours: [{ weekday: 1, start: '10:00', end: '09:00' }] })).body.error, /end after/)
  assert.match((await api('PUT', `/api/doctors/${d.id}`, { ...d, hours: [{ weekday: 1, start: '09:00', end: '12:00' }, { weekday: 1, start: '11:00', end: '13:00' }] })).body.error, /overlap/)
  assert.equal((await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400)
})
test('settings reach the receptionist on the next call', async () => {
  const { settings, answers } = (await api('GET', '/api/settings')).body
  await api('PUT', '/api/settings', { settings: { ...settings, emergency_number: '112' }, answers: [...answers, { topic: 'Wifi', answer: 'Free guest wifi.' }] })
  const { systemPrompt, emergencyLine } = await import('../server/prompt.ts')
  assert.match(systemPrompt(true), /Free guest wifi/); assert.match(emergencyLine(), /1 1 2/)
})
test('fees and doctor details can be edited and reach the receptionist', async () => {
  const { systemPrompt } = await import('../server/prompt.ts')
  const d = (await api('GET', '/api/doctors')).body[0]
  assert.equal((await api('PUT', `/api/doctors/${d.id}`, { ...d, fee: 52, follow_up_fee: 31, about: 'Speaks French.' })).status, 200)
  assert.match(systemPrompt(true), /Speaks French\. Visit \d+ minutes\. Fee \$52, follow-up \$31\./)
  await api('PUT', `/api/doctors/${d.id}`, { ...d, fee: 52, follow_up_fee: null })
  assert.match(systemPrompt(true), /Fee \$52\. Hours/)
  assert.equal((await api('PUT', `/api/doctors/${d.id}`, { ...d, fee: -5 })).status, 400)
  const shown = (await api('GET', '/api/status')).body
  assert.deepEqual([shown.currency, shown.doctors[0].fee, shown.doctors[0].follow_up_fee], ['$', 52, null])
  await api('PUT', `/api/doctors/${d.id}`, d)
})
test('approving a refill texts the patient; old calls are deleted; actions are logged', async () => {
  run(`INSERT INTO tasks (kind, name, phone, detail, created_at) VALUES ('refill', 'A', '5550142', 'Refill request: Metformin. Two boxes', '2027-01-01T09:00')`)
  const t = get(`SELECT id FROM tasks WHERE kind = 'refill'`)!
  await api('PATCH', `/api/tasks/${t.id}`, { status: 'done' })
  assert.match(get(`SELECT body FROM messages WHERE kind = 'refill'`)!.body, /Your Metformin refill/)
  run(`INSERT INTO calls (id, started_at, seconds, channel) VALUES ('old', '2020-01-01T09:00', 5, 'voice')`)
  await deleteOldCalls()
  assert.ok(!get(`SELECT 1 FROM calls WHERE id = 'old'`))
  assert.ok((await api('GET', '/api/audit')).body.length > 4)
})
test('staff accounts: not managers, and shut out when removed', async () => {
  assert.equal((await api('POST', '/api/staff', { username: 'sam', name: 'Sam', password: 'short' })).status, 400)
  await api('POST', '/api/staff', { username: 'sam', name: 'Sam', password: 'long-enough-1' })
  const manager = cookie
  cookie = (await api('POST', '/api/login', { username: 'sam', password: 'long-enough-1' })).headers.get('set-cookie')!.split(';')[0]
  assert.equal((await api('GET', '/api/staff')).status, 403); assert.equal((await api('GET', '/api/tasks')).status, 200)
  const sam = cookie; cookie = manager
  await api('DELETE', `/api/staff/${get(`SELECT id FROM staff WHERE username = 'sam'`)!.id}`)
  cookie = sam
  assert.equal((await api('GET', '/api/tasks')).status, 401)
})
test('repeated wrong passwords are slowed down', async () => {
  for (let i = 0; i < 5; i++) await api('POST', '/api/login', { username: 'admin', password: 'wrong' })
  assert.equal((await api('POST', '/api/login', { username: 'admin', password: 'test-password-only' })).status, 429)
})
