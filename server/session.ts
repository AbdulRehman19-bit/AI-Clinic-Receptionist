import { randomBytes } from 'node:crypto'
import type WebSocket from 'ws'
import { all, run, settings } from './db.ts'
import { config } from './config.ts'
import { ask, llmReady, warmUp } from './llm.ts'
import type { Answer, Msg } from './llm.ts'
import { Stt, Tts } from './speech.ts'
import { Chunker, forReading } from './text.ts'
import { Recorder } from './recorder.ts'
import { emergencyLine, greeting, systemPrompt } from './prompt.ts'
import { addTask, quickAnswer, raiseEmergency, runTool, toolDefinitions } from './tools.ts'
import type { CallState } from './tools.ts'
import { releaseHolds } from './booking.ts'
import { isFarewell, isHalfAnswer } from './heard.ts'
import { Loudness, isClearWord, splitEcho } from './echo.ts'
import { isEmergency, isFiller, isListeningNoise } from './safety.ts'
import { nowLocal } from './time.ts'
import * as hub from './hub.ts'

export type State = 'listening' | 'thinking' | 'speaking' | 'ringing' | 'staff' | 'ended'

/** One answer from the receptionist, from the first AI token to the last sound the caller hears. */
interface Reply {
  gen: number
  ac: AbortController
  committed: boolean
  commit: () => void
  whenCommitted: Promise<void>
  user: string | null
  local: Msg[]
  /** Pieces drafted before we were sure the caller had finished. */
  held: string[]
  /** Sound for the first drafted phrase, made ahead of time. */
  heldAudio: Buffer[]
  voicedEarly: boolean
  spoken: string
  /** Where the current model step's words begin inside `spoken`. */
  stepStart: number
  pieces: number
  audioMs: number
  playedMs: number
  audible: boolean
  allSent: boolean
  allAudio: boolean
  lineId: number | null
  then?: () => void
  /** This is the goodbye. */
  closing?: boolean
  endOfTurn: number
  silence: number
  firstToken: number
  firstAudio: number
  timer?: NodeJS.Timeout
}

const SLOW_TOOLS = new Set(['check_availability', 'verify_patient'])
const LEAD_INS = ['Let me check.', 'One moment.', 'Let me look.']
/** How long to wait for the rest of a date or phone number. */
const HALF_ANSWER_MS = 2200
const ASKS_FOR_DETAILS = /\b(phone|number|birth|spell|digit)[^.?!]*\?\s*$/i

export class CallSession {
  readonly id = randomBytes(8).toString('hex')
  state: State = 'listening'
  caller = 'Unknown caller'
  readonly startedAt = Date.now()
  readonly mic: boolean
  private history: Msg[] = []
  private reply: Reply | null = null
  private draft: Reply | null = null
  private gen = 0
  private paused = false
  private pauseTimer?: NodeJS.Timeout
  private quietTimer?: NodeJS.Timeout
  private ringTimer?: NodeJS.Timeout
  private limitTimer: NodeJS.Timeout
  private quietCount = 0
  private failures = 0
  private leadIn = 0
  private stt?: Stt
  private tts: Tts
  private recorder: Recorder | null
  private system: string
  private staff: WebSocket | null = null
  private client: WebSocket
  private call: CallState
  /** The start of an answer that stopped partway, waiting for the rest. */
  private half = ''
  private halfTimer?: NodeJS.Timeout
  private lastSaid = ''
  private loudness = new Loudness()
  /** The microphone picks up the receptionist's own voice. */
  private echo = false
  /** When her voice was last playing, and whether the current turn began then. */
  private lastSound = 0
  private overlapping = false

