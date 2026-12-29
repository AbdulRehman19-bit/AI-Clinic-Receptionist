import { useState } from 'react'
import { api } from '../api.ts'
import { phoneNumber, shortDate, when } from '../dates.ts'
import { useData } from './useData.ts'
import { toast } from './Toast.tsx'

interface Task { id: number; kind: string; name: string; phone: string; detail: string; urgent: number; status: 'open' | 'done'; created_at: string }
const KIND: Record<string, string> = { callback: 'Call back', refill: 'Refill', emergency: 'Emergency' }

export function Todo({ version }: { version: number }) {
  const { data: tasks, error, reload } = useData<Task[]>('tasks', version)
  const { data: labs, reload: reloadLabs } = useData<any[]>('labs', version)
  const { data: waiting } = useData<any[]>('waitlist', version)
  const { data: patients } = useData<any[]>('patients', version)
  const [problem, setProblem] = useState('')
  const act = (p: Promise<unknown>, then: () => unknown, said: string) => p.then(() => { setProblem(''); toast(said); void then() }, e => setProblem(e.message))
  const open = tasks?.filter(t => t.status === 'open') ?? []
  const done = tasks?.filter(t => t.status === 'done') ?? []
  return (
    <>
      <div className="page-head"><h1>To do</h1></div>
      {(error || problem) && <p className="error" role="alert">{error || problem}</p>}
      {tasks && open.length === 0 && <p className="empty">Nothing to do. Messages and refill requests from calls appear here.</p>}
      <ul className="tasks">
        {open.map(t => (
          <li key={t.id} className={t.urgent ? 'urgent' : ''}>
            <div><strong>{KIND[t.kind] ?? t.kind}: {t.name}</strong><span>{t.phone && `${phoneNumber(t.phone)}, `}{when(t.created_at)}</span><p>{t.detail}</p></div>
            <button className="quiet" onClick={() => act(api(`tasks/${t.id}`, 'PATCH', { status: 'done' }), reload, t.kind === 'refill' ? 'Approved. Patient texted.' : 'Done')}>{t.kind === 'refill' ? 'Approve and text patient' : 'Done'}</button>
          </li>
        ))}
      </ul>
      {done.length > 0 && (
        <details><summary>Finished ({done.length})</summary>
          <ul className="tasks">{done.map(t => <li key={t.id}><div><strong>{KIND[t.kind] ?? t.kind}: {t.name}</strong><p>{t.detail}</p></div><button className="quiet" onClick={() => act(api(`tasks/${t.id}`, 'PATCH', { status: 'open' }), reload, 'Reopened')}>Reopen</button></li>)}</ul>
        </details>
      )}

      <h2>Waiting list</h2>
      {waiting?.length === 0 && <p className="empty">Nobody is waiting. When a visit is cancelled, the first person who fits gets a text with the free time.</p>}
      {waiting && waiting.length > 0 && (
        <div className="table-scroll"><table><thead><tr><th>Patient</th><th>Doctor</th><th>Dates</th><th>Time of day</th><th>Status</th></tr></thead>
          <tbody>{waiting.map(w => <tr key={w.id}><td>{w.patient}</td><td>{w.doctor}</td><td>{shortDate(w.from_date)} to {shortDate(w.to_date)}</td><td>{w.part}</td><td>{w.status === 'offered' ? `offered ${when(w.offered_start)}` : w.status === 'done' ? 'booked' : w.status}</td></tr>)}</tbody></table></div>
      )}

      <h2>Lab reports</h2>
      <p>The assistant tells patients only whether a report is ready, never what it says.</p>
      {labs && (
        <div className="table-scroll"><table><thead><tr><th>Patient</th><th>Test</th><th>Status</th><th><span className="hidden">Action</span></th></tr></thead>
          <tbody>{labs.map(l => <tr key={l.id}><td>{l.patient}</td><td>{l.test}</td><td>{l.status}</td><td>{l.status === 'pending' && <button className="quiet" onClick={() => act(api(`labs/${l.id}`, 'PATCH', {}), reloadLabs, 'Marked ready. Patient texted.')}>Mark ready and text patient</button>}</td></tr>)}</tbody></table></div>
      )}
      {patients && (
        <form className="inline-form" onSubmit={e => {
          e.preventDefault()
          const form = e.currentTarget
          const f = new FormData(form)
          void act(api('labs', 'POST', { patient_id: Number(f.get('patient')), test: f.get('test') }), () => { form.reset(); return reloadLabs() }, 'Report added')
        }}>
          <label>Patient<select name="patient">{patients.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label>Test<input name="test" required maxLength={100} /></label>
          <button className="quiet">Add report</button>
        </form>
      )}
    </>
  )
}
