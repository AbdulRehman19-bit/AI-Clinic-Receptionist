import { Phone } from './audio.ts'

export type CallState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'ringing' | 'staff' | 'ended'
export interface Line { id: number; role: 'caller' | 'agent' | 'note'; text: string; replyMs?: number; heard?: boolean }
export interface Text { id: number; body: string; link: string | null; kind: string }
export interface Latency { total: number; silence: number; thinking: number; voice: number }
export interface Snapshot {
  state: CallState; mic: boolean; muted: boolean; lines: Line[]; partial: string; actions: { title: string; detail: string }[]; texts: Text[]
  latency: Latency | null; notice: string; startedAt: number; endedAt: number
  /** Chosen before the call, said once the greeting is over. */
  next: string
}
export const BLANK: Snapshot = { state: 'idle', mic: false, muted: false, lines: [], partial: '', actions: [], texts: [], latency: null, notice: '', startedAt: 0, endedAt: 0, next: '' }

/** One call from the caller's side: the connection, the sound, and what the page shows. */
export class Call {
  private ws?: WebSocket
  private phone?: Phone
  private snap: Snapshot = { ...BLANK }
  private show: (s: Snapshot) => void
  private callId = ''
  private localGen = 0
  private localLeft = 0
  private localEnding = false
  private over = false
  private greeted = false
  private heardAt = 0

  constructor(show: (s: Snapshot) => void) { this.show = show }

  private set(p: Partial<Snapshot>) {
    this.snap = { ...this.snap, ...p }
    this.show(this.snap)
  }

  async start(useMic: boolean, next = '') {
    this.set({ ...BLANK, state: 'connecting', next })
    this.phone = new Phone()
    try {
      await this.phone.start(e => {
        this.send(e)
      })
    } catch {
      this.fail('This browser cannot play the call. Try a current version of Chrome, Edge, Firefox or Safari.')
      return
    }
    if (useMic) {
      try {
        await this.phone.openMic(pcm => { if (this.ws?.readyState === 1) this.ws.send(pcm) },
          () => { if (!this.over) this.set({ notice: 'Your microphone was disconnected. You can type instead, or reconnect it and call again.' }) })
      } catch (e) {
        const name = (e as Error).name
        this.fail(name === 'NotAllowedError' ? 'The microphone is blocked. Allow it in the address bar and call again, or type instead.'
          : name === 'NotFoundError' ? 'No microphone was found. Connect one and call again, or type instead.' : 'The microphone could not be opened. Close other apps that use it, or type instead.')
        return
      }
    }
    if (this.over) return
    const ws = this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/call`)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => this.send({ t: 'start', mic: useMic })
    ws.onmessage = e => { if (typeof e.data === 'string') this.onMessage(JSON.parse(e.data)); else this.phone?.play(e.data) }
    ws.onclose = () => { if (!this.over) this.fail(this.snap.startedAt ? 'The connection was lost.' : 'The receptionist could not be reached. Is the server running?') }
    this.set({ mic: useMic })
  }

  private onMessage(m: any) {
    switch (m.t) {
      case 'ready': this.callId = m.callId; this.set({ state: 'listening', startedAt: Date.now() }); break
      case 'busy': this.fail('All lines are busy. Try again in a few minutes.'); break
      case 'state': this.phone?.hold(m.state === 'ringing'); if (m.state !== 'ended') this.set({ state: m.state })
        if (m.state === 'speaking') this.greeted = true
        if (m.state === 'listening' && this.greeted && this.snap.next) this.say(this.snap.next)
        break
      case 'partial': if (m.text) this.heardAt = Date.now(); this.set({ partial: m.text }); break
      case 'line': {
        const old = this.snap.lines.findIndex(l => l.id === m.id)
        // Already on screen while it was being heard, so it should not arrive a second time.
        const line = { id: m.id, role: m.role, text: m.text, ...(old < 0 && m.role === 'caller' && { heard: Date.now() - this.heardAt < 6000 }) }
        if (m.role === 'caller') this.heardAt = 0
        this.set({ lines: old < 0 ? [...this.snap.lines, line] : this.snap.lines.map((l, i) => i === old ? { ...l, ...line } : l) })
        break
      }
      case 'latency': {
        const last = this.snap.lines.findLastIndex(l => l.role === 'agent')
        this.set({ latency: m, lines: this.snap.lines.map((l, i) => i === last ? { ...l, replyMs: m.total } : l) })
        break
      }
      case 'action': this.set({ actions: [...this.snap.actions, { title: m.title, detail: m.detail }] }); setTimeout(() => void this.loadTexts(), 150); break
      case 'notice': this.set({ notice: m.text }); break
      case 'pause': this.phone?.tell('pause'); if (this.localLeft) speechSynthesis.pause(); break
      case 'resume': this.phone?.tell('resume'); if (this.localLeft) speechSynthesis.resume(); break
      case 'clear': this.phone?.tell('clear'); this.stopLocal(); break
      case 'audio_end':
        if (m.gen === this.localGen) { this.localEnding = true; this.localDone() }
        else this.phone?.tell('end', m.gen)
        break
      case 'say_local': this.sayLocal(m.gen, m.text); break
      case 'end': this.finish(); break
    }
  }

  /** Backup when the speech service is down: the voice built into the browser. */
  private sayLocal(gen: number, text: string) {
    if (!('speechSynthesis' in window)) { this.localGen = gen; this.send({ t: 'playing', gen }); return }
    if (gen !== this.localGen) { this.localGen = gen; this.localLeft = 0; this.localEnding = false }
    const u = new SpeechSynthesisUtterance(text)
    u.lang = 'en-US'
    this.localLeft++
    u.onstart = () => this.send({ t: 'playing', gen })
    u.onend = u.onerror = () => { if (gen === this.localGen && this.localLeft) { this.localLeft--; this.localDone() } }
    speechSynthesis.speak(u)
  }
  private localDone() {
    if (!this.localEnding || this.localLeft) return
    this.localEnding = false
    this.send({ t: 'done', gen: this.localGen })
  }
  private stopLocal() {
    this.localLeft = 0
    this.localEnding = false
    if ('speechSynthesis' in window) { speechSynthesis.resume(); speechSynthesis.cancel() }
  }

  private async loadTexts() {
    try {
      const r = await fetch(`/api/calls/${this.callId}/messages`)
      if (r.ok && !this.over) this.set({ texts: await r.json() })
    } catch { /* The next action tries again. */ }
  }

  private send(m: object) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)) }
  say(text: string) { this.set({ next: '' }); this.send({ t: 'text', text }) }
  mute(on: boolean) { this.phone?.mute(on); this.set({ muted: on }) }
  levels() { return this.phone?.levels() ?? { mic: 0, voice: 0 } }

  hangUp() { this.send({ t: 'hangup' }); this.finish() }
  private fail(notice: string) { this.finish(); this.set({ notice, state: this.snap.startedAt ? 'ended' : 'idle' }) }
  private finish() {
    if (this.over) return
    this.over = true
    this.stopLocal()
    this.phone?.close()
    this.ws?.close()
    this.set({ state: 'ended', partial: '', next: '', endedAt: Date.now() })
  }
}
