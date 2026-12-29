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

test('falls over to the backup model when the first one is slow, limited or cut off', async () => {
  for (const failure of [{ status: 429 }, { status: 500 }, { cutOff: true }] as const) {
    brain(() => failure)
    const c = await start()
    await say(c.ear, `Hello there ${JSON.stringify(failure)}`)
    await until('the backup', () => c.last() === 'Backup here.')
    c.ws.close()
    unpauseAll()
    await until('end', () => hub.calls.size === 0)
  }
})

test('if every model fails it apologises, then leaves a task and ends the call', async () => {
  brain(() => ({ status: 500 })); backup.state.brain = () => ({ status: 500 })
  const c = await start()
  await say(c.ear, 'Hello'); await until('apology', () => /had a problem/.test(c.last()) && c.state === 'listening')
  await say(c.ear, 'Hello again'); await until('goodbye', () => /technical problem/.test(c.last()))
  await until('end', () => c.events.some(e => e.t === 'end'))
  assert.ok(get(`SELECT 1 FROM tasks WHERE detail LIKE '%technical problem%'`))
})

test('tool calls sent whole, without an index, still work and keep their signature', async () => {
  brain(() => ({ status: 500 }))
  backup.state.brain = (m: any[]) => lastTool(m) ? { text: 'Here are some times.' } : { wholeCalls: true, tools: [{ name: 'check_availability', args: { doctor_id: 1, time: null } }] }
  const c = await start()
  await say(c.ear, 'What is free')
  await until('answer', () => /Here are some times/.test(c.last()) && c.state === 'listening')
  assert.match(c.last(), /^(Let me check|One moment|Let me look)\./)
  const sent = backup.state.requests.filter(r => r.tools).at(-1).messages.find((m: any) => m.tool_calls).tool_calls[0]
  assert.equal(sent.extra_content.google.thought_signature, 'sig')
})

test('speech service drops: the sentence is tried again, then the browser voice takes over', async () => {
  const c = await start()
  dg.muteNext = true
  await say(c.ear, 'Hello'); await until('reply after reconnect', () => c.last() === 'Okay.' && c.state === 'listening')
  assert.ok(dg.spoken.filter(x => x.trim() === 'Okay.').length >= 2)
  dg.refuse = true
  dg.mouths.at(-1)!.terminate(); await sleep(150)
  await say(c.ear, 'And again'); await until('browser voice', () => c.events.some(e => e.t === 'say_local'))
  dg.refuse = false
})

test('hearing drops: it reconnects and the call continues', async () => {
  const c = await start()
  const n = dg.ears.length
  c.ear.terminate()
  await until('reconnect', () => dg.ears.length > n)
  await say(dg.ears.at(-1)!, 'Still here'); await until('answer', () => c.last() === 'Okay.')
})

test('waits longer while the caller reads out a number', async () => {
  brain(() => ({ text: 'What is your phone number?' }))
  const c = await start()
  dg.configs.length = 0
  await say(c.ear, 'Book a visit')
  const m = await until('new setting', () => dg.configs[0])
  assert.equal(m.thresholds.eot_threshold, 0.85)
})

test('silence: one check, then a goodbye', async () => {
  const c = await start()
  await until('check', () => c.agent().includes('Are you still there?'))
  await until('hang up', () => c.events.some(e => e.t === 'end'))
})

test('typing works with no microphone', async () => {
  const c = await start({ mic: false })
  c.send({ t: 'text', text: 'Where are you' }); await until('answer', () => c.last() === 'Okay.')
  assert.equal(all('SELECT channel FROM calls ORDER BY rowid DESC LIMIT 1')[0].channel, 'typed')
})

test('goodbye ends the call after the words are heard', async () => {
  brain(() => ({ text: 'Take care, goodbye.', tools: [{ name: 'end_call', args: {} }] }))
  const c = await start()
  await say(c.ear, 'I have everything I need'); await until('end', () => c.events.some(e => e.t === 'end'))
  assert.equal(c.last(), 'Take care, goodbye.')
})