  constructor(client: WebSocket, opts: { mic: boolean }) {
    this.client = client
    this.mic = opts.mic
    run('INSERT INTO calls (id, started_at, channel) VALUES (?, ?, ?)', this.id, nowLocal(), opts.mic ? 'voice' : 'typed')
    this.call = {
      id: this.id, turn: 0, lastCallerText: '', answering: '', said: [], form: {}, asking: null, check: {}, checkFrom: 0, pending: null, verified: new Set(), failedChecks: 0, actions: [], emergency: false,
      staffOnline: () => hub.staffAvailable(),
      onAction: card => {
        this.send({ t: 'action', ...card })
        const p = all('SELECT p.name FROM calls c JOIN patients p ON p.id = c.patient_id WHERE c.id = ?', this.id)[0]
        if (p) this.caller = p.name
        hub.changed()
      },
      onAlert: () => hub.alert({ kind: 'emergency', callId: this.id, text: this.call.lastCallerText }),
    }
    this.system = systemPrompt(hub.staffAvailable())
    this.recorder = opts.mic && settings().record_calls === 'yes' ? new Recorder() : null
    this.tts = new Tts({
      audio: (gen, pcm) => this.onAudio(gen, pcm),
      finished: gen => this.onAllAudio(gen),
      cannotSpeak: (gen, text) => {
        const r = this.reply
        // A draft can't be voiced ahead by the browser; forget it was tried and speak normally later.
        if (this.draft?.gen === gen) { this.draft.voicedEarly = false; return }
        if (r?.gen !== gen) return
        r.audioMs += text.length * 65
        this.send({ t: 'say_local', gen, text })
      },
    })
    if (opts.mic && config.deepgram.key) {
      const names = all('SELECT name FROM doctors WHERE active = 1').map(d => d.name.replace(/^Dr\.?\s*/, ''))
      this.stt = new Stt({
        start: t => this.onSpeechStart(t),
        update: t => this.onSpeech(t),
        eager: t => this.onProbablyFinished(t),
        resumed: () => this.dropDraft(),
        end: (t, silence) => this.onVoiceTurn(t, silence),
        failed: () => this.send({ t: 'notice', text: "I can't hear you at the moment. You can type instead." }),
      }, [...names, settings().clinic_name])
    }
    this.limitTimer = this.startLimit()
    this.send({ t: 'ready', callId: this.id })
    this.sayFixed(greeting(this.recorder !== null))
    hub.changed()
  }

  /** Keeps a forgotten tab from using up the speech credit. */
  private startLimit(): NodeJS.Timeout {
    return setTimeout(() => {
      if (this.busyWithPerson()) this.limitTimer = this.startLimit()
      else this.sayFixed("I'm sorry, we've reached the time limit for this call. Please call again if you need anything else. Goodbye.", () => this.end())
    }, config.maxCallMinutes * 60_000)
  }

  // ---- To the browser

  private send(m: object) {
    if (this.client.readyState === 1) this.client.send(JSON.stringify(m))
  }
  private sendAudio(gen: number, rate: number, pcm: Buffer) {
    if (this.client.readyState !== 1) return
    const head = Buffer.alloc(8)
    head.writeUInt32LE(gen, 0)
    head.writeUInt32LE(rate, 4)
    this.client.send(Buffer.concat([head, pcm]))
  }
  private setState(s: State) {
    if (this.state === s || this.state === 'ended') return
    this.state = s
    this.send({ t: 'state', state: s })
    hub.changed()
  }
  private addLine(role: string, words: string): number {
    const text = forReading(words)
    const id = Number(run('INSERT INTO call_lines (call_id, role, text, at_ms) VALUES (?, ?, ?, ?)', this.id, role, text, Date.now() - this.startedAt).lastInsertRowid)
    this.send({ t: 'line', id, role, text })
    hub.line(this.id, { id, role, text })
    return id
  }
  private changeLine(id: number, words: string) {
    const text = forReading(words)
    run('UPDATE call_lines SET text = ? WHERE id = ?', text, id)
    this.send({ t: 'line', id, role: 'agent', text })
    hub.line(this.id, { id, role: 'agent', text })
  }

  // ---- From the browser

  onMicAudio(pcm: Buffer) {
    if (this.state === 'ended') return
    this.stt?.send(pcm)
    this.loudness.add(pcm)
    if (this.reply?.audible && !this.paused) this.lastSound = Date.now()
    this.recorder?.caller(pcm)
    if (this.state === 'staff' && this.staff) hub.sendAudioTo(this.staff, 16000, pcm)
  }

  onClientMessage(m: any) {
    if (this.state === 'ended') return
    const r = this.reply
    if (m.t === 'text' && typeof m.text === 'string' && m.text.trim()) this.onCallerTurn(m.text.trim().slice(0, 500), 0)
    else if (m.t === 'hangup') this.end()
    else if (r && m.gen === r.gen) {
      if (m.t === 'playing') this.onPlaying(r)
      else if (m.t === 'pos' && Number.isFinite(m.ms)) r.playedMs = m.ms
      else if (m.t === 'done' && r.allAudio) this.onHeard(r)
    }
  }

  // ---- The caller speaks

