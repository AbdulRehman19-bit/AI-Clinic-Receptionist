import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import WebSocket, { WebSocketServer } from 'ws'

process.env.NODE_ENV = 'test'
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'clinic-'))
process.env.CLINIC_TIMEZONE = 'America/New_York'
process.env.STAFF_PASSWORD = 'test-password-only'
process.env.RING_MS ??= '400'

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
export async function until<T>(what: string, fn: () => T | undefined | false | null, ms = 4000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`)
    await sleep(5)
  }
}

export interface Scripted { text?: string; tools?: { name: string; args: object }[]; status?: number; delay?: number; cutOff?: boolean; hang?: boolean; wholeCalls?: boolean; headers?: Record<string, string> }
export type Brain = (messages: any[], body: any) => Scripted

/** Stands in for an OpenAI-style streaming endpoint. */
export async function fakeAi(brain: Brain) {
  const state = { brain, requests: [] as any[] }
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') { res.end('{"data":[]}'); return } // the keep-warm request
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw)
    state.requests.push(body)
    const a = state.brain(body.messages, body)
    if (a.hang) return
    if (a.delay) await sleep(a.delay)
    if (a.status) { res.writeHead(a.status, a.headers).end(JSON.stringify({ error: { message: `status ${a.status}` } })); return }
    res.writeHead(200, { 'content-type': 'text/event-stream', ...a.headers })
    const put = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    for (const word of (a.text ?? '').match(/\S+\s*/g) ?? []) { put({ content: word }); await sleep(1) }
    if (a.cutOff) { res.end(); return }
    a.tools?.forEach((t, i) => {
      const args = JSON.stringify(t.args)
      if (a.wholeCalls) { put({ tool_calls: [{ id: `c${i}`, type: 'function', function: { name: t.name, arguments: args }, extra_content: { google: { thought_signature: 'sig' } } }] }); return }
      put({ tool_calls: [{ index: i, id: `c${i}-${state.requests.length}`, type: 'function', function: { name: t.name, arguments: '' } }] })
      put({ tool_calls: [{ index: i, function: { arguments: args.slice(0, 5) } }] })
      put({ tool_calls: [{ index: i, function: { arguments: args.slice(5) } }] })
    })
    put({}, a.tools?.length ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return { ...state, state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close() } }
}

/** Stands in for both Deepgram sockets. */
export async function fakeDeepgram() {
  const http = createServer()
  const wss = new WebSocketServer({ server: http })
  const d = { ears: [] as WebSocket[], mouths: [] as WebSocket[], urls: [] as string[], spoken: [] as string[], flushes: 0, clears: 0, configs: [] as any[], audioBytes: 0, refuse: false, muteNext: false, close: () => {} }
  wss.on('connection', (ws, req) => {
    d.urls.push(req.url!)
    if (d.refuse) { ws.terminate(); return }
    if (req.url!.startsWith('/v2/listen')) {
      d.ears.push(ws)
      ws.on('message', (raw, binary) => { if (binary) d.audioBytes += (raw as Buffer).length; else { const m = JSON.parse(raw.toString()); if (m.type === 'Configure') d.configs.push(m) } })
      return
    }
    d.mouths.push(ws)
    let buffer = ''
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'Speak') { buffer += m.text; d.spoken.push(m.text) }
      else if (m.type === 'Flush') {
        d.flushes++
        if (d.muteNext) { d.muteNext = false; ws.terminate(); return }
        // 60 ms of sound per letter, close to real speech.
        if (buffer.trim()) ws.send(tone(buffer.length * 60 * 24))
        buffer = ''
        ws.send(JSON.stringify({ type: 'Flushed', sequence_id: d.flushes }))
      } else if (m.type === 'Clear') { d.clears++; buffer = ''; ws.send(JSON.stringify({ type: 'Cleared', sequence_id: 0 })) }
    })
  })
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r))
  d.close = () => { wss.clients.forEach(c => c.terminate()); http.close() }
  return Object.assign(d, { url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}` })
}

function tone(samples: number): Buffer {
  const b = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(i / 24000 * 2 * Math.PI * 220) * 5000 * (0.5 + 0.5 * Math.sin(i / 1500))), i * 2)
  return b
}

let turn = 0
export const hear = (ws: WebSocket, event: string, transcript: string) =>
  ws.send(JSON.stringify({ type: 'TurnInfo', event, turn_index: turn, transcript, words: [], end_of_turn_confidence: 0.9 }))
/** A caller saying one full sentence, with the events in the order the service sends them. */
export async function say(ws: WebSocket, text: string) {
  hear(ws, 'StartOfTurn', text.split(' ')[0])
  hear(ws, 'Update', text)
  hear(ws, 'EagerEndOfTurn', text)
  await sleep(20)
  hear(ws, 'EndOfTurn', text)
  turn++
}

/** Stands in for the call page: plays sound (instantly unless `slow`) and reports back. */
export async function caller(port: number, opts: { mic?: boolean; slow?: boolean } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/call`)
  const c = {
    ws, events: [] as any[], lines: new Map<number, { role: string; text: string }>(), state: '', slow: opts.slow ?? false, gen: 0, audio: 0,
    send: (m: object) => ws.send(JSON.stringify(m)),
    agent: () => [...c.lines.values()].filter(l => l.role === 'agent').map(l => l.text),
    last: () => c.agent().at(-1) ?? '',
    finishPlaying: () => c.send({ t: 'done', gen: c.gen }),
    quiet: () => until('the receptionist to finish', () => c.state === 'listening'),
  }
  const seen = new Set<number>()
  ws.on('message', (raw, binary) => {
    if (binary) {
      const gen = (raw as Buffer).readUInt32LE(0)
      c.audio += (raw as Buffer).length - 8
      c.gen = gen
      if (!seen.has(gen)) { seen.add(gen); c.send({ t: 'playing', gen }) }
      return
    }
    const m = JSON.parse(raw.toString())
    c.events.push(m)
    if (m.t === 'state') c.state = m.state
    if (m.t === 'line') c.lines.set(m.id, m)
    if (m.t === 'say_local') { c.gen = m.gen; c.send({ t: 'playing', gen: m.gen }) }
    if (m.t === 'audio_end' && !c.slow) c.send({ t: 'done', gen: m.gen })
  })
  await new Promise(r => ws.on('open', r))
  c.send({ t: 'start', mic: opts.mic ?? true })
  return c
}
