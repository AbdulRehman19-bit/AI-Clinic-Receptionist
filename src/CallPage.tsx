import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { BLANK, Call } from './call.ts'
import type { Latency, Snapshot } from './call.ts'
import { Check } from './Icons.tsx'
import { Voice } from './Voice.tsx'
import { birthDate, length, phoneNumber, seconds } from './dates.ts'

interface Status {
  speech: boolean; ai: boolean; clinic: string; receptionist: string; emergency: string; recorded: boolean; keepDays: number
  currency: string; doctors: { name: string; specialty: string; about: string; fee: number; follow_up_fee: number | null }[]; sample: { name: string; phone: string; dob: string } | null
}

const STATE_TEXT: Record<Snapshot['state'], string> = {
  idle: '', connecting: 'Connecting', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', ringing: 'Calling the front desk', staff: 'You are talking to staff', ended: 'Call ended',
}

export function CallPage() {
  const [status, setStatus] = useState<Status | null>(null)
  const [offline, setOffline] = useState(false)
  const [snap, setSnap] = useState<Snapshot>(BLANK)
  const [draft, setDraft] = useState('')
  const [ripple, setRipple] = useState(0)
  const [now, setNow] = useState(Date.now())
  const call = useRef<Call | null>(null)
  const log = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => { api<Status>('status').then(setStatus, () => setOffline(true)) }, [])
  useEffect(() => { if (status) document.title = `${status.clinic}: talk to the receptionist` }, [status])
  useEffect(() => () => call.current?.hangUp(), [])
  const live = !['idle', 'ended'].includes(snap.state)
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [live])
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }) }, [snap.lines, snap.partial, snap.next, snap.state, snap.phoneBox])

  const start = (mic: boolean, next = '') => {
    call.current?.hangUp()
    call.current = new Call(setSnap)
    void call.current.start(mic, next)
  }
  const levels = useCallback(() => call.current?.levels() ?? { mic: 0, voice: 0 }, [])
  // The button that was pressed is gone once the call begins, so move the keyboard somewhere useful.
  useEffect(() => { if (snap.startedAt) (snap.mic ? heading.current : input.current)?.focus({ preventScroll: true }) }, [snap.startedAt, snap.mic])

  // The same goes for the phone number box once the number is sent.
  const typingPhone = useRef(false)
  useEffect(() => {
    if (typingPhone.current && !snap.phoneBox && live && document.activeElement === document.body) (snap.mic ? heading.current : input.current)?.focus({ preventScroll: true })
    typingPhone.current = snap.phoneBox !== null
  }, [snap.phoneBox, snap.mic, live])

  const missing = status ? [!status.speech && 'DEEPGRAM_API_KEY', !status.ai && 'GROQ_API_KEY'].filter(Boolean) : []
  const talked = snap.startedAt ? Math.max(0, ((snap.endedAt || now) - snap.startedAt) / 1000) : 0
  const name = status?.receptionist ?? 'Receptionist'
  const emergency = snap.actions.some(a => a.title === 'Staff alerted')
  const heading1 = snap.state === 'idle' ? 'Call the clinic' : STATE_TEXT[snap.state]

  return (
    <div className={`call-page ${snap.state === 'idle' ? '' : 'in-call'}`}>
      <header className="top">
        <span className="brand">{status?.clinic ?? 'Clinic'}</span>
        <a href="/staff">Staff dashboard</a>
      </header>

      <main className="call-main">
        <section className="phone" aria-label="Phone call">
          <div className="phone-head">
            <h1 ref={heading} tabIndex={-1}><span key={heading1} className="swap">{heading1}</span></h1>
            {snap.state === 'idle'
              ? <p>{name} answers right away. Book, move or cancel a visit, or ask a question.</p>
              : <p className="timer">{length(talked)}</p>}
            {/* Listening, thinking and speaking are left out, so a screen reader does not talk over the call. */}
            <span className="hidden" role="status">{['connecting', 'ringing', 'staff', 'ended'].includes(snap.state) ? heading1 : ''}</span>
          </div>
          <Voice levels={levels} state={snap.state} ripple={ripple} />
          <div className="legend"><span className={snap.state === 'staff' ? 'person' : ''}>{snap.state === 'staff' ? 'Staff' : name}</span><span className="you">You</span></div>

          <div className="phone-foot">
            {emergency && status && <div className="urgent-call" role="alert"><strong>If anyone is in danger, call {status.emergency} now.</strong><a href={`tel:${status.emergency}`}>Call {status.emergency}</a></div>}
            {snap.notice && <p className="notice" role="alert">{snap.notice}</p>}
            {offline && <p className="notice" role="alert">The server cannot be reached. Start it and reload this page.</p>}
            {!live ? (
              <div className="row">
                <button className="call-button" disabled={!status} onPointerEnter={() => setRipple(n => n + 1)} onFocus={() => setRipple(n => n + 1)} onClick={() => start(true)}>{snap.state === 'ended' ? 'Call again' : 'Start call'}</button>
                <button className="quiet on-dark" disabled={!status} onClick={() => start(false)}>Type instead</button>
                {snap.state === 'ended' && <button className="link on-dark" onClick={() => setSnap(BLANK)}>Back to start</button>}
              </div>
            ) : (
              <div className="row">
                <button className="hang-button" onClick={() => call.current?.hangUp()}>Hang up</button>
                {snap.mic && <button className="quiet on-dark" aria-pressed={snap.muted} onClick={() => call.current?.mute(!snap.muted)}>{snap.muted ? 'Unmute' : 'Mute'}</button>}
              </div>
            )}
            {snap.latency && <ReplyTime l={snap.latency} />}
            {snap.state === 'idle' && status && (
              <p className="small">{status.recorded ? `Calls are recorded and deleted after ${status.keepDays} days. ` : ''}This is a demo, not a real clinic. In an emergency, call your local emergency number.</p>
            )}
          </div>
        </section>

        <section className="talk" aria-label="Conversation">
          {missing.length > 0 && (
            <div className="setup" role="status">
              <strong>Setup is not finished</strong>
              <p>Open the <code>.env</code> file in the project folder, add {missing.join(' and ')}, then restart the server.</p>
            </div>
          )}
          {snap.lines.length === 0 && !live ? <Ideas status={status} say={t => start(false, t)} /> : (
            <div className="log" ref={log} role="log" aria-live={snap.mic ? 'off' : 'polite'} tabIndex={0} aria-label="What was said">
              {snap.lines.map(l => l.role === 'note' ? <p key={l.id} className="log-note">{l.text}</p> : (
                <div key={l.id} className={`turn ${l.role} ${l.heard ? 'heard' : ''}`}>
                  <span className="who">{l.role === 'agent' ? name : 'You'}{l.replyMs !== undefined && <span className="ms">{seconds(l.replyMs)}</span>}</span>
                  <p>{l.role === 'agent' ? <Words text={l.text} /> : l.text}</p>
                </div>
              ))}
              {snap.partial && <div className="turn caller now"><span className="who">You</span><p>{snap.partial}</p></div>}
              {snap.next && <div className="turn caller now"><span className="who">You, after the greeting</span><p>{snap.next}</p></div>}
              {snap.state === 'thinking' && <div className="turn agent typing" aria-hidden="true"><span className="who">{name}</span><p><i /><i /><i /></p></div>}
            </div>
          )}
          {live && snap.phoneBox && <PhoneBox heard={snap.phoneBox.value} typing={() => call.current?.typing()} send={n => call.current?.sendPhone(n)} />}
          {live && (
            <form className="type" onSubmit={e => { e.preventDefault(); if (draft.trim()) { call.current?.say(draft); setDraft('') } }}>
              <input ref={input} aria-label={`Type to ${snap.state === 'staff' ? 'staff' : name}`} placeholder={snap.state === 'staff' ? 'Type to staff' : snap.mic ? 'Type here if you prefer' : `Type to ${name}`} value={draft} maxLength={500} onChange={e => setDraft(e.target.value)} />
              <button disabled={!draft.trim() || snap.state === 'connecting'}>Send</button>
            </form>
          )}
          {(snap.actions.length > 0 || snap.texts.length > 0) && (
            <div className="results">
              {snap.actions.length > 0 && (
                <div>
                  <h2>Done on this call</h2>
                  <ul className="done">{snap.actions.map((a, i) => <li key={i}><Check /><div><strong>{a.title}</strong><span>{a.detail}</span></div></li>)}</ul>
                </div>
              )}
              {snap.texts.length > 0 && (
                <div>
                  <h2>Texts to your phone</h2>
                  <ul className="texts">{snap.texts.map(t => <li key={t.id}>{t.body}{t.link && <> <a href={t.link} target="_blank" rel="noreferrer">Open link</a></>}</li>)}</ul>
                  <p className="small">In this demo, texts appear here and are not sent.</p>
                </div>
              )}
            </div>
          )}
        </section>
      </main>
    </div>
  )
}

