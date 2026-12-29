import WebSocket from 'ws'
import { config } from './config.ts'
import { tidyHeard } from './text.ts'

const headers = () => ({ Authorization: `Token ${config.deepgram.key}` })

export interface SttEvents {
  start(text: string): void
  update(text: string): void
  eager(text: string): void
  resumed(): void
  end(text: string, trailingSilenceMs: number): void
  failed(): void
}

/** Live speech-to-text that also decides when the caller has finished talking. */
export class Stt {
  private ws?: WebSocket
  private closed = false
  private tries = 0
  private waiting: Buffer[] = []
  private sentMs = 0
  private lastText = ''
  private lastTextAt = 0
  private events: SttEvents
  private keyterms: string[]
  private patient = false

  constructor(events: SttEvents, keyterms: string[]) {
    this.events = events
    this.keyterms = keyterms
    this.connect()
  }

  private thresholds() {
    return this.patient
      ? { eager_eot_threshold: 0.7, eot_threshold: 0.85, eot_timeout_ms: 5000 }
      : { eager_eot_threshold: 0.4, eot_threshold: 0.7, eot_timeout_ms: 4000 }
  }

  private connect() {
    const q = new URLSearchParams({ model: 'flux-general-en', encoding: 'linear16', sample_rate: '16000', numerals: 'true', mip_opt_out: 'true' })
    for (const [k, v] of Object.entries(this.thresholds())) {
      if (k !== 'eager_eot_threshold' || config.eagerReplies) q.set(k, String(v))
    }
    for (const k of this.keyterms) q.append('keyterm', k)
    const ws = this.ws = new WebSocket(`${config.deepgram.url}/v2/listen?${q}`, { headers: headers(), handshakeTimeout: 6000 })
    this.sentMs = 0
    ws.on('open', () => {
      for (const b of this.waiting.splice(0)) this.send(b)
    })
    ws.on('message', (raw, binary) => {
      if (binary) return
      const m = JSON.parse(raw.toString())
      if (m.type === 'Error') console.warn('[hearing]', m.code, m.description)
      if (m.type === 'ConfigureFailure') console.warn('[hearing] settings refused', m.description)
      if (m.type !== 'TurnInfo') return
      this.tries = 0
      const text = tidyHeard((m.transcript ?? '').trim())
      if (text !== this.lastText) { this.lastText = text; this.lastTextAt = Date.now() }
      if (m.event === 'StartOfTurn') this.events.start(text)
      else if (m.event === 'Update') this.events.update(text)
      else if (m.event === 'EagerEndOfTurn') this.events.eager(text)
      else if (m.event === 'TurnResumed') this.events.resumed()
      else if (m.event === 'EndOfTurn') {
        const last = m.words?.at(-1)?.end
        // Word timings are sometimes far off. The silence can't be much longer than the time since the last new word arrived.
        const silence = typeof last === 'number' ? Math.min(Math.round(this.sentMs - last * 1000), Date.now() - this.lastTextAt + 1000) : 0
        this.events.end(text, Math.min(Math.max(silence, 0), 8000))
      }
    })
    ws.on('error', e => console.warn('[hearing]', e.message))
    ws.on('close', () => {
      if (this.closed || ws !== this.ws) return
      if (++this.tries > 3) { this.closed = true; this.events.failed(); return }
      setTimeout(() => { if (!this.closed) this.connect() }, 250 * this.tries)
    })
  }

  send(pcm: Buffer) {
    if (this.closed) return
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(pcm)
      this.sentMs += pcm.length / 32
    } else {
      this.waiting.push(pcm)
      if (this.waiting.length > 60) this.waiting.shift()
    }
  }

  /** People pause while reading out numbers and spelling names, so wait longer before replying. */
  waitLonger(on: boolean) {
    if (on === this.patient) return
    this.patient = on
    if (this.ws?.readyState !== WebSocket.OPEN) return
    const { eager_eot_threshold, ...rest } = this.thresholds()
    this.ws.send(JSON.stringify({ type: 'Configure', thresholds: config.eagerReplies ? { eager_eot_threshold, ...rest } : rest }))
  }

  close() {
    this.closed = true
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'CloseStream' }))
    this.ws?.close()
  }
}

export interface TtsEvents {
  audio(gen: number, pcm: Buffer): void
  /** All audio for this reply has been sent. */
  finished(gen: number): void
  /** The service can't speak this text; use the browser's own voice instead. */
  cannotSpeak(gen: number, text: string): void
}