  private busyWithPerson() { return this.state === 'staff' || this.state === 'ringing' || this.state === 'ended' }

  /**
   * What the caller said, without the receptionist's own voice in it.
   * Returns null while it could still be only her voice, or something quiet in the background.
   */
  private callersWords(text: string, finished: boolean): string | null {
    const audible = !!this.reply?.audible
    // Her voice can start just after a turn did.
    this.overlapping ||= audible
    if (!this.overlapping) return text
    const { matched, total, rest } = splitEcho(text, `${this.lastSaid} ${this.playedSoFar()}`)
    if (matched >= (this.call.turn ? 4 : 2)) this.echo = true
    // Callers don't recite the greeting, so even a word or two of it is an echo.
    if (matched && matched === total && !this.call.turn) { this.echo ||= finished; return null }
    const few = text.trim().split(/\s+/).length < 3 && !isClearWord(text)
    if (few && audible && !finished && (this.echo || !this.call.turn)) return null
    if (!this.echo) {
      if (matched && matched === total && !finished) return null
      return audible && this.loudness.isBackground() ? null : text
    }
    if (!rest.trim()) return null
    // A word or two left over is usually her voice misheard, unless it is plainly an answer.
    if (rest.trim().split(/\s+/).length < 3 && (!isClearWord(rest) || /^\d/.test(rest.trim())) && (audible || !finished)) return null
    return audible && this.loudness.isBackground() ? null : rest
  }

  /** The part of the current reply that has come out of the speaker, and a little more to allow for timing. */
  private playedSoFar(): string {
    const r = this.reply
    if (!r?.audible) return ''
    const share = r.allAudio && r.audioMs ? r.playedMs / r.audioMs : r.playedMs * 0.017 / Math.max(1, r.spoken.length)
    return r.spoken.slice(0, Math.round(r.spoken.length * share) + 30)
  }

  /** The speech service says the turn is over. */
  private onVoiceTurn(heard: string, silence: number) {
    const text = this.callersWords(heard, true)
    if (text !== null && !this.reply?.audible) this.loudness.learn()
    this.overlapping = false
    if (text !== null) { this.onCallerTurn(text, silence); return }
    this.dropDraft()
    this.send({ t: 'partial', text: '' })
    this.unpause()
    this.waitForCaller()
  }

  private onSpeechStart(heard: string) {
    if (this.busyWithPerson()) return
    this.overlapping = !!this.reply?.audible || Date.now() - this.lastSound < 1000
    const text = this.callersWords(heard, false)
    if (text === null) return
    clearTimeout(this.quietTimer)
    clearTimeout(this.halfTimer)
    warmUp()
    if (this.reply?.audible && !this.paused) {
      // Go silent straight away, then decide whether this is an interruption or just "mm-hm".
      this.paused = true
      this.send({ t: 'pause' })
      this.pauseTimer = setTimeout(() => this.unpause(), 1500)
    }
    this.onSpeech(heard)
  }

  private onSpeech(heard: string) {
    if (this.busyWithPerson()) return
    const text = this.callersWords(heard, false)
    if (text === null) return
    this.send({ t: 'partial', text })
    // One stray word only pauses her. It takes a clear one, or a few, to make her stop.
    const cuts = !!this.reply && !this.isPolite(text) && (!this.reply.audible || isClearWord(text) || text.trim().split(/\s+/).length > 2)
    if (cuts && process.env.TIMING) console.log(`          [${this.id.slice(0, 4)} cut by "${text}", heard "${heard}", echo ${this.echo}, ${this.loudness.describe()}]`)
    if (cuts) this.interrupt()
  }

  /** Words that don't ask her to stop: "mm-hm", or "thank you, bye" over her own goodbye. */
  private isPolite(text: string) { return isListeningNoise(text) || (!!this.reply?.closing && isFarewell(text)) }

  private unpause() {
    clearTimeout(this.pauseTimer)
    if (!this.paused) return
    this.paused = false
    this.send({ t: 'resume' })
  }

  /** The caller has probably finished: start the answer quietly so it's ready the moment we're sure. */
  private onProbablyFinished(heard: string) {
    const own = this.callersWords(heard, false)
    if (own === null) return
    const text = this.withHalf(own)
    if (this.busyWithPerson() || this.reply || isFiller(text) || isEmergency(text) || isHalfAnswer(text, this.lastSaid)) return
    if (this.draft?.user === text) return
    this.dropDraft()
    this.draft = this.newReply(text)
    void this.think(this.draft)
  }

