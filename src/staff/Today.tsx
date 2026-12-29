import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { addDays, birthDate, clockTime, longDate, mins, phoneNumber, when } from '../dates.ts'
import { useData } from './useData.ts'
import { Dialog } from './Dialog.tsx'
import { toast } from './Toast.tsx'

export interface Doctor {
  id: number; name: string; specialty: string; sees: string; fee: number; follow_up_fee: number | null; about: string; slot_minutes: number; active: boolean
  hours: { weekday: number; start: string; end: string }[]; leave: { from_date: string; to_date: string }[]
}
interface Visit {
  id: number; ref: string; start: string; end: string; reason: string; status: 'booked' | 'completed' | 'no_show' | 'cancelled'; confirmed: number; source: string
  doctor_id: number; doctor: string; patient: string; phone: string; dob: string
}
const PX = 1.5
const STATUS = { booked: 'Booked', completed: 'Seen', no_show: 'Did not come', cancelled: 'Cancelled' }
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

export function Today({ version }: { version: number }) {
  const [{ date, way }, setDay] = useState(() => ({ date: localToday(), way: '' }))
  const setDate = (d: string) => setDay(old => ({ date: d, way: d === old.date ? old.way : d > old.date ? 'later' : 'earlier' }))
  const [clock, setClock] = useState(() => new Date())
  useEffect(() => { const t = setInterval(() => setClock(new Date()), 30_000); return () => clearInterval(t) }, [])
  const { data: visits, error, reload } = useData<Visit[]>(`appointments?from=${date}&to=${date}`, version)
  const { data: doctors } = useData<Doctor[]>('doctors')
  const [open, setOpen] = useState<Visit | null>(null)
  const [adding, setAdding] = useState(false)
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
  const active = visits?.filter(v => v.status !== 'cancelled') ?? []
  const working = doctors?.filter(d => active.some(v => v.doctor_id === d.id) || (d.active && d.hours.some(h => h.weekday === weekday) && !d.leave.some(l => date >= l.from_date && date <= l.to_date))) ?? []
  const edges = [...working.flatMap(d => d.hours.filter(h => h.weekday === weekday).flatMap(h => [mins(h.start), mins(h.end)])), ...active.flatMap(v => [mins(v.start.slice(11)), mins(v.end.slice(11))])]
  const from = Math.floor(Math.min(...edges, 540) / 60) * 60
  const to = Math.ceil(Math.max(...edges, 1020) / 60) * 60
  const nowAt = date === localToday() ? clock.getHours() * 60 + clock.getMinutes() : -1
  const hours = Array.from({ length: (to - from) / 60 + 1 }, (_, i) => from + i * 60)

  return (
    <>
      <div className="page-head">
        <h1 key={date} className={`day-title ${way}`}>{longDate(date)}</h1>
        <div className="row">
          <button className="quiet" onClick={() => setDate(addDays(date, -1))} aria-label="Previous day">Back</button>
          <button className="quiet" onClick={() => setDate(localToday())} disabled={date === localToday()}>Today</button>
          <button className="quiet" onClick={() => setDate(addDays(date, 1))} aria-label="Next day">Next</button>
          <input type="date" aria-label="Go to date" value={date} onChange={e => e.target.value && setDate(e.target.value)} />
          <button className="main" onClick={() => setAdding(true)}>New visit</button>
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {doctors && (visits || working.length > 0) && (working.length === 0 ? <p className="empty">No doctors work on this day.</p> : (
        <div className="day-scroll">
          <div key={date} className={`day ${way}`} style={{ gridTemplateColumns: `4.5rem repeat(${working.length}, minmax(11rem, 1fr))` }}>
            <div />
            {working.map(d => <div key={d.id} className="day-doctor"><strong>{d.name}</strong><span>{d.specialty}, {visits ? `${active.filter(v => v.doctor_id === d.id).length} visits` : 'loading'}</span></div>)}
            <div className="day-hours" style={{ height: (to - from) * PX }}>{hours.filter(h => nowAt < 0 || Math.abs(h - nowAt) > 14).map(h => <span key={h} style={{ top: (h - from) * PX }}>{clockTime(`${String(h / 60).padStart(2, '0')}:00`).replace(':00', '')}</span>)}{nowAt >= from && nowAt <= to && <span className="now-time" style={{ top: (nowAt - from) * PX }}>{clockTime(`${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`).replace(/ [AP]M/, '')}</span>}</div>
            {working.map(d => (
              <div key={d.id} className="day-column" style={{ height: (to - from) * PX, backgroundSize: `100% ${60 * PX}px` }}>
                {d.hours.filter(h => h.weekday === weekday).map(h => <div key={h.start} className="open-hours" style={{ top: (mins(h.start) - from) * PX, height: (mins(h.end) - mins(h.start)) * PX }} />)}
                {active.filter(v => v.doctor_id === d.id).map((v, i) => (
                  <button key={v.id} className={`visit ${v.status}`} style={{ animationDelay: `${Math.min(i, 8) * 35}ms`, top: (mins(v.start.slice(11)) - from) * PX, height: (mins(v.end.slice(11)) - mins(v.start.slice(11))) * PX - 2 }} onClick={() => setOpen(v)}
                    aria-label={`${clockTime(v.start.slice(11))}, ${v.patient}, ${v.reason}, ${STATUS[v.status]}`}>
                    <strong>{clockTime(v.start.slice(11)).replace(/ [AP]M/, '')} {v.patient}</strong><span>{v.status === 'no_show' ? 'Did not come' : v.reason}</span>
                  </button>
                ))}
                {nowAt >= from && nowAt <= to && <div className="now-line" style={{ top: (nowAt - from) * PX }} aria-hidden="true" />}
              </div>
            ))}
          </div>
        </div>
      ))}
      {open && <VisitDialog visit={open} close={() => setOpen(null)} done={() => { setOpen(null); void reload() }} />}
      {adding && doctors && <NewVisit doctors={doctors.filter(d => d.active)} date={date} close={() => setAdding(false)} done={() => { setAdding(false); void reload() }} />}
    </>
  )
}