/** Phone numbers are typed, because a single misheard digit makes them useless. */
function PhoneBox({ heard, typing, send }: { heard: string; typing: () => void; send: (digits: string) => void }) {
  const [value, setValue] = useState(phoneNumber(heard))
  const [problem, setProblem] = useState('')
  const box = useRef<HTMLInputElement>(null)
  useEffect(() => { box.current?.focus({ preventScroll: true }) }, [])
  // A number she hears later must not replace what is being typed.
  useEffect(() => { if (heard) setValue(v => v.trim() ? v : phoneNumber(heard)) }, [heard])
  const submit = () => {
    const digits = value.replace(/[^0-9]/g, '')
    if (digits.length >= 7 && digits.length <= 15) { setProblem(''); send(digits); return }
    setProblem(digits.length < 7 ? 'That number is too short. Enter at least 7 digits.' : 'That number is too long. Enter at most 15 digits.')
    box.current?.focus()
  }
  return (
    <form className="phone-box" noValidate onSubmit={e => { e.preventDefault(); submit() }}>
      <label htmlFor="phone-number">{heard ? 'Check your phone number' : 'Type your phone number'}</label>
      <div>
        <input ref={box} id="phone-number" type="tel" inputMode="tel" autoComplete="tel" maxLength={30} value={value} aria-invalid={!!problem} aria-describedby={problem ? 'phone-problem' : undefined}
          onChange={e => { setValue(e.target.value); setProblem(''); typing() }} />
        <button>Send</button>
      </div>
      {problem && <p id="phone-problem" className="error" role="alert">{problem}</p>}
    </form>
  )
}

