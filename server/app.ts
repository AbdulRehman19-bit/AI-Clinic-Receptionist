import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { WebSocketServer } from 'ws'
import { config } from './config.ts'
import { seed } from './seed.ts'
import { syncAdmin, whoIs } from './auth.ts'
import { deleteOldCalls, handleApi, sameOrigin } from './api.ts'
import { runSchedule } from './booking.ts'
import { all, run } from './db.ts'
import { CallSession } from './session.ts'
import * as hub from './hub.ts'

type Pages = (req: IncomingMessage, res: ServerResponse) => void

export function createApp(getPages: () => Pages): Server {
  seed()
  syncAdmin()
  // Calls cut off by a restart can't be resumed.
  for (const c of all('SELECT id FROM calls WHERE seconds IS NULL')) run(`UPDATE calls SET seconds = 0, outcome = 'cut off', summary = 'The server restarted during this call.' WHERE id = ?`, c.id)

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'same-origin')
    if (url.pathname.startsWith('/api/')) void handleApi(req, res, url)
    else getPages()(req, res)
  })

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    if (pathname !== '/ws/call' && pathname !== '/ws/desk') return
    const me = pathname === '/ws/desk' ? whoIs(req) : undefined
    if (!sameOrigin(req) || (pathname === '/ws/desk' && !me)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {})
      if (me) { hub.addDesk(ws, me.name, () => !!whoIs(req)); return }
      let call: CallSession | null = null
      ws.on('message', (raw, binary) => {
        if (binary) { call?.onMicAudio(raw as Buffer); return }
        let m: any
        try { m = JSON.parse(raw.toString()) } catch { return }
        if (m.t === 'start' && !call) {
          if (hub.calls.size >= config.maxLiveCalls) { ws.send(JSON.stringify({ t: 'busy' })); ws.close(); return }
          call = new CallSession(ws, { mic: m.mic === true })
          hub.add(call)
        } else call?.onClientMessage(m)
      })
      ws.on('close', () => call?.end())
    })
  })

  runSchedule()
  void deleteOldCalls()
  const every = [
    setInterval(() => { try { runSchedule() } catch (e) { console.error('[schedule]', e) } }, 60_000),
    setInterval(() => void deleteOldCalls(), 6 * 3600_000),
  ]
  server.on('close', () => every.forEach(clearInterval))
  return server
}
