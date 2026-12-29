// Real speech services, scripted AI: how well do calls survive noise, echo, accents and interruptions?
// Needs DEEPGRAM_API_KEY. Uses about 10 cents of speech credit and no AI requests: node test/sound-check.ts
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import { fakeAi } from './helpers.ts'

const LONG = 'We are open Monday to Friday from nine in the morning until seven in the evening, and on Saturday from nine until five. Parking is free for patients behind the building, and there is a step free entrance at the front. The bus stop is right across the road.'
let week = 0
const ai = await fakeAi((m, body) => {
  if (!body.tools) return { text: 'Test call.' }
  const last = m.at(-1)
  if (last.role === 'tool') { const r = JSON.parse(last.content); return { text: r.free ? `${r.offer}. Which suits you?` : 'Which detail should I change?' } }
  const t = String(last.content).toLowerCase()
  if (/open|hours/.test(t)) return { text: LONG }
  if (/knee|appointment|see someone/.test(t)) return { tools: [{ name: 'check_availability', args: { doctor_id: 4, reason: 'Knee pain', from_date: new Date(Date.now() + 7 * 864e5 * ++week).toISOString().slice(0, 10) } }] }
  if (/first|that one|tomorrow/.test(t)) {
    const slot = JSON.parse(m.filter((x: any) => x.role === 'tool').at(-1).content).free[0].start
    return { tools: [{ name: 'prepare_booking', args: { doctor_id: 4, start: slot } }] }
  }
  return { text: `You said: ${last.content}. Is there anything else?` }
})
process.loadEnvFile(path.resolve(import.meta.dirname, '../.env')) // test mode skips it
Object.assign(process.env, { TIMING: '1', DATA_DIR: mkdtempSync(path.join(tmpdir(), 'clinic-sound-')), GROQ_URL: ai.url, GROQ_API_KEY: 'x', GROQ_MODELS: 'stand-in', GROQ_LAST_RESORT: 'none', GEMINI_API_KEY: '', MAX_LIVE_CALLS: '20' })
const { config } = await import('../server/config.ts')
config.gemini.key = ''
if (!config.deepgram.key || config.deepgram.url !== 'wss://api.deepgram.com') { console.error('Add DEEPGRAM_API_KEY to .env first.'); process.exit(1) }
const { createApp } = await import('../server/app.ts')
const { all } = await import('../server/db.ts')
const app = createApp(() => (_q, r) => { r.end() })
await new Promise<void>(r => app.listen(0, '127.0.0.1', r))
const port = (app.address() as AddressInfo).port
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const clips = new Map<string, Promise<Buffer>>()
let queue: Promise<unknown> = Promise.resolve()
function voice(who: string, text: string): Promise<Buffer> {
  const key = `${who}|${text}`
  if (!clips.has(key)) {
    const turn = queue; queue = queue.then(() => sleep(120))
    clips.set(key, turn.then(async () => {
      const r = await fetch(`https://api.deepgram.com/v1/speak?model=aura-2-${who}-en&encoding=linear16&sample_rate=16000&container=none`, { method: 'POST', headers: { Authorization: `Token ${config.deepgram.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
      if (!r.ok) throw new Error(`voice ${who}: ${r.status}`)
      return Buffer.from(await r.arrayBuffer())
    }))
  }
  return clips.get(key)!
}

interface Step { on: RegExp; say?: string; type?: string; after?: number }
interface Scene { name: string; who?: string; gain?: number; noise?: number; echo?: number; chatter?: string; steps: Step[]; check: (r: Result) => string }
interface Result { heard: string[]; agent: string[]; clears: number; pauses: number; stopMs: number | null; booked: any; delays: number[]; seconds: number }

const BOOK: Step[] = [
  { on: /how can i help/i, say: "Hi, I'd like to see someone about my knee." }, { on: /suits you/, say: 'The first one, please.' },
  { on: /full name/, say: 'Laura Bennett.' }, { on: /phone number/, say: 'Five five five, zero one eight eight.' }, { on: /date of birth/, say: 'June the fifth, nineteen ninety.' },
  { on: /Is that right/, say: 'Yes, that is right.' },
]
const booked = (r: Result) => !r.booked ? 'NOT BOOKED' : `${/Bennett/.test(r.booked.name) && r.booked.phone === '5550188' && r.booked.dob === '1990-06-05' ? 'ok' : 'booked, with a detail misheard and read back'}: ${r.booked.name}, ${r.booked.phone}, ${r.booked.dob}`
const ASK_HOURS: Step = { on: /how can i help/i, type: 'When are you open?' }
const SCENES: Scene[] = [
  { name: 'clear American voice', who: 'arcas', steps: BOOK, check: booked },
  { name: 'British voice, room noise', who: 'draco', noise: 250, steps: BOOK, check: booked },
  { name: 'Australian voice, loud noise', who: 'hyperion', noise: 700, steps: BOOK, check: booked },
  { name: 'Filipino voice, quiet talker', who: 'amalthea', gain: 0.15, noise: 60, steps: BOOK, check: booked },
  { name: 'booking with speaker echo', who: 'andromeda', echo: 0.12, noise: 60, steps: BOOK, check: booked },
  ...[0.05, 0.15, 0.4].map(echo => ({ name: `hears herself at ${echo * 100}%`, echo, noise: 40, steps: [ASK_HOURS], check: (r: Result) => r.clears || r.heard.length > 1 ? `CUT OFF ${r.clears}x, heard ${JSON.stringify(r.heard.slice(1))}` : 'ok: finished her answer' })),
  { name: 'caller interrupts', who: 'arcas', echo: 0.05, steps: [ASK_HOURS, { on: /We are open/, say: 'Sorry, one more question. Do you do vaccinations?', after: 4000 }], check: r => r.stopMs === null ? 'DID NOT STOP' : `ok: went quiet after ${r.stopMs} ms, heard ${JSON.stringify(r.heard.at(-1))}` },
  { name: 'caller says mm-hmm', who: 'andromeda', steps: [ASK_HOURS, { on: /We are open/, say: 'Mm-hmm.', after: 4000 }], check: r => r.clears ? `CUT OFF, heard ${JSON.stringify(r.heard.slice(1))}` : 'ok: kept talking' },
  { name: 'TV in the background', chatter: 'And in other news tonight, the city council has voted to extend the tram line to the harbour, with work starting next spring.', who: 'arcas', steps: [{ on: /how can i help/i, say: 'When are you open?' }], check: r => r.clears ? `cut off ${r.clears}x, heard ${JSON.stringify(r.heard.slice(1))}` : 'ok: kept talking' },
]

async function call(s: Scene): Promise<Result> {
  const who = s.who ?? 'arcas'
  await Promise.all(s.steps.map(x => x.say && voice(who, x.say)))
  const chatter = s.chatter ? await voice('orion', s.chatter) : null
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/call`)
  const r: Result = { heard: [], agent: [], clears: 0, pauses: 0, stopMs: null, booked: null, delays: [], seconds: 0 }
  const steps = [...s.steps]
  let id = '', state = '', over = false, quietSince = Date.now(), said = ''
  // The browser's player: what is playing right now is also what leaks into the microphone.
  let gen = -1, sound: number[] = [], played = 0, started = false, ending = false, paused = false
  const send = (m: object) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)) }
  let spokeAt = 0
  ws.on('message', (raw, binary) => {
    if (binary) {
      const b = raw as Buffer
      const g = b.readUInt32LE(0)
      if (g !== gen) { gen = g; sound = []; played = 0; started = false; ending = false }
      for (let i = 8; i + 1 < b.length; i += 2) sound.push(b.readInt16LE(i))
      return
    }
    const m = JSON.parse(raw.toString())
    if (m.t === 'ready') { id = m.callId; console.log(`          [${id.slice(0, 4)} is ${s.name}]`) }
    else if (m.t === 'state') { state = m.state; quietSince = Date.now() }
    else if (m.t === 'line' && m.role === 'agent') { if (r.agent.at(-1) !== m.text) r.agent.push(m.text); said = m.text }
    else if (m.t === 'line' && m.role === 'caller') r.heard.push(m.text)
    else if (m.t === 'latency') r.delays.push(m.total)
    else if (m.t === 'audio_end' && m.gen === gen) ending = true
    else if (m.t === 'pause') { paused = true; r.pauses++; if (spokeAt && r.stopMs === null) r.stopMs = Date.now() - spokeAt }
    else if (m.t === 'resume') paused = false
    else if (m.t === 'clear') { if (sound.length) r.clears++; if (spokeAt && r.stopMs === null) r.stopMs = Date.now() - spokeAt; sound = []; paused = false; gen = -1 }
    else if (m.t === 'end') over = true
  })
  await new Promise(res => ws.on('open', res))
  send({ t: 'start', mic: true })
  let track: Buffer = Buffer.alloc(0)
  let chatAt = -1
  const leak: number[][] = [[], []]
  const t0 = performance.now()
  let lastAnswer = ''
  let lastVoice = Date.now()
  for (let tick = 0; !over && performance.now() - t0 < 75_000; tick++) {
    const out = paused ? [] : sound.splice(0, 1920)
    if (out.length) {
      if (!started) { started = true; send({ t: 'playing', gen }) }
      played += out.length / 24
      if (tick % 2 === 0) send({ t: 'pos', gen, ms: played })
    }
    if (ending && !sound.length && !paused) { ending = false; send({ t: 'done', gen }) }
    leak.push(out)
    const echo = leak.shift()!
    const mic = Buffer.alloc(2560)
    const voiceNow = track.subarray(0, 2560); track = track.subarray(2560)
    for (let i = 0; i < 1280; i++) {
      let v = (Math.random() + Math.random() + Math.random() - 1.5) * (s.noise ?? 20) * 1.3
      if (i * 2 + 1 < voiceNow.length) v += voiceNow.readInt16LE(i * 2) * (s.gain ?? 1)
      if (s.echo && echo.length) v += (echo[Math.floor(i * 1.5)] ?? 0) * s.echo
      if (chatter && chatAt >= 0 && chatAt + 1 < chatter.length) { v += chatter.readInt16LE(chatAt) * 0.08; chatAt += 2 }
      mic.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2)
    }
    if (ws.readyState === 1) ws.send(mic)
    if (track.length) lastVoice = Date.now()
    const step = steps[0]
    if (step && !track.length && step.on.test(said)) {
      const now = step.after ? started && played >= step.after : said !== lastAnswer && state === 'listening' && Date.now() - quietSince > 300
      if (now) {
        lastAnswer = said
        steps.shift()
        if (step.type) { send({ t: 'text', text: step.type }); if (chatter) setTimeout(() => { chatAt = 0 }, 3500) }
        else { if (chatter) setTimeout(() => { chatAt = 0 }, 7000); track = await voice(who, step.say!); if (step.after) spokeAt = Date.now() }
      }
    }
    if (!steps.length && !track.length && state === 'listening' && Date.now() - quietSince > 1800 && Date.now() - lastVoice > 4000) break
    await sleep(Math.max(0, (tick + 1) * 80 - (performance.now() - t0)))
  }
  send({ t: 'hangup' })
  r.seconds = Math.round((performance.now() - t0) / 1000)
  r.booked = all(`SELECT p.name, p.phone, p.dob FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.call_id = ?`, id)[0] ?? null
  return r
}

const only = process.argv[2] ? new RegExp(process.argv[2], 'i') : /./
const delays: number[] = []
await Promise.all(SCENES.filter(s => only.test(s.name)).map(async (s, i) => {
  await sleep(i * 300)
  const r = await call(s).catch(e => e as Error)
  if (r instanceof Error) { console.log(`${s.name}: ERROR ${r.message}`); return }
  delays.push(...r.delays)
  const verdict = s.check(r)
  console.log(`${s.name}: ${verdict}  (${r.seconds} s, ${r.pauses} pauses)${/^ok/.test(verdict) ? '' : `\n     heard: ${JSON.stringify(r.heard)}\n     said:  ${JSON.stringify(r.agent.slice(-3))}`}`)
}))
delays.sort((a, b) => a - b)
if (delays.length) console.log(`replies: half within ${delays[delays.length >> 1]} ms, 9 in 10 within ${delays[Math.floor(delays.length * 0.9)]} ms, ${delays.length} measured`)
process.exit(0)