  private dropDraft() {
    this.draft?.ac.abort()
    if (this.draft?.voicedEarly) this.tts.clear()
    this.draft = null
  }

  private withHalf(text: string) { return this.half ? `${this.half.replace(/[.,!?]+$/, '')} ${isFiller(text) ? '' : text}`.trim() : text }

  private onCallerTurn(heard: string, silence: number, complete = false) {
    if (this.state === 'ended') return
    clearTimeout(this.halfTimer)
    const text = this.withHalf(heard)
    this.half = ''
    if (!complete && !this.reply && !this.busyWithPerson() && isHalfAnswer(text, this.lastSaid)) {
      this.dropDraft()
      this.half = text
      this.send({ t: 'partial', text })
      this.halfTimer = setTimeout(() => this.onCallerTurn('', silence + HALF_ANSWER_MS, true), HALF_ANSWER_MS)
      return
    }
    const at = Date.now()
    this.send({ t: 'partial', text: '' })
    if (this.busyWithPerson()) {
      if (!isFiller(text)) this.addLine('caller', text)
      return
    }
    if (this.reply && this.isPolite(text)) { this.unpause(); return }
    if (isFiller(text)) { this.dropDraft(); this.waitForCaller(); return }
    if (this.reply) this.interrupt()
    clearTimeout(this.quietTimer)
    this.quietCount = 0
    this.call.turn++
    this.call.lastCallerText = text
    this.call.said.push(text)
    this.addLine('caller', text)

    if (isEmergency(text) && !this.call.emergency) {
      this.dropDraft()
      raiseEmergency(this.call, text)
      this.history.push({ role: 'user', content: text })
      this.sayFixed(emergencyLine(), undefined, at, silence)
      return
    }
    let r = this.draft
    this.draft = null
    if (r && (r.user !== text || r.ac.signal.aborted)) {
      r.ac.abort()
      if (r.voicedEarly) this.tts.clear()
      r = null
    }
    const started = r !== null
    r ??= this.newReply(text)
    r.endOfTurn = at
    r.silence = silence
    this.reply = r
    this.setState('thinking')
    r.committed = true
    r.commit()
    for (const piece of r.held.splice(0)) this.speak(r, piece)
    for (const pcm of r.heldAudio.splice(0)) this.onAudio(r.gen, pcm)
    if (!started) void this.think(r)
  }

  // ---- The receptionist answers

  private newReply(user: string | null): Reply {
    let commit = () => {}
    const whenCommitted = new Promise<void>(res => { commit = res })
    return {
      gen: ++this.gen, ac: new AbortController(), committed: false, commit, whenCommitted, user,
      local: user === null ? [] : [{ role: 'user', content: user }],
      held: [], heldAudio: [], voicedEarly: false, spoken: '', stepStart: 0, pieces: 0, audioMs: 0, playedMs: 0, audible: false, allSent: false, allAudio: false,
      lineId: null, endOfTurn: 0, silence: 0, firstToken: 0, firstAudio: 0,
    }
  }