/** Each word appears as it arrives. Words already on screen stay still. */
const Words = ({ text }: { text: string }) => <>{text.split(/(?<=\s)/).map((w, i) => <span key={i} className="word">{w}</span>)}</>

/** Where the wait before the last reply went, drawn to scale. */
function ReplyTime({ l }: { l: Latency }) {
  const parts = [['Making sure you finished', l.silence, 'a'], ['Thinking', l.thinking, 'b'], ['Voice', l.voice, 'c']] as const
  const shown = parts.filter(p => p[1] > 0)
  return (
    <div className="latency">
      <p>Last reply started {seconds(l.total)} after you stopped</p>
      <div key={`${l.total}-${l.thinking}`} className="latency-bar" aria-hidden="true">{shown.map(([n, ms, c]) => <i key={n} className={c} style={{ flexGrow: ms }} />)}</div>
      <p className="latency-key">{shown.map(([n, ms, c]) => <span key={n} className={c}>{n} {seconds(ms)}</span>)}</p>
    </div>
  )
}

const SAY = ["I'd like to see someone about my knee.", 'My son needs a vaccination on Thursday afternoon.', 'What do I need to do before a fasting blood test?', 'How much does Dr. Keller charge?', 'Can I talk to a person?']

function Ideas({ status, say }: { status: Status | null; say: (text: string) => void }) {
  if (!status) return null
  return (
    <div className="ideas">
      <h2>Things to say</h2>
      <p>Say these on a call, or choose one to try it without a microphone.</p>
      <ul className="say">{SAY.map(t => <li key={t}><button onClick={() => say(t)}>{t}</button></li>)}</ul>
      {status.sample && (
        <>
          <h2>Try it as an existing patient</h2>
          <p>Ask to move a visit or check a lab report, and give these details when asked.</p>
          <dl className="sample">
            <div><dt>Name</dt><dd>{status.sample.name}</dd></div>
            <div><dt>Phone</dt><dd>{phoneNumber(status.sample.phone)}</dd></div>
            <div><dt>Date of birth</dt><dd>{birthDate(status.sample.dob)}</dd></div>
          </dl>
        </>
      )}
      <h2>Doctors</h2>
      <ul className="doctors">{status.doctors.map(d => (
        <li key={d.name}>
          <div><strong>{d.name}</strong><span>{d.specialty}</span>{d.about && <span>{d.about}</span>}</div>
          <div className="price"><strong>{status.currency}{d.fee}</strong>{d.follow_up_fee !== null && <span>{status.currency}{d.follow_up_fee} follow-up</span>}</div>
        </li>
      ))}</ul>
    </div>
  )
}
