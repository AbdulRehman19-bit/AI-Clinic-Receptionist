import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { useData } from './useData.ts'
import { Dialog } from './Dialog.tsx'
import { toast } from './Toast.tsx'
import type { Doctor } from './Today.tsx'
import type { Me } from './Staff.tsx'
import { clockTime, shortDate, when } from '../dates.ts'

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const ORDER = [1, 2, 3, 4, 5, 6, 0]
const NEW: Omit<Doctor, 'id'> = { name: '', specialty: '', sees: '', fee: 0, follow_up_fee: null, about: '', slot_minutes: 20, active: true, hours: ORDER.slice(0, 5).map(weekday => ({ weekday, start: '09:00', end: '17:00' })), leave: [] }

/** Days with the same hours are grouped: "Mon to Fri 10 AM to 1 PM, 2 PM to 6 PM". */
function weekOf(hours: Doctor['hours']): string {
  const groups: { days: number[]; text: string }[] = []
  ORDER.forEach((w, i) => {
    const text = hours.filter(h => h.weekday === w).map(h => `${clockTime(h.start)} to ${clockTime(h.end)}`.replace(/:00/g, '')).join(', ')
    if (!text) return
    const same = groups.find(g => g.text === text)
    if (same) same.days.push(i); else groups.push({ days: [i], text })
  })
  const name = (i: number) => DAYS[ORDER[i]].slice(0, 3)
  return groups.map(({ days, text }) => {
    const run = days.length > 2 && days.at(-1)! - days[0] === days.length - 1
    return `${run ? `${name(days[0])} to ${name(days.at(-1)!)}` : days.map(name).join(', ')}: ${text}`
  }).join('; ') || 'No working hours'
}

export function Doctors() {
  const { data, error, reload } = useData<Doctor[]>('doctors')
  const [edit, setEdit] = useState<Doctor | Omit<Doctor, 'id'> | null>(null)
  return (
    <>
      <div className="page-head"><h1>Doctors</h1><button className="main" onClick={() => setEdit(NEW)}>Add doctor</button></div>
      <p>The assistant uses these details from the next call on.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <ul className="tasks">
        {data?.map(d => (
          <li key={d.id}>
            <div><strong>{d.name}{!d.active && ' (not taking visits)'}</strong><span>{d.specialty}, {d.slot_minutes} minutes, fee {d.fee}{d.follow_up_fee !== null && `, follow-up ${d.follow_up_fee}`}</span>
              {d.about && <p>{d.about}</p>}
              <p>{weekOf(d.hours)}</p>
              {d.leave.length > 0 && <p>Away {d.leave.map(l => `${shortDate(l.from_date)} to ${shortDate(l.to_date)}`).join('; ')}</p>}</div>
            <button className="quiet" onClick={() => setEdit(d)}>Edit</button>
          </li>
        ))}
      </ul>
      {edit && <DoctorDialog start={edit} close={() => setEdit(null)} done={() => { setEdit(null); void reload() }} />}
    </>
  )
}

