import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { Phone } from '../audio.ts'
import { length } from '../dates.ts'
import { Today } from './Today.tsx'
import { Calls } from './Calls.tsx'
import { Todo } from './Todo.tsx'
import { Messages, Reports } from './Records.tsx'
import { Doctors, Settings } from './Setup.tsx'
import { Toast } from './Toast.tsx'

export interface Me { name: string; role: 'manager' | 'staff' }
export interface LiveCall { id: string; state: string; caller: string; startedAt: number; mic: boolean }
interface Alert { kind: 'emergency' | 'waiting'; callId: string; text: string }

const TABS = ['Today', 'Calls', 'To do', 'Messages', 'Reports', 'Doctors', 'Settings'] as const
type Tab = typeof TABS[number]
const slug = (t: string) => t.toLowerCase().replace(' ', '-')
const fromUrl = (): Tab => TABS.find(t => slug(t) === location.pathname.split('/')[2]) ?? 'Today'

export default function Staff() {
  const [me, setMe] = useState<Me | null | undefined>(undefined)
  const load = useCallback(() => api<Me>('me').then(setMe, () => setMe(null)), [])
  useEffect(() => {
    void load()
    const out = () => setMe(null)
    window.addEventListener('signed-out', out)
    return () => window.removeEventListener('signed-out', out)
  }, [load])
  useEffect(() => { document.title = 'Staff dashboard' }, [])
  if (me === undefined) return null
  return me ? <Desk me={me} signOut={() => api('logout', 'POST', {}).finally(() => setMe(null))} /> : <SignIn done={load} />
}

function SignIn({ done }: { done: () => void }) {
  const [error, setError] = useState('')
  return (
    <main className="sign-in">
      <h1>Staff sign in</h1>
      <form onSubmit={e => {
        e.preventDefault()
        const f = new FormData(e.currentTarget)
        api('login', 'POST', { username: f.get('username'), password: f.get('password') }).then(done, x => setError(x.message))
      }}>
        <label>Username<input name="username" autoComplete="username" required autoFocus /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="main">Sign in</button>
      </form>
      <p className="small">The username and password are in the project's <code>.env</code> file.</p>
      <a href="/">Back to the call page</a>
    </main>
  )
}

