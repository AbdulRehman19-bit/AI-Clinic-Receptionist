import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { BLANK, Call } from './call.ts'
import type { Snapshot } from './call.ts'
import { Voice } from './Voice.tsx'
import { birthDate, length, phoneNumber, seconds } from './dates.ts'

interface Status {
  speech: boolean; ai: boolean; clinic: string; receptionist: string; emergency: string; recorded: boolean; keepDays: number
  currency: string; doctors: { name: string; specialty: string; fee: number; follow_up_fee: number | null }[]; sample: { name: string; phone: string; dob: string } | null
}

const STATE_TEXT: Record<Snapshot['state'], string> = {
  idle: '', connecting: 'Connecting', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', ringing: 'Calling the front desk', staff: 'You are talking to staff', ended: 'Call ended',
}

export function CallPage() {
  const [status, setStatus] = useState<Status | null>(null)
  const [offline, setOffline] = useState(false)
  const [snap, setSnap] = useState<Snapshot>(BLANK)
  const [draft, setDraft] = useState('')
  const [now, setNow] = useState(Date.now())
  const call = useRef<Call | null>(null)
  const log = useRef<HTMLDivElement>(null)

  useEffect(() => { api<Status>('status').then(setStatus, () => setOffline(true)) }, [])
  useEffect(() => { if (status) document.title = `${status.clinic}: talk to the receptionist` }, [status])
  useEffect(() => () => call.current?.hangUp(), [])
  const live = !['idle', 'ended'].includes(snap.state)
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [live])
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' }) }, [snap.lines, snap.partial])

  const start = (mic: boolean) => {
    call.current?.hangUp()
    call.current = new Call(setSnap)
    void call.current.start(mic)
  }
  const levels = useCallback(() => call.current?.levels() ?? { mic: 0, voice: 0 }, [])
  const missing = status ? [!status.speech && 'DEEPGRAM_API_KEY', !status.ai && 'GROQ_API_KEY'].filter(Boolean) : []
  const talked = snap.startedAt ? Math.max(0, ((snap.endedAt || now) - snap.startedAt) / 1000) : 0

  return (
    <div className="call-page">
      <header className="top">
        <span className="brand">{status?.clinic ?? 'Clinic'}</span>
        <a href="/staff">Staff dashboard</a>
      </header>

      <main className="call-main">
        <section className="phone" aria-label="Phone call">
          <div className="phone-head">
            {snap.state === 'idle' ? (
              <>
                <h1>Call the clinic</h1>
                <p>{status?.receptionist ?? 'The receptionist'} answers right away. Book, move or cancel a visit, or ask a question.</p>
              </>
            ) : (
              <>
                <h1 aria-live="polite">{STATE_TEXT[snap.state]}</h1>
                <p className="timer">{length(talked)}</p>
              </>
            )}
          </div>
          <Voice levels={levels} live={live} />
          <div className="legend"><span>{snap.state === 'staff' ? 'Staff' : status?.receptionist ?? 'Receptionist'}</span><span className="you">You</span></div>

          <div className="phone-foot">
            {snap.notice && <p className="notice" role="alert">{snap.notice}</p>}
            {offline && <p className="notice" role="alert">The server cannot be reached. Start it and reload this page.</p>}
            {!live ? (
              <div className="row">
                <button className="call-button" disabled={!status} onClick={() => start(true)}>{snap.state === 'ended' ? 'Call again' : 'Start call'}</button>
                <button className="quiet on-dark" disabled={!status} onClick={() => start(false)}>Type instead</button>
              </div>
            ) : (
              <div className="row">
                <button className="hang-button" onClick={() => call.current?.hangUp()}>Hang up</button>
                {snap.mic && <button className="quiet on-dark" aria-pressed={snap.muted} onClick={() => call.current?.mute(!snap.muted)}>{snap.muted ? 'Unmute' : 'Mute'}</button>}
              </div>
            )}
            {snap.latency && (
              <p className="latency">
                Last reply started {seconds(snap.latency.total)} after you stopped.
                <span> {snap.latency.silence > 0 && `Making sure you finished ${seconds(snap.latency.silence)}. `}Thinking {seconds(snap.latency.thinking)}, voice {seconds(snap.latency.voice)}.</span>
              </p>
            )}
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
          {snap.lines.length === 0 && !live ? <Ideas status={status} /> : (
            <div className="log" ref={log} role="log" aria-live="polite" tabIndex={0}>
              {snap.lines.map(l => l.role === 'note' ? <p key={l.id} className="log-note">{l.text}</p> : (
                <div key={l.id} className={`turn ${l.role}`}>
                  <span className="who">{l.role === 'agent' ? status?.receptionist : 'You'}{l.replyMs !== undefined && <span className="ms">{seconds(l.replyMs)}</span>}</span>
                  <p>{l.text}</p>
                </div>
              ))}
              {snap.partial && <div className="turn caller now"><span className="who">You</span><p>{snap.partial}</p></div>}
            </div>
          )}
          {live && (
            <form className="type" onSubmit={e => { e.preventDefault(); if (draft.trim()) { call.current?.say(draft); setDraft('') } }}>
              <input aria-label="Type to the receptionist" placeholder="Type here if you prefer" value={draft} maxLength={500} onChange={e => setDraft(e.target.value)} />
              <button disabled={!draft.trim()}>Send</button>
            </form>
          )}
          {(snap.actions.length > 0 || snap.texts.length > 0) && (
            <div className="results">
              {snap.actions.length > 0 && (
                <div>
                  <h2>Done on this call</h2>
                  <ul className="done">{snap.actions.map((a, i) => <li key={i}><strong>{a.title}</strong><span>{a.detail}</span></li>)}</ul>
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

function Ideas({ status }: { status: Status | null }) {
  if (!status) return null
  return (
    <div className="ideas">
      <h2>Things to say</h2>
      <ul className="say">
        <li>I'd like to see someone about my knee.</li>
        <li>My son needs a vaccination on Thursday afternoon.</li>
        <li>What do I need to do before a fasting blood test?</li>
        <li>How much does Dr. Keller charge?</li>
        <li>Can I talk to a person?</li>
      </ul>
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
      <ul className="doctors">{status.doctors.map(d => <li key={d.name}><strong>{d.name}</strong><span>{d.specialty}</span><span>{status.currency}{d.fee} a visit{d.follow_up_fee !== null && `, ${status.currency}${d.follow_up_fee} follow-up`}</span></li>)}</ul>
    </div>
  )
}