  private async think(r: Reply) {
    const stopped = () => r.ac.signal.aborted
    try {
      if (!llmReady()) throw new Error('No AI model key is set')
      for (let step = 0; step < 6; step++) {
        r.stepStart = r.spoken.length + r.held.join('').length
        let chunker = new Chunker(t => this.speak(r, t))
        // A draft is written before its turn is counted.
        const quick = step === 0 && r.user !== null ? quickAnswer(r.user, this.call, this.call.turn + (r.committed ? 0 : 1)) : null
        const out: Answer = quick ? {
          text: '', provider: 'code',
          toolCalls: [{ id: `quick_${this.call.turn}_${r.gen}`, type: 'function', function: { name: quick.name, arguments: JSON.stringify(quick.args) } }],
        } : await ask({
          system: this.system, messages: [...this.history, ...r.local], tools: toolDefinitions, signal: r.ac.signal,
          onText: d => { if (!stopped()) { r.firstToken ||= Date.now(); chunker.push(d) } },
          onRestart: () => {
            if (r.spoken.length + r.held.join('').length > r.stepStart) return false
            chunker = new Chunker(t => this.speak(r, t))
            return true
          },
        })
        if (stopped()) return
        chunker.end()
        r.local.push({ role: 'assistant', content: out.text, from: out.provider, ...(out.toolCalls.length ? { tool_calls: out.toolCalls } : {}) })
        if (!out.toolCalls.length) break
        // Tools change real records, so they wait until the caller has definitely finished. Looking at the calendar changes nothing.
        if (!out.toolCalls.every(c => c.function.name === 'check_availability')) await r.whenCommitted
        if (stopped()) return
        let last = false
        for (const call of out.toolCalls) {
          this.call.answering = r.user ?? ''
          const { result, say, then } = runTool(call.function.name, call.function.arguments, this.call)
          r.local.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
          if (say) {
            r.stepStart = r.spoken.length
            this.speak(r, r.spoken && !/\s$/.test(r.spoken) ? ` ${say}` : say)
            r.local.push({ role: 'assistant', content: say })
            last = true
          }
          if (then === 'transfer') r.then = () => this.ring()
          if (then === 'end') {
            if (!r.spoken) this.speak(r, 'Thank you for calling. Goodbye.')
            r.then = () => this.end()
            r.closing = true
            last = true
          }
        }
        if (last) break
        // The model has to speak next, which takes a moment, so fill the silence.
        if (!r.spoken && !r.held.length && out.toolCalls.some(c => SLOW_TOOLS.has(c.function.name))) this.speak(r, `${LEAD_INS[this.leadIn++ % LEAD_INS.length]} `)
      }
      await r.whenCommitted
      if (stopped()) return
      this.failures = 0
      if (!r.spoken.trim()) this.speak(r, "Sorry, I didn't catch that. Could you say it again?")
      this.finishSpeaking(r)
    } catch (e) {
      if (stopped()) return
      console.warn(`[call ${this.id}]`, (e as Error).message)
      await r.whenCommitted
      if (stopped()) return
      this.recover(r)
    }
  }

  /** The AI model failed on every provider. Tell the truth, and never leave the caller in silence. */
  private recover(r: Reply) {
    this.failures++
    if (this.failures < 2) this.speak(r, 'Sorry, I had a problem there. Could you say that again?')
    else if (hub.staffAvailable()) {
      this.speak(r, "I'm sorry, I'm having a technical problem. I'll connect you to someone now. Please hold.")
      r.then = () => this.ring()
    } else {
      addTask(this.call, 'callback', this.caller, this.phoneOf(), 'The assistant had a technical problem and could not finish this call.', true)
      this.speak(r, `I'm sorry, I'm having a technical problem. Please call the front desk on ${settings().phone.split('').join(' ')}. Goodbye.`)
      r.then = () => this.end()
    }
    this.finishSpeaking(r)
  }

  private phoneOf(): string {
    return all('SELECT p.phone FROM calls c JOIN patients p ON p.id = c.patient_id WHERE c.id = ?', this.id)[0]?.phone ?? ''
  }

  private speak(r: Reply, text: string) {
    if (r.ac.signal.aborted) return
    r.firstToken ||= Date.now()
    if (!r.committed) {
      r.held.push(text)
      // Voice the first phrase now, silently. If the caller carries on, it is thrown away.
      if (r.held.length === 1 && this.tts.canFlushEarly()) {
        r.voicedEarly = true
        this.tts.speak(r.gen, text)
        this.tts.flush(r.gen, false)
      }
      return
    }
    r.spoken += text
    if (r.lineId === null) r.lineId = this.addLine('agent', r.spoken.trim())
    else this.changeLine(r.lineId, r.spoken.trim())
    if (r.pieces++ > 0) { this.tts.speak(r.gen, text); return }
    if (r.voicedEarly) return
    this.tts.speak(r.gen, text)
    // Flush the first piece so sound starts now instead of when the reply is complete.
    if (this.tts.canFlushEarly()) this.tts.flush(r.gen, false)
  }

  private finishSpeaking(r: Reply) {
    r.allSent = true
    this.tts.flush(r.gen, true)
  }

  /** Speaks a sentence that doesn't come from the AI model. */
  private sayFixed(text: string, then?: () => void, endOfTurn = 0, silence = 0) {
    if (this.state === 'ended') return
    this.dropDraft()
    if (this.reply) this.interrupt()
    const r = this.newReply(null)
    r.committed = true
    r.then = then
    r.endOfTurn = endOfTurn
    r.silence = silence
    r.local.push({ role: 'assistant', content: text })
    this.reply = r
    this.speak(r, text)
    this.finishSpeaking(r)
  }