function Desk({ me, signOut }: { me: Me; signOut: () => void }) {
  const [tab, setTab] = useState<Tab>(fromUrl)
  const [live, setLive] = useState<LiveCall[]>([])
  const [liveLines, setLiveLines] = useState<Record<string, { id: number; role: string; text: string }[]>>({})
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [available, setAvailable] = useState(false)
  const [mine, setMine] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const [online, setOnline] = useState(false)
  const [error, setError] = useState('')
  const [openTasks, setOpenTasks] = useState(0)
  const [now, setNow] = useState(Date.now())
  const ws = useRef<WebSocket | null>(null)
  const phone = useRef<Phone | null>(null)
  const wantAvailable = useRef(false)

  const send = (m: object) => { if (ws.current?.readyState === 1) ws.current.send(JSON.stringify(m)) }
  const stopTalking = useCallback(() => { phone.current?.close(); phone.current = null; setMine(null) }, [])

  useEffect(() => {
    let closed = false
    let retry = 0
    const connect = () => {
      const s = ws.current = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/desk`)
      s.binaryType = 'arraybuffer'
      s.onopen = () => { setOnline(true); setVersion(v => v + 1); if (wantAvailable.current) s.send(JSON.stringify({ t: 'available', on: true })) }
      s.onmessage = e => {
        if (typeof e.data !== 'string') { phone.current?.play(e.data); return }
        const m = JSON.parse(e.data)
        if (m.t === 'live') {
          setLive(m.calls)
          setVersion(v => v + 1)
          setAlerts(a => a.filter(x => x.kind === 'emergency' || m.calls.some((c: LiveCall) => c.id === x.callId && c.state === 'ringing')))
        } else if (m.t === 'line') {
          setLiveLines(l => {
            const old = l[m.callId] ?? []
            const i = old.findIndex(x => x.id === m.line.id)
            return { ...l, [m.callId]: i < 0 ? [...old, m.line] : old.map((x, k) => k === i ? m.line : x) }
          })
        } else if (m.t === 'alert') {
          setAlerts(a => [...a.filter(x => x.callId !== m.callId || x.kind !== m.kind), m])
          chime()
        } else if (m.t === 'joined') setMine(m.callId)
        else if (m.t === 'join_failed') { setError('That call has ended or someone else has joined.'); stopTalking() }
        else if (m.t === 'call_ended') stopTalking()
      }
      s.onclose = () => {
        if (closed) return
        setOnline(false)
        stopTalking()
        void api('me').catch(e => { if (e.status === 401) window.dispatchEvent(new Event('signed-out')) })
        retry = window.setTimeout(connect, 1500)
      }
    }
    connect()
    return () => { closed = true; clearTimeout(retry); ws.current?.close(); phone.current?.close(); phone.current = null }
  }, [stopTalking])

  useEffect(() => { api<any[]>('tasks').then(t => setOpenTasks(t.filter(x => x.status === 'open').length), () => {}) }, [version])
  useEffect(() => {
    if (!live.length) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [live.length])
  useEffect(() => {
    const back = () => setTab(fromUrl())
    window.addEventListener('popstate', back)
    return () => window.removeEventListener('popstate', back)
  }, [])
  const go = (t: Tab) => { history.pushState(null, '', t === 'Today' ? '/staff' : `/staff/${slug(t)}`); setTab(t) }

  const join = async (id: string) => {
    setError('')
    const p = phone.current = new Phone()
    try {
      await p.start(() => {})
      await p.openMic(pcm => { if (ws.current?.readyState === 1) ws.current.send(pcm) })
      send({ t: 'join', callId: id })
    } catch {
      stopTalking()
      setError('Your microphone could not be opened, so you were not connected. Allow it and try again.')
    }
  }

  return (
    <div className="desk">
      <header className="desk-top">
        <strong className="brand">Front desk</strong>
        <Tabs tab={tab} go={go} openTasks={openTasks} />
        <div className="desk-me">
          <label className="switch"><input type="checkbox" role="switch" checked={available} onChange={e => { wantAvailable.current = e.target.checked; setAvailable(e.target.checked); send({ t: 'available', on: e.target.checked }) }} /><span>Take calls</span></label>
          <button className="quiet" onClick={signOut}>Sign out</button>
        </div>
      </header>

      {!online && <p className="bar warn" role="status">Reconnecting to the server.</p>}
      {error && <p className="bar warn" role="alert">{error} <button className="link" onClick={() => setError('')}>Dismiss</button></p>}
      {alerts.filter(a => !live.some(c => c.id === a.callId)).map(a => (
        <div key={`${a.kind}${a.callId}`} className={`bar ${a.kind}`} role="alert">
          <span><strong>Possible emergency on a call that has ended.</strong> "{a.text}"</span>
          <button className="link" onClick={() => setAlerts(x => x.filter(y => y !== a))}>Dismiss</button>
        </div>
      ))}

      {live.map(c => {
        const urgent = alerts.find(a => a.callId === c.id && a.kind === 'emergency')
        return (
        <section key={c.id} className={`live ${urgent ? 'emergency' : c.state === 'ringing' ? 'waiting' : ''}`} role={urgent || c.state === 'ringing' ? 'alert' : undefined} aria-label={`Live call, ${c.caller}`}>
          <div>
            <strong className="live-name">{c.caller}</strong>
            <span>{c.state === 'staff' ? (mine === c.id ? 'You are on this call' : 'Talking to staff') : c.state === 'ringing' ? 'Waiting for a person' : 'Talking to the assistant'}, {length((now - c.startedAt) / 1000)}</span>
          </div>
          <p>{urgent ? <><strong>Possible emergency.</strong> "{urgent.text}"</> : liveLines[c.id]?.at(-1)?.text ?? ''}</p>
          <div className="row">
            {mine === c.id ? (
              <><button className="quiet" onClick={() => { send({ t: 'leave' }); stopTalking() }}>Hand back to assistant</button><button className="danger" onClick={() => { send({ t: 'hangup' }); stopTalking() }}>End call</button></>
            ) : c.state !== 'staff' && !mine && <button className="main" onClick={() => join(c.id)}>Join call</button>}
          </div>
        </section>
        )
      })}

      <main className="desk-main" key={tab}>
        {tab === 'Today' && <Today version={version} />}
        {tab === 'Calls' && <Calls version={version} />}
        {tab === 'To do' && <Todo version={version} />}
        {tab === 'Messages' && <Messages version={version} />}
        {tab === 'Reports' && <Reports version={version} />}
        {tab === 'Doctors' && <Doctors />}
        {tab === 'Settings' && <Settings me={me} />}
      </main>
      <Toast />
    </div>
  )
}

/** The marker slides to the open section. */
function Tabs({ tab, go, openTasks }: { tab: Tab; go: (t: Tab) => void; openTasks: number }) {
  const nav = useRef<HTMLElement>(null)
  const [mark, setMark] = useState<{ x: number; w: number } | null>(null)
  useLayoutEffect(() => {
    const place = () => {
      const b = nav.current?.querySelector<HTMLElement>('[aria-current]')
      if (b) setMark({ x: b.offsetLeft, w: b.offsetWidth })
    }
    place()
    const watch = new ResizeObserver(place)
    nav.current?.querySelectorAll('button').forEach(b => watch.observe(b))
    return () => watch.disconnect()
  }, [tab, openTasks])
  useEffect(() => {
    const n = nav.current, b = n?.querySelector<HTMLElement>('[aria-current]')
    if (n && b) n.scrollTo({ left: b.offsetLeft - (n.clientWidth - b.offsetWidth) / 2 })
  }, [tab])
  return (
    <nav aria-label="Sections" ref={nav}>
      {mark && <i className="tab-mark" aria-hidden="true" style={{ transform: `translateX(${mark.x}px)`, width: mark.w }} />}
      {TABS.map(t => <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => go(t)}>{t}{t === 'To do' && openTasks > 0 && <span key={openTasks} className="count" aria-label={`, ${openTasks} open`}>{openTasks}</span>}</button>)}
    </nav>
  )
}

function chime() {
  try {
    const ctx = new AudioContext()
    for (const [f, at] of [[660, 0], [880, 0.18], [660, 0.36]]) {
      const o = ctx.createOscillator()
      const g = ctx.createGain()
      o.frequency.value = f
      g.gain.setValueAtTime(0.12, ctx.currentTime + at)
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.3)
      o.connect(g).connect(ctx.destination)
      o.start(ctx.currentTime + at)
      o.stop(ctx.currentTime + at + 0.32)
    }
    setTimeout(() => void ctx.close(), 1000)
  } catch { /* The alert is on screen too. */ }
}