test('extra calls are refused politely', async () => {
  await start(); await start()
  const third = await caller(port); open.push(third)
  await until('busy', () => third.events.some(e => e.t === 'busy'))
})

async function signIn() {
  const r = await fetch(`http://127.0.0.1:${port}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'test-password-only' }) })
  return r.headers.get('set-cookie')!.split(';')[0]
}
async function desk() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/desk`, { headers: { cookie: await signIn() } })
  const d = { ws, events: [] as any[], audio: 0, send: (m: object) => ws.send(JSON.stringify(m)) }
  ws.on('message', (raw, bin) => { if (bin) d.audio += (raw as Buffer).length; else d.events.push(JSON.parse(raw.toString())) })
  await new Promise(r => ws.on('open', r))
  return d
}

test('handover: the caller waits, staff join, both hear each other, then the assistant returns', async () => {
  const d = await desk()
  d.send({ t: 'available', on: true }); await until('available', () => hub.staffAvailable())
  brain(() => ({ tools: [{ name: 'transfer_to_staff', args: { reason: 'billing' } }] }))
  const c = await start()
  await say(c.ear, 'Let me talk to a person')
  const a = await until('alert', () => d.events.find(e => e.t === 'alert' && e.kind === 'waiting'))
  d.send({ t: 'join', callId: a.callId }); await until('joined', () => c.state === 'staff')
  c.ws.send(Buffer.alloc(2560)); await until('staff hear the caller', () => d.audio > 0)
  const before = c.c.audio
  d.ws.send(Buffer.alloc(2560)); await until('the caller hears staff', () => c.c.audio > before)
  const asked = ai.state.requests.length
  await say(c.ear, 'I have a question about my bill'); await sleep(50)
  assert.equal(ai.state.requests.length, asked, 'the assistant stays out of it')
  d.send({ t: 'leave' }); await until('assistant back', () => /automated receptionist again/.test(c.last()))
  d.ws.close()
})

test('handover: nobody picks up, so it offers to take a message', async () => {
  const d = await desk()
  d.send({ t: 'available', on: true }); await until('available', () => hub.staffAvailable())
  brain(() => ({ tools: [{ name: 'transfer_to_staff', args: { reason: 'x' } }] }))
  const c = await start()
  await say(c.ear, 'A person please'); await until('offer', () => /nobody is free/.test(c.last()))
  d.ws.close()
})

test('a finished call has an outcome, a summary, a recording and reply times', async () => {
  brain(() => ({ text: 'We have free parking.' }))
  const c = await start()
  const talk = async () => { for (let i = 0; i < 6; i++) { c.ws.send(Buffer.alloc(2560, 1)); await sleep(80) } }
  await talk()
  await say(c.ear, 'Is there parking'); await until('a', () => /parking/.test(c.last()) && c.state === 'listening')
  await talk()
  await say(c.ear, 'Thank you very much'); await until('b', () => c.agent().length >= 3 && c.state === 'listening')
  const id = c.events.find(e => e.t === 'ready').callId
  c.send({ t: 'hangup' })
  await until('summary', () => get('SELECT * FROM calls WHERE id = ? AND recording = 1 AND summary = ?', id, 'Asked about parking.'))
  assert.equal(get('SELECT outcome FROM calls WHERE id = ?', id)!.outcome, 'question')
  assert.ok(get('SELECT 1 FROM call_lines WHERE call_id = ? AND reply_ms IS NOT NULL', id))
  const cookie = await signIn()
  const r = await fetch(`http://127.0.0.1:${port}/api/calls/${id}/audio`, { headers: { cookie, range: 'bytes=0-43' } })
  assert.equal(r.status, 206); assert.equal(Buffer.from(await r.arrayBuffer()).toString('latin1', 0, 4), 'RIFF')
})

