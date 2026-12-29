import type WebSocket from 'ws'
import type { CallSession } from './session.ts'

// Everything live: the calls in progress and the dashboards watching them.
export const calls = new Map<string, CallSession>()
interface Desk { ws: WebSocket; name: string; available: boolean; callId: string | null }
const desks = new Map<WebSocket, Desk>()

export const tell = (ws: WebSocket, m: object) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)) }
const tellAll = (m: object) => { for (const d of desks.values()) tell(d.ws, m) }

export const staffAvailable = () => [...desks.values()].some(d => d.available && !d.callId)

export function sendAudioTo(ws: WebSocket, rate: number, pcm: Buffer) {
  if (ws.readyState !== 1) return
  const head = Buffer.alloc(8)
  head.writeUInt32LE(rate, 4)
  ws.send(Buffer.concat([head, pcm]))
}

let queued = false
/** Tells dashboards to refresh, at most ten times a second. */
export function changed() {
  if (queued) return
  queued = true
  setTimeout(() => {
    queued = false
    tellAll({ t: 'live', calls: [...calls.values()].map(c => ({ id: c.id, state: c.state, caller: c.caller, startedAt: c.startedAt, mic: c.mic })) })
  }, 100).unref()
}
export const alert = (a: { kind: 'emergency' | 'waiting'; callId: string; text: string }) => tellAll({ t: 'alert', ...a })
export const line = (callId: string, l: object) => tellAll({ t: 'line', callId, line: l })

export function add(c: CallSession) { calls.set(c.id, c); changed() }
export function remove(c: CallSession) {
  calls.delete(c.id)
  for (const d of desks.values()) if (d.callId === c.id) d.callId = null
  changed()
}

export function addDesk(ws: WebSocket, name: string, stillSignedIn: () => boolean) {
  const desk: Desk = { ws, name, available: false, callId: null }
  desks.set(ws, desk)
  changed()
  ws.on('message', (raw, binary) => {
    if (binary) {
      if (desk.callId) calls.get(desk.callId)?.onStaffAudio(ws, raw as Buffer)
      return
    }
    let m: any
    try { m = JSON.parse(raw.toString()) } catch { return }
    if (!stillSignedIn()) { ws.close(4001, 'signed out'); return }
    if (m.t === 'available') { desk.available = m.on === true; changed() }
    else if (m.t === 'join' && !desk.callId) {
      const c = calls.get(m.callId)
      if (c?.join(ws, name)) { desk.callId = c.id; tell(ws, { t: 'joined', callId: c.id }) }
      else tell(ws, { t: 'join_failed' })
    } else if (m.t === 'leave' && desk.callId) {
      const id = desk.callId
      desk.callId = null
      calls.get(id)?.leave(ws)
      tell(ws, { t: 'call_ended', callId: id })
    } else if (m.t === 'hangup' && desk.callId) calls.get(desk.callId)?.end()
  })
  ws.on('close', () => {
    desks.delete(ws)
    if (desk.callId) calls.get(desk.callId)?.leave(ws)
    changed()
  })
}
