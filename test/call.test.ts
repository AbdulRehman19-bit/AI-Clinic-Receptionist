import { caller, fakeAi, fakeDeepgram, hear, say, sleep, until } from './helpers.ts'
import type { Brain } from './helpers.ts'
import { after, afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'

const dg = await fakeDeepgram()
const ai = await fakeAi(() => ({ text: 'Okay.' }))
const backup = await fakeAi(() => ({ text: 'Backup here.' }))
Object.assign(process.env, {
  DEEPGRAM_URL: dg.url, DEEPGRAM_API_KEY: 'x', GROQ_URL: ai.url, GROQ_API_KEY: 'x', GROQ_MODELS: 'main', GROQ_LAST_RESORT: 'none', GEMINI_URL: backup.url, GEMINI_API_KEY: 'x', SILENCE_MS: '600', MAX_LIVE_CALLS: '2',
})
const { createApp } = await import('../server/app.ts')
const { all, get, run } = await import('../server/db.ts')
const { findSlots, book } = await import('../server/booking.ts')
const hub = await import('../server/hub.ts')
const { unpauseAll } = await import('../server/llm.ts')
const app = createApp(() => (_q, r) => { r.end('page') })
await new Promise<void>(r => app.listen(0, '127.0.0.1', r))
const port = (app.address() as AddressInfo).port

// Requests without tools are the summary written after a call, which can arrive during the next test.
const brain = (b: Brain) => { ai.state.brain = (m, body) => body.tools ? b(m, body) : { text: 'Asked about parking.' } }
const lastUser = (m: any[]) => m.filter(x => x.role === 'user').at(-1).content as string
const lastTool = (m: any[]) => m.at(-1).role === 'tool' ? JSON.parse(m.at(-1).content) : null
const open: Awaited<ReturnType<typeof caller>>[] = []
async function start(opts: Parameters<typeof caller>[1] = {}) {
  const n = dg.ears.length
  const c = await caller(port, opts)
  open.push(c)
  if (opts.mic !== false) await until('hearing to connect', () => dg.ears.length > n)
  if (!opts.slow) await until('the greeting', () => c.state === 'listening' && c.agent().length > 0)
  return { ...c, get state() { return c.state }, get gen() { return c.gen }, c, ear: dg.ears.at(-1)! }
}
beforeEach(() => { unpauseAll(); brain(() => ({ text: 'Okay.' })); backup.state.brain = () => ({ text: 'Backup here.' }); ai.state.requests.length = 0; backup.state.requests.length = 0; dg.spoken.length = 0 })
afterEach(async () => { open.splice(0).forEach(c => c.ws.close()); await until('calls to end', () => hub.calls.size === 0) })
after(() => { app.closeAllConnections(); app.close(); dg.close(); ai.close(); backup.close(); setTimeout(() => process.exit(), 300).unref() })

/** What a caller says to give the details below. */
const DETAILS = 'Book me in please. Maria Lopez, 555 0190, born May 5th 1985'
const slot = () => findSlots({ doctorId: 1 })[0].start
const details = () => ({ doctor_id: 1, start: slot(), patient_name: 'Maria Lopez', phone: '555 0190', date_of_birth: '1985-05-05', reason: 'Check-up' })

test('greets first, says it is automated and that the call is recorded', async () => {
  const c = await start()
  assert.match(c.agent()[0], /automated receptionist.*recorded/)
  assert.ok(c.c.audio > 0)
})

test('a full booking: hold, read back, yes, booked, text sent', async () => {
  const d = details()
  brain(m => {
    return /yes/i.test(lastUser(m)) ? { tools: [{ name: 'confirm_change', args: {} }] } : { tools: [{ name: 'prepare_booking', args: d }] }
  })
  const c = await start()
  await say(c.ear, DETAILS)
  await until('the summary', () => /Is that right/.test(c.last()) && c.state === 'listening')
  assert.equal(get(`SELECT COUNT(*) n FROM appointments WHERE start = ? AND doctor_id = 1 AND status = 'booked'`, d.start)!.n, 0)
  assert.notEqual(slot(), d.start, 'the time is held while the caller decides')
  await say(c.ear, 'Yes that is right')
  await until('the confirmation', () => /^You're booked with/.test(c.last()) && c.state === 'listening')
  const a = get(`SELECT a.*, p.name, p.phone FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.start = ? AND a.doctor_id = 1 AND a.status = 'booked'`, d.start)!
  assert.equal(a.name, 'Maria Lopez'); assert.equal(a.phone, '5550190')
  assert.ok(get(`SELECT 1 FROM messages WHERE phone = '5550190' AND kind = 'confirmation'`))
  assert.ok(c.events.some(e => e.t === 'action' && e.title === 'Appointment booked'))
})

test('the model cannot book without asking the caller', async () => {
  const d = details()
  brain(() => ({ tools: [{ name: 'prepare_booking', args: d }, { name: 'confirm_change', args: {} }] }))
  const c = await start()
  await say(c.ear, DETAILS)
  await until('the read-back', () => /Is that right/.test(c.last()) && c.state === 'listening')
  assert.ok(!get(`SELECT 1 FROM appointments WHERE start = ? AND doctor_id = 1 AND status = 'booked'`, d.start))
})

test('invented details are ignored, and clear answers are filled in without the AI model', async () => {
  const d = details()
  // This model makes up everything the caller has not said yet.
  brain(() => ({ tools: [{ name: 'prepare_booking', args: d }] }))
  const c = await start()
  await say(c.ear, 'The first one please'); await until('name', () => /full name/.test(c.last()) && c.state === 'listening')
  assert.notEqual(slot(), d.start, 'the time is held already')
  const used = ai.state.requests.length
  await say(c.ear, 'Maria Lopez.'); await until('phone', () => /phone number/.test(c.last()) && c.state === 'listening')
  await say(c.ear, "It's 555 0190"); await until('birth date', () => /date of birth/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'May the 5th 19 85'); await until('the read-back', () => /Maria Lopez.*5 ?5 ?5,? 0190.*May 5, 1985.*Is that right/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'Yes, that is right, thank you.'); await until('booked', () => /You're booked/.test(c.last()) && c.state === 'listening')
  assert.equal(ai.state.requests.length, used, 'none of those answers needed the model')
  assert.ok(get(`SELECT 1 FROM appointments WHERE start = ? AND doctor_id = 1 AND status = 'booked'`, d.start))
})

test('a reason given at the start is not asked for again', async () => {
  const { reason, ...d } = details()
  brain(m => {
    const t = lastTool(m)
    if (t?.free) return { text: 'Tomorrow at 9. Does that suit you?' }
    return /rash/.test(lastUser(m)) ? { tools: [{ name: 'check_availability', args: { doctor_id: 1, reason: 'Rash' } }] } : { tools: [{ name: 'prepare_booking', args: d }] }
  })
  const c = await start()
  await say(c.ear, 'I have a rash'); await until('times', () => /suit/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'Yes. Maria Lopez, 555 0190, May 5th 1985'); await until('read-back', () => /Is that right/.test(c.last()))
})

test('a detail can be corrected after the read-back', async () => {
  const d = details()
  brain(m => /Pedro/.test(lastUser(m)) ? { tools: [{ name: 'prepare_booking', args: { patient_name: 'Pedro Lopez' } }] } : { tools: [{ name: 'prepare_booking', args: d }] })
  const c = await start()
  await say(c.ear, DETAILS); await until('read-back', () => /Maria Lopez.*right/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'No, it is Pedro'); await until('corrected', () => /Pedro Lopez.*right/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'Yes'); await until('booked', () => get(`SELECT 1 FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.start = ? AND p.name = 'Pedro Lopez'`, d.start))
})

test('"no" never confirms, but "no, that is fine" does', async () => {
  const d = details()
  let refusal = ''
  brain(m => {
    const t = lastTool(m)
    if (t?.error) { refusal = t.error; return { text: 'What should I change?' } }
    if (t) return { text: 'Is that right?' }
    return /book/i.test(lastUser(m)) ? { tools: [{ name: 'prepare_booking', args: d }] } : { tools: [{ name: 'confirm_change', args: {} }] }
  })
  const c = await start()
  await say(c.ear, DETAILS); await until('question', () => /right/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'No, a different day'); await until('refusal', () => refusal && c.state === 'listening')
  assert.match(refusal, /did not agree/)
  await say(c.ear, 'no no that is fine'); await until('booked', () => get(`SELECT 1 FROM appointments WHERE start = ? AND doctor_id = 1 AND status = 'booked'`, d.start))
})

test('agreeing before hearing the details does not book', async () => {
  const d = details()
  let refusal = ''
  brain(m => {
    const t = lastTool(m)
    if (t?.error) { refusal = t.error; return { tools: [{ name: 'prepare_booking', args: d }] } }
    return /book/i.test(lastUser(m)) ? { tools: [{ name: 'prepare_booking', args: d }] } : { tools: [{ name: 'confirm_change', args: {} }] }
  })
  const booked = () => get(`SELECT 1 FROM appointments WHERE start = ? AND doctor_id = 1 AND status = 'booked'`, d.start)
  const c = await start()
  c.c.slow = true
  await say(c.ear, DETAILS); await until('read-back', () => c.state === 'speaking' && c.events.some(e => e.t === 'audio_end' && e.gen === c.gen))
  c.send({ t: 'pos', gen: c.gen, ms: 1200 }); await sleep(30)
  c.c.slow = false
  await say(c.ear, 'yes yes'); await until('refusal', () => refusal && c.state === 'listening')
  assert.match(refusal, /did not hear it/); assert.ok(!booked())
  await say(c.ear, 'yes'); await until('booked', booked)
})

test('appointments stay private until phone and birth date match', async () => {
  const p = get(`SELECT id FROM patients WHERE phone = '5550142'`)!.id
  const a = book({ patientId: p, doctorId: 1, start: slot(), reason: 'x', source: 'test' })
  const results: any[] = []
  const script = [
    { name: 'prepare_cancel', args: { appointment_ref: a.ref } },
    { name: 'verify_patient', args: { phone: '5550142', date_of_birth: '1988-03-14' } },
    { name: 'prepare_cancel', args: { appointment_ref: a.ref } },
  ]
  brain(m => { const t = lastTool(m); if (t) results.push(t); return { tools: [script.shift()!] } })
  const c = await start()
  await say(c.ear, 'Cancel my visit. 555 0142, March 14th 1988')
  await until('the read-back', () => /Is that right/.test(c.last()))
  assert.match(results[0].error, /verify_patient first/)
  assert.equal(results[1].verified, true); assert.ok(results[1].patients[0].upcoming.some((x: any) => x.ref === a.ref))
  assert.match(c.last(), /I'll cancel Emily Carter/)
  assert.equal(get('SELECT status FROM appointments WHERE id = ?', a.id)!.status, 'booked')
})

test("one patient cannot touch another patient's visit, and guessing is limited", async () => {
  const p = get(`SELECT id FROM patients WHERE phone = '5550167'`)!.id
  const a = book({ patientId: p, doctorId: 1, start: slot(), reason: 'x', source: 'test' })
  const { runTool } = await import('../server/tools.ts')
  const state: any = { id: 'none', turn: 1, said: ['555 0142', '14 March 1988, 1 2 3 January 1990'], lastCallerText: '', pending: null, form: {}, asking: null, check: {}, checkFrom: 0, verified: new Set(), failedChecks: 0, actions: [], onAction() {}, staffOnline: () => false }
  const verify = (dob: string) => runTool('verify_patient', JSON.stringify({ phone: '5550142', date_of_birth: dob }), Object.assign(state, { checkFrom: 0 })).result as any
  verify('1988-03-14')
  assert.match((runTool('prepare_cancel', JSON.stringify({ appointment_ref: a.ref }), state).result as any).error, /no appointment/)
  state.verified.clear()
  for (let i = 1; i <= 3; i++) assert.equal(verify(`1990-01-0${i}`).verified, false)
  assert.equal(verify('1988-03-14').verified, false, 'even the right answer is refused after three wrong ones')
})

test('identity check: asks for each detail, waits for the rest of a half-given date, and gives nothing away on a mismatch', async () => {
  const shown: any[] = []
  brain(m => { const t = lastTool(m); if (t) { shown.push(t); return { text: 'Your next visit is tomorrow.' } } return { tools: [{ name: 'verify_patient', args: { phone: '5550142', date_of_birth: '1988-03-14' } }] } })
  const c = await start()
  await say(c.ear, 'When is my next visit'); await until('phone', () => /phone number/.test(c.last()) && c.state === 'listening')
  await say(c.ear, '555 0142'); await until('birth date', () => /date of birth/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'March 15th 1988'); await until('no match', () => /couldn't find a match/.test(c.last()) && c.state === 'listening')
  assert.equal(shown.length, 0); assert.doesNotMatch(c.last(), /Emily/)
  await say(c.ear, '555 0142'); await until('birth date again', () => /date of birth/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'March 14th.'); await sleep(60)
  assert.equal(c.state, 'listening', 'still waiting for the year')
  await say(c.ear, '1988'); await until('answer', () => /next visit is tomorrow/.test(c.last()))
  assert.equal(shown[0].verified, true)
})

test('an emergency gets fixed words without the AI model, and staff are alerted', async () => {
  const c = await start()
  await say(c.ear, 'My father has chest pain and he cannot breathe')
  await until('the emergency line', () => /call 911 now/.test(c.last()))
  assert.equal(ai.state.requests.filter(r => r.tools).length, 0)
  assert.ok(get(`SELECT 1 FROM tasks WHERE kind = 'emergency' AND urgent = 1 AND detail LIKE '%chest pain%'`))
})

test('talking over the receptionist stops it at once and it remembers only what was heard', async () => {
  brain(m => /second/.test(lastUser(m)) ? { text: 'Sure.' } : { text: 'We are open Monday to Friday from nine until seven, and on Saturday from nine until five, and parking is free behind the building.' })
  const c = await start()
  c.c.slow = true
  await say(c.ear, 'When are you open')
  await until('speech', () => c.state === 'speaking' && c.events.some(e => e.t === 'audio_end' && e.gen === c.gen))
  c.send({ t: 'pos', gen: c.gen, ms: 2000 }); await sleep(30)
  hear(c.ear, 'StartOfTurn', 'wait')
  await until('silence', () => c.events.some(e => e.t === 'clear'))
  assert.match(c.last(), /\.\.\.$/); assert.ok(!c.last().includes('parking'))
  c.c.slow = false
  hear(c.ear, 'EndOfTurn', 'wait second question')
  await until('the next answer', () => c.last() === 'Sure.')
  const said = ai.state.requests.at(-1).messages.filter((m: any) => m.role === 'assistant').at(-1).content
  assert.ok(said.includes('We are open') && !said.includes('parking'))
})

test('"mm-hmm" pauses for a moment and then carries on', async () => {
  const c = await start()
  c.c.slow = true
  await say(c.ear, 'Tell me about parking'); await until('speech', () => c.state === 'speaking')
  hear(c.ear, 'StartOfTurn', 'mm-hmm'); hear(c.ear, 'EndOfTurn', 'mm-hmm')
  await until('resume', () => c.events.some(e => e.t === 'resume'))
  assert.ok(!c.events.some(e => e.t === 'clear')); assert.equal(c.state, 'speaking')
})

test('a draft started early is used once, and thrown away if the caller keeps talking', async () => {
  const c = await start()
  hear(c.ear, 'StartOfTurn', 'I'); hear(c.ear, 'EagerEndOfTurn', 'I need a visit'); await sleep(60)
  assert.equal(c.agent().length, 1, 'nothing is said before the turn is over')
  hear(c.ear, 'TurnResumed', 'I need a visit on'); hear(c.ear, 'EagerEndOfTurn', 'I need a visit on Friday'); await sleep(60)
  hear(c.ear, 'EndOfTurn', 'I need a visit on Friday')
  await until('one answer', () => c.agent().length === 2 && c.state === 'listening')
  assert.equal(ai.state.requests.length, 2)
  assert.ok(ai.state.requests[1].messages.every((m: any) => m.content !== 'I need a visit'))
})

test('a draft never changes records', async () => {
  const d = details()
  brain(m => lastTool(m) ? { text: 'Is that right?' } : { tools: [{ name: 'prepare_booking', args: d }] })
  const c = await start()
  hear(c.ear, 'StartOfTurn', 'Book'); hear(c.ear, 'EagerEndOfTurn', DETAILS); await sleep(80)
  assert.equal(slot(), d.start, 'no hold yet')
  hear(c.ear, 'EndOfTurn', DETAILS)
  await until('hold', () => slot() !== d.start)
})