  private onAudio(gen: number, pcm: Buffer) {
    if (this.draft?.gen === gen) { this.draft.heldAudio.push(pcm); this.draft.firstAudio ||= Date.now(); return }
    const r = this.reply
    if (!r || r.gen !== gen) return
    r.firstAudio ||= Date.now()
    r.audioMs += pcm.length / 48
    this.sendAudio(gen, 24000, pcm)
    this.recorder?.clinic(pcm, 24000)
  }

  private onAllAudio(gen: number) {
    const r = this.reply
    if (!r || r.gen !== gen || !r.allSent) return
    r.allAudio = true
    this.send({ t: 'audio_end', gen })
    // If the browser never reports back, for example in a sleeping tab, carry on anyway.
    r.timer = setTimeout(() => this.onHeard(r), Math.max(0, r.audioMs - r.playedMs) + 4000)
  }

  private onPlaying(r: Reply) {
    if (r.audible) return
    r.audible = true
    this.setState('speaking')
    if (!r.endOfTurn || r.lineId === null) return
    const ms = Date.now() - r.endOfTurn
    run('UPDATE call_lines SET reply_ms = ? WHERE id = ?', ms + r.silence, r.lineId)
    this.send({
      t: 'latency', total: ms + r.silence, silence: r.silence,
      thinking: r.firstToken ? Math.max(0, r.firstToken - r.endOfTurn) : 0,
      voice: r.firstAudio ? Math.max(0, r.firstAudio - Math.max(r.firstToken, r.endOfTurn)) : 0,
    })
  }

  /** The caller has heard the whole reply. */
  private onHeard(r: Reply) {
    if (this.reply !== r) return
    clearTimeout(r.timer)
    this.history.push(...r.local)
    if (this.call.pending) this.call.pending.heard = true
    this.reply = null
    this.unpause()
    this.lastSaid = r.spoken
    if (r.then) { r.then(); return }
    this.stt?.waitLonger(ASKS_FOR_DETAILS.test(r.spoken))
    this.setState('listening')
    this.waitForCaller()
  }

  /** Stop talking and remember only what the caller actually heard. */
  private interrupt() {
    const r = this.reply
    if (!r) return
    r.ac.abort()
    clearTimeout(r.timer)
    clearTimeout(this.pauseTimer)
    this.paused = false
    this.reply = null
    this.lastSaid = r.spoken
    this.tts.clear()
    this.recorder?.cut()
    this.send({ t: 'clear' })

    const share = r.allAudio && r.audioMs ? r.playedMs / r.audioMs : r.playedMs * 0.015 / Math.max(1, r.spoken.length)
    let heardTo = Math.min(r.spoken.length, Math.round(r.spoken.length * share))
    if (heardTo < r.spoken.length) heardTo = Math.max(0, r.spoken.lastIndexOf(' ', heardTo))
    const heard = r.spoken.slice(0, heardTo).trim()
    const cutOff = heardTo < r.spoken.trimEnd().length
    // People often say "yes" just before the end, which is fine. Agreeing after a few words is not.
    if (this.call.pending && heardTo >= r.spoken.length * 0.7) this.call.pending.heard = true
    if (r.lineId !== null && cutOff) this.changeLine(r.lineId, heard ? `${heard}...` : '(interrupted)')

    const answered = new Set(r.local.flatMap(m => m.role === 'tool' ? [m.tool_call_id] : []))
    const kept: Msg[] = []
    for (const m of r.local) {
      if (m.role !== 'assistant') kept.push(m)
      else if (m.tool_calls?.every(c => answered.has(c.id))) kept.push(m)
    }
    const lastWords = r.spoken.slice(r.stepStart, heardTo).trim()
    if (lastWords) kept.push({ role: 'assistant', content: cutOff ? `${lastWords}...` : lastWords })
    this.history.push(...kept)
    this.setState('listening')
    // A goodbye or a transfer that was talked over is off; the model hears what the caller said instead.
  }

  private waitForCaller() {
    clearTimeout(this.quietTimer)
    if (this.reply || this.busyWithPerson()) return
    this.quietTimer = setTimeout(() => {
      if (this.reply || this.draft || this.busyWithPerson()) return
      if (++this.quietCount === 1) this.sayFixed('Are you still there?')
      else this.sayFixed("I can't hear anything, so I'll hang up now. Please call again. Goodbye.", () => this.end())
    }, this.mic ? config.silenceMs : config.silenceMs * 5)
  }