function VisitDialog({ visit: v, close, done }: { visit: Visit; close: () => void; done: () => void }) {
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'' | 'move' | 'cancel'>('')
  const [date, setDate] = useState(v.start.slice(0, 10))
  const [start, setStart] = useState('')
  const change = (body: object, said: string) => api(`appointments/${v.id}`, 'PATCH', body).then(() => { toast(said); done() }, e => setError(e.message))
  const started = v.start <= `${localToday()}T${new Date().toTimeString().slice(0, 5)}`
  return (
    <Dialog title={v.patient} close={close}>
      <dl className="facts">
        <div><dt>Visit</dt><dd>{v.doctor}, {when(v.start)}</dd></div>
        <div><dt>Reason</dt><dd>{v.reason}</dd></div>
        <div><dt>Status</dt><dd>{STATUS[v.status]}{v.confirmed && v.status === 'booked' ? ', confirmed by patient' : ''}</dd></div>
        <div><dt>Phone</dt><dd>{phoneNumber(v.phone)}</dd></div>
        <div><dt>Date of birth</dt><dd>{birthDate(v.dob)}</dd></div>
        <div><dt>Reference</dt><dd>{v.ref}</dd></div>
        <div><dt>Booked through</dt><dd>{v.source === 'phone' ? 'Voice assistant' : v.source === 'sample' ? 'Sample data' : v.source}</dd></div>
      </dl>
      {error && <p className="error" role="alert">{error}</p>}
      {mode === 'move' ? (
        <>
          <TimePicker doctor={v.doctor_id} date={date} setDate={setDate} start={start} setStart={setStart} />
          <div className="row"><button className="main" disabled={!start} onClick={() => change({ start: `${date}T${start}` }, 'Visit moved')}>Move visit</button><button className="quiet" onClick={() => setMode('')}>Keep as it is</button></div>
        </>
      ) : mode === 'cancel' ? (
        <div className="row"><button className="danger" onClick={() => change({ status: 'cancelled' }, 'Visit cancelled')}>Yes, cancel this visit</button><button className="quiet" onClick={() => setMode('')}>Keep it</button></div>
      ) : (
        <div className="row">
          {started && v.status !== 'completed' && <button className="main" onClick={() => change({ status: 'completed' }, 'Marked as seen')}>Mark as seen</button>}
          {started && v.status !== 'no_show' && <button className="quiet" onClick={() => change({ status: 'no_show' }, 'Marked as did not come')}>Did not come</button>}
          {v.status === 'booked' && <><button className="quiet" onClick={() => setMode('move')}>Move</button><button className="quiet" onClick={() => setMode('cancel')}>Cancel visit</button></>}
        </div>
      )}
    </Dialog>
  )
}

function TimePicker({ doctor, date, setDate, start, setStart }: { doctor: number; date: string; setDate: (d: string) => void; start: string; setStart: (s: string) => void }) {
  const { data: free, error } = useData<string[]>(`doctors/${doctor}/free?date=${date}`)
  useEffect(() => { setStart('') }, [doctor, date, setStart])
  return (
    <>
      <label>Date<input type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)} /></label>
      <fieldset className="times"><legend>Free times</legend>
        {error && <p className="error">{error}</p>}
        {free?.length === 0 && <p>Nothing free on this day.</p>}
        {free?.map(t => <label key={t}><input type="radio" name="time" checked={start === t} onChange={() => setStart(t)} /><span>{clockTime(t)}</span></label>)}
      </fieldset>
    </>
  )
}

function NewVisit({ doctors, date: first, close, done }: { doctors: Doctor[]; date: string; close: () => void; done: () => void }) {
  const [doctor, setDoctor] = useState(doctors[0]?.id ?? 0)
  const [date, setDate] = useState(first)
  const [start, setStart] = useState('')
  const [error, setError] = useState('')
  return (
    <Dialog title="New visit" close={close}>
      <form className="form" onSubmit={e => {
        e.preventDefault()
        const f = new FormData(e.currentTarget)
        api('appointments', 'POST', { doctor_id: doctor, start: `${date}T${start}`, name: f.get('name'), phone: f.get('phone'), dob: f.get('dob'), reason: f.get('reason') }).then(() => { toast('Visit booked'); done() }, x => setError(x.message))
      }}>
        <label>Doctor<select value={doctor} onChange={e => setDoctor(Number(e.target.value))}>{doctors.map(d => <option key={d.id} value={d.id}>{d.name}, {d.specialty}</option>)}</select></label>
        <TimePicker doctor={doctor} date={date} setDate={setDate} start={start} setStart={setStart} />
        <label>Patient name<input name="name" required maxLength={100} /></label>
        <label>Phone<input name="phone" type="tel" required /></label>
        <label>Date of birth<input name="dob" type="date" required /></label>
        <label>Reason<input name="reason" required maxLength={200} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="main" disabled={!start}>Book visit</button>
      </form>
    </Dialog>
  )
}