test('a question ends the turn, even if the model runs on and answers for the caller', async () => {
  brain(() => ({ text: "And your phone number, please?Also, what is the reason?The visit is ready for Laura. The phone number is . Is that right?", tools: [{ name: 'end_call', args: {} }] }))
  const c = await start()
  dg.spoken.length = 0
  await say(c.ear, 'Laura Bennett'); await until('reply', () => /phone number/.test(c.last()) && c.state === 'listening')
  assert.equal(c.last(), 'And your phone number, please?')
  assert.doesNotMatch(dg.spoken.join(''), /reason|ready/)
  await sleep(100); assert.equal(c.state, 'listening')
})

test('an emergency reported after a question still goes through', async () => {
  brain(m => lastTool(m) ? { text: 'Please call now.' } : { text: 'Is he awake?', tools: [{ name: 'report_emergency', args: { situation: 'Collapsed' } }] })
  const c = await start()
  await say(c.ear, 'Something is wrong with my dad'); await until('alert', () => get(`SELECT 1 FROM tasks WHERE kind = 'emergency'`))
})

test('a slow model is raced against the next one, and only one of them is heard', async () => {
  brain(() => ({ text: 'Slow answer.', delay: 1100 })); backup.state.brain = () => ({ text: 'Quick answer.', delay: 20 })
  const c = await start()
  await say(c.ear, 'Hello there'); await until('reply', () => c.last() === 'Quick answer.' && c.state === 'listening')
  await sleep(400); assert.equal(c.last(), 'Quick answer.')
  assert.ok(!dg.spoken.some(t => /Slow/.test(t)))
})

test('a model that has used up its free limit is skipped until it resets', async () => {
  brain(() => ({ text: 'Last one.', headers: { 'x-ratelimit-remaining-tokens': '5', 'x-ratelimit-reset-tokens': '30s', 'x-ratelimit-remaining-requests': '50', 'x-ratelimit-reset-requests': '10m' } }))
  const c = await start()
  await say(c.ear, 'Hello'); await until('first', () => c.last() === 'Last one.' && c.state === 'listening')
  const used = ai.state.requests.length
  await say(c.ear, 'And again'); await until('second', () => c.last() === 'Backup here.')
  assert.equal(ai.state.requests.length, used)
})

test('a phrase voiced early is never heard if the caller carries on talking', async () => {
  brain(m => ({ text: /and my son/i.test(lastUser(m)) ? 'Both of you, then.' : 'Just you, then.' }))
  const c = await start()
  hear(c.ear, 'StartOfTurn', 'It is for me'); hear(c.ear, 'EagerEndOfTurn', 'It is for me')
  await until('voiced early', () => dg.spoken.some(t => /Just you/.test(t)))
  hear(c.ear, 'TurnResumed', 'It is for me'); hear(c.ear, 'EndOfTurn', 'It is for me and my son')
  await until('reply', () => /Both of you/.test(c.last()) && c.state === 'listening')
  assert.ok(!c.events.some(e => e.t === 'line' && /Just you/.test(e.text ?? '')))
})

test('thanks and goodbyes over her goodbye do not keep the call open', async () => {
  const c = await start()
  c.c.slow = true
  await say(c.ear, 'No, that is all.'); await until('goodbye', () => /Goodbye/.test(c.last()) && c.state === 'speaking')
  assert.equal(ai.state.requests.filter(r => r.tools).length, 0, 'no AI needed')
  await say(c.ear, 'Thank you.'); await say(c.ear, 'Bye.')
  assert.ok(!c.events.some(e => e.t === 'clear'))
  c.send({ t: 'done', gen: c.gen })
  await until('the end', () => c.events.some(e => e.t === 'end'))
})

test('times come from the right doctor even when the AI leaves the doctor out', async () => {
  let found: any
  brain((m: any[]) => {
    const r = lastTool(m)
    if (r) { found = r; return { text: 'Which time suits you?' } }
    return { tools: [{ name: 'check_availability', args: { reason: null } }] }
  })
  const c = await start()
  await say(c.ear, "I'd like to see someone about my knee.")
  await until('times', () => found)
  assert.deepEqual([...new Set(found.free.map((f: any) => f.doctor))], ['Dr. Thomas Keller'])
})