  // ---- A person takes the call

  private ring() {
    if (!hub.staffAvailable()) { this.nobodyFree(); return }
    this.setState('ringing')
    hub.alert({ kind: 'waiting', callId: this.id, text: this.caller })
    this.ringTimer = setTimeout(() => this.nobodyFree(), config.ringMs)
  }

  private nobodyFree() {
    clearTimeout(this.ringTimer)
    this.setState('listening')
    this.sayFixed("I'm sorry, nobody is free right now. I can take a message and have someone call you back. What is your name?")
  }

  /** A staff member joins, either because the caller asked or because they chose to step in. */
  join(staff: WebSocket, name: string): boolean {
    if (this.state === 'ended' || this.staff) return false
    clearTimeout(this.ringTimer)
    clearTimeout(this.quietTimer)
    this.dropDraft()
    if (this.reply) this.interrupt()
    this.staff = staff
    this.setState('staff')
    this.addLine('note', `${name} joined the call`)
    this.call.actions.push(`Spoke to ${name}`)
    return true
  }

  onStaffAudio(staff: WebSocket, pcm: Buffer) {
    if (staff !== this.staff || this.state !== 'staff') return
    this.sendAudio(0, 16000, pcm)
    this.recorder?.clinic(pcm, 16000)
  }

  leave(staff: WebSocket) {
    if (staff !== this.staff) return
    this.staff = null
    if (this.state !== 'staff') return
    this.addLine('note', 'The assistant is back on the call')
    this.history.push({ role: 'user', content: '(A staff member just spoke with the caller and left the call.)' })
    this.setState('listening')
    this.sayFixed('This is the automated receptionist again. Is there anything else you need?')
  }

  // ---- The end

  end() {
    clearTimeout(this.halfTimer)
    if (this.state === 'ended') return
    for (const t of [this.limitTimer, this.quietTimer, this.pauseTimer, this.ringTimer, this.reply?.timer]) clearTimeout(t)
    this.dropDraft()
    if (this.reply) this.interrupt()
    this.setState('ended')
    if (this.staff) hub.tell(this.staff, { t: 'call_ended', callId: this.id })
    this.staff = null
    this.stt?.close()
    this.tts.close()
    releaseHolds(this.id)
    const seconds = Math.round((Date.now() - this.startedAt) / 1000)
    const outcome = this.outcome()
    run('UPDATE calls SET seconds = ?, outcome = ?, summary = ? WHERE id = ?', seconds, outcome, this.plainSummary(), this.id)
    this.send({ t: 'end', actions: this.call.actions })
    hub.remove(this)
    void this.afterwards()
  }

  private outcome(): string {
    const a = this.call.actions
    if (this.call.emergency) return 'emergency'
    for (const [word, name] of [['Booked', 'booked'], ['Moved', 'moved'], ['Cancelled', 'cancelled'], ['Spoke to', 'transferred'], ['Joined', 'waiting list'], ['Requested', 'refill'], ['Left', 'message']]) {
      if (a.some(x => x.startsWith(word))) return name
    }
    return this.call.turn ? 'question' : 'no answer'
  }

  private plainSummary = () => this.call.actions.length ? `${this.call.actions.join('. ')}.` : this.call.turn ? 'Asked a question. No changes were made.' : 'The caller did not speak.'

  private async afterwards() {
    try {
      if (await this.recorder?.save(this.id)) run('UPDATE calls SET recording = 1 WHERE id = ?', this.id)
    } catch (e) { console.warn('[recording]', (e as Error).message) }
    this.recorder = null
    hub.changed()
    if (this.call.turn < 2 || !llmReady()) return
    const talk = all('SELECT role, text FROM call_lines WHERE call_id = ? ORDER BY id', this.id).map(l => `${l.role}: ${l.text}`).join('\n')
    try {
      const { text } = await ask({
        system: 'You write notes for clinic staff. Summarise this phone call in one or two plain sentences: why the person called and what happened. State only facts from the transcript and the list of actions. No headings.',
        messages: [{ role: 'user', content: `Actions the system carried out: ${this.call.actions.join('; ') || 'none'}\n\nTranscript:\n${talk}` }],
        signal: AbortSignal.timeout(15_000),
      })
      if (text.trim()) run('UPDATE calls SET summary = ? WHERE id = ?', text.trim().slice(0, 600), this.id)
      hub.changed()
    } catch { /* The plain summary is already saved. */ }
  }
}