function DoctorDialog({ start, close, done }: { start: Doctor | Omit<Doctor, 'id'>; close: () => void; done: () => void }) {
  const [d, setD] = useState(start)
  const [error, setError] = useState('')
  const set = (p: Partial<Doctor>) => setD(x => ({ ...x, ...p }))
  const save = () => {
    const { name, specialty, sees, fee, follow_up_fee, about, slot_minutes, active, hours, leave } = d
    const body = { name, specialty, sees, fee, follow_up_fee, about, slot_minutes, active, hours, leave }
    api('id' in start ? `doctors/${start.id}` : 'doctors', 'id' in start ? 'PUT' : 'POST', body).then(() => { toast('Saved. Used from the next call.'); done() }, e => setError(e.message))
  }
  return (
    <Dialog title={'id' in start ? start.name : 'Add doctor'} close={close}>
      <form className="form" onSubmit={e => { e.preventDefault(); save() }}>
        <label>Name<input value={d.name} required maxLength={100} placeholder="Dr. First Last" onChange={e => set({ name: e.target.value })} /></label>
        <label>Specialty<input value={d.specialty} required maxLength={100} onChange={e => set({ specialty: e.target.value })} /></label>
        <label>What they see<textarea rows={2} value={d.sees} maxLength={500} onChange={e => set({ sees: e.target.value })} /></label>
        <label>About the doctor<textarea rows={2} value={d.about} maxLength={300} placeholder="Experience and languages" onChange={e => set({ about: e.target.value })} /></label>
        <div className="two">
          <label>Fee<input type="number" min={0} value={d.fee} onChange={e => set({ fee: e.target.valueAsNumber || 0 })} /></label>
          <label>Follow-up fee (optional)<input type="number" min={0} value={d.follow_up_fee ?? ''} onChange={e => set({ follow_up_fee: Number.isNaN(e.target.valueAsNumber) ? null : e.target.valueAsNumber })} /></label>
          <label>Minutes per visit<input type="number" min={5} max={240} step={5} value={d.slot_minutes} onChange={e => set({ slot_minutes: e.target.valueAsNumber || 0 })} /></label>
        </div>
        <fieldset><legend>Working hours</legend>
          {ORDER.map(w => (
            <div key={w} className="hours-day"><span>{DAYS[w]}</span>
              <div>
                {d.hours.map((h, i) => h.weekday === w && (
                  <div key={i} className="hours-row">
                    <input type="time" required aria-label={`${DAYS[w]} from`} value={h.start} onChange={e => set({ hours: d.hours.map((x, k) => k === i ? { ...x, start: e.target.value } : x) })} />
                    <span>to</span>
                    <input type="time" required aria-label={`${DAYS[w]} until`} value={h.end} onChange={e => set({ hours: d.hours.map((x, k) => k === i ? { ...x, end: e.target.value } : x) })} />
                    <button type="button" className="link" onClick={() => set({ hours: d.hours.filter((_, k) => k !== i) })}>Remove</button>
                  </div>
                ))}
                <button type="button" className="link" onClick={() => set({ hours: [...d.hours, { weekday: w, start: '09:00', end: '13:00' }] })}>Add hours</button>
              </div>
            </div>
          ))}
        </fieldset>
        <fieldset><legend>Leave</legend>
          {d.leave.map((l, i) => (
            <div key={i} className="hours-row">
              <input type="date" required aria-label="First day away" value={l.from_date} onChange={e => set({ leave: d.leave.map((x, k) => k === i ? { ...x, from_date: e.target.value } : x) })} />
              <span>to</span>
              <input type="date" required aria-label="Last day away" value={l.to_date} onChange={e => set({ leave: d.leave.map((x, k) => k === i ? { ...x, to_date: e.target.value } : x) })} />
              <button type="button" className="link" onClick={() => set({ leave: d.leave.filter((_, k) => k !== i) })}>Remove</button>
            </div>
          ))}
          <button type="button" className="link" onClick={() => set({ leave: [...d.leave, { from_date: '', to_date: '' }] })}>Add leave</button>
        </fieldset>
        <label className="check"><input type="checkbox" checked={d.active} onChange={e => set({ active: e.target.checked })} />Taking visits</label>
        <p className="small">Visits already booked stay in place when hours or leave change.</p>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="main">Save</button>
      </form>
    </Dialog>
  )
}

const FIELDS: [string, string][] = [['clinic_name', 'Clinic name'], ['receptionist_name', 'Assistant name'], ['address', 'Address'], ['phone', 'Phone'], ['emergency_number', 'Emergency number'], ['currency', 'Currency sign'], ['keep_days', 'Delete calls after (days)']]