/** One text-to-speech connection kept open for the whole call, so replies don't wait for a handshake. */
export class Tts {
  private ws?: WebSocket
  private closed = false
  private broken = false
  private fails = 0
  private opened = false
  private gen = 0
  private clearing = false
  private clearTimer?: NodeJS.Timeout
  private flushes: boolean[] = []
  private flushTimes: number[] = []
  private queue: string[] = []
  private unspoken = ''
  private gotAudio = false
  private events: TtsEvents

  constructor(events: TtsEvents) {
    this.events = events
    if (config.deepgram.key) this.connect()
    else this.broken = true
  }

  private connect() {
    const q = new URLSearchParams({ model: config.deepgram.voice, encoding: 'linear16', sample_rate: '24000', mip_opt_out: 'true' })
    const ws = this.ws = new WebSocket(`${config.deepgram.url}/v1/speak?${q}`, { headers: headers(), handshakeTimeout: 5000 })
    this.clearing = false
    this.opened = false
    ws.on('open', () => { this.opened = true; for (const m of this.queue.splice(0)) ws.send(m) })
    ws.on('message', (raw, binary) => {
      if (ws !== this.ws) return
      if (binary) {
        if (this.clearing) return
        this.fails = 0
        this.gotAudio = true
        this.events.audio(this.gen, raw as Buffer)
        return
      }
      const m = JSON.parse(raw.toString())
      if (m.type === 'Cleared') { this.clearing = false; clearTimeout(this.clearTimer) }
      else if (m.type === 'Flushed' && !this.clearing) {
        this.unspoken = ''
        if (this.flushes.shift()) this.events.finished(this.gen)
      } else if (m.type === 'Warning' || m.type === 'Error') console.warn('[speaking]', JSON.stringify(m).slice(0, 200))
    })
    ws.on('error', e => { console.warn('[speaking]', e.message) })
    ws.on('close', () => { if (!this.closed && ws === this.ws) this.dropped() })
  }

  /** The connection ended. Idle closes are normal; one in the middle of a reply is retried, then handed to the browser voice. */
  private dropped() {
    const text = this.unspoken
    const waiting = this.flushes.length > 0 || text !== ''
    const ended = this.flushes.includes(true)
    this.queue = []
    this.flushes = []
    this.unspoken = ''
    if (waiting || !this.opened) this.fails++
    if (this.fails > 2) this.broken = true
    else this.connect()
    if (!waiting) return
    if (text && !this.gotAudio) {
      this.speak(this.gen, text)
      this.flush(this.gen, ended)
    } else if (ended) this.events.finished(this.gen)
  }

  private send(m: object) {
    const s = JSON.stringify(m)
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(s)
    else if (this.ws?.readyState === WebSocket.CONNECTING) this.queue.push(s)
  }

  speak(gen: number, text: string) {
    if (gen !== this.gen) { this.gen = gen; this.gotAudio = false; this.unspoken = ''; this.flushes = [] }
    if (this.broken) { this.events.cannotSpeak(gen, text); return }
    this.unspoken += text
    this.send({ type: 'Speak', text })
  }

  flush(gen: number, last: boolean) {
    if (gen !== this.gen) return
    if (this.broken) { if (last) this.events.finished(gen); return }
    this.flushes.push(last)
    this.flushTimes.push(Date.now())
    this.send({ type: 'Flush' })
  }

  /** The service allows 20 flushes a minute. Early ones stop at 14 so the one that ends a reply always gets through. */
  canFlushEarly() {
    this.flushTimes = this.flushTimes.filter(t => t > Date.now() - 60_000)
    return this.flushTimes.length < 14
  }

  /** Stop at once and ignore audio already on its way. */
  clear() {
    this.flushes = []
    this.unspoken = ''
    if (this.broken) return
    if (this.ws?.readyState !== WebSocket.OPEN) { this.queue = []; return }
    this.clearing = true
    this.send({ type: 'Clear' })
    clearTimeout(this.clearTimer)
    const ws = this.ws
    this.clearTimer = setTimeout(() => {
      if (!this.clearing || this.closed || ws !== this.ws) return
      ws.terminate()
    }, 1500)
  }

  close() {
    this.closed = true
    clearTimeout(this.clearTimer)
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'Close' }))
    this.ws?.close()
  }
}