export function Settings({ me }: { me: Me }) {
  const { data } = useData<{ settings: Record<string, string>; answers: { topic: string; answer: string }[] }>('settings')
  const [s, setS] = useState<Record<string, string> | null>(null)
  const [answers, setAnswers] = useState<{ topic: string; answer: string }[]>([])
  const [note, setNote] = useState<{ text: string } | null>(null)
  useEffect(() => { if (data) { setS(data.settings); setAnswers(data.answers.map(({ topic, answer }) => ({ topic, answer }))) } }, [data])
  if (!s) return null
  return (
    <>
      <div className="page-head"><h1>Settings</h1></div>
      <form className="form settings" onSubmit={e => { e.preventDefault(); api('settings', 'PUT', { settings: s, answers }).then(() => { setNote(null); toast('Saved. Used from the next call.') }, x => setNote({ text: x.message })) }}>
        <h2>Clinic</h2>
        <div className="two">{FIELDS.map(([k, label]) => <label key={k}>{label}<input value={s[k] ?? ''} onChange={e => { setNote(null); setS({ ...s, [k]: e.target.value }) }} /></label>)}</div>
        <label className="check"><input type="checkbox" checked={s.record_calls === 'yes'} onChange={e => setS({ ...s, record_calls: e.target.checked ? 'yes' : 'no' })} />Record calls and tell callers so</label>
        <h2>Answers the assistant can give</h2>
        <p>It answers clinic questions only from this list. Anything else becomes a message for staff.</p>
        {answers.map((a, i) => (
          <div key={i} className="answer">
            <label>Topic<input value={a.topic} onChange={e => setAnswers(answers.map((x, k) => k === i ? { ...x, topic: e.target.value } : x))} /></label>
            <label>Answer<textarea rows={2} value={a.answer} onChange={e => setAnswers(answers.map((x, k) => k === i ? { ...x, answer: e.target.value } : x))} /></label>
            <button type="button" className="link" onClick={() => setAnswers(answers.filter((_, k) => k !== i))}>Remove</button>
          </div>
        ))}
        <button type="button" className="quiet" onClick={() => setAnswers([...answers, { topic: '', answer: '' }])}>Add an answer</button>
        {note && <p className="error" role="alert">{note.text}</p>}
        <button className="main">Save settings</button>
      </form>
      {me.role === 'manager' && <Manager />}
    </>
  )
}

function Manager() {
  const { data: staff, reload } = useData<{ id: number; username: string; name: string; role: string }[]>('staff')
  const { data: log } = useData<{ id: number; staff_name: string; action: string; at: string }[]>('audit')
  const [error, setError] = useState('')
  return (
    <>
      <h2>Staff accounts</h2>
      <ul className="tasks">{staff?.map(p => <li key={p.id}><div><strong>{p.name}</strong><span>{p.username}, {p.role}</span></div>{p.role !== 'manager' && <button className="quiet" onClick={() => api(`staff/${p.id}`, 'DELETE').then(reload, e => setError(e.message))}>Remove access</button>}</li>)}</ul>
      <form className="inline-form" onSubmit={e => {
        e.preventDefault()
        const form = e.currentTarget
        const f = new FormData(form)
        api('staff', 'POST', { name: f.get('name'), username: f.get('username'), password: f.get('password') }).then(() => { form.reset(); setError(''); toast('Person added'); void reload() }, x => setError(x.message))
      }}>
        <label>Name<input name="name" required /></label><label>Username<input name="username" required autoComplete="off" /></label>
        <label>Password<input name="password" type="password" required minLength={10} autoComplete="new-password" /></label>
        <button className="quiet">Add person</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      <details><summary>Activity log</summary>
        <div className="table-scroll"><table><thead><tr><th>Time</th><th>Who</th><th>What</th></tr></thead><tbody>{log?.map(l => <tr key={l.id}><td className="nowrap">{when(l.at)}</td><td>{l.staff_name}</td><td>{l.action}</td></tr>)}</tbody></table></div>
      </details>
    </>
  )
}
