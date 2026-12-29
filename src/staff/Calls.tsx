import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import { length, phoneNumber, seconds, when } from '../dates.ts'
import { useData } from './useData.ts'

interface CallRow { id: string; started_at: string; seconds: number; channel: string; outcome: string; summary: string; patient: string | null; recording: number; reply_ms: number | null }
interface CallFull extends CallRow { phone: string | null; lines: { id: number; role: string; text: string; at_ms: number; reply_ms: number | null }[] }

export function Calls({ version }: { version: number }) {
  const { data: calls, error, reload } = useData<CallRow[]>('calls', version)
  const [id, setId] = useState<string | null>(null)
  return (
    <>
      <div className="page-head"><h1>Calls</h1></div>
      {error && <p className="error" role="alert">{error}</p>}
      {calls?.length === 0 && <p className="empty">No calls yet. Start one from the <a href="/">call page</a> and it will appear here.</p>}
      {calls && calls.length > 0 && (
        <div className={`split ${id ? 'has-open' : ''}`}>
          <ul className="call-list">
            {calls.map(c => (
              <li key={c.id}><button aria-current={id === c.id ? 'true' : undefined} onClick={() => setId(c.id)}>
                <span className="call-line"><strong>{c.patient ?? 'Unknown caller'}</strong><span className={`tag ${c.outcome === 'emergency' ? 'red' : ''}`}>{c.outcome}</span></span>
                <span>{when(c.started_at)}, {length(c.seconds)}</span>
                <span className="call-summary">{c.summary}</span>
              </button></li>
            ))}
          </ul>
          {id ? <CallDetail key={id} id={id} close={() => setId(null)} deleted={() => { setId(null); void reload() }} /> : <p className="empty">Choose a call to read and hear it.</p>}
        </div>
      )}
    </>
  )
}

function CallDetail({ id, close, deleted }: { id: string; close: () => void; deleted: () => void }) {
  const [call, setCall] = useState<CallFull | null>(null)
  const [error, setError] = useState('')
  const [sure, setSure] = useState(false)
  useEffect(() => {
    let current = true
    api<CallFull>(`calls/${id}`).then(c => { if (current) setCall(c) }, e => { if (current) setError(e.message) })
    return () => { current = false }
  }, [id])
  if (error) return <p className="error" role="alert">{error}</p>
  if (!call) return <div />
  return (
    <article className="call-detail">
      <button className="quiet narrow-only" onClick={close}>All calls</button>
      <h2>{call.patient ?? 'Unknown caller'}</h2>
      <p>{when(call.started_at)}, {length(call.seconds)}{call.phone ? `, ${phoneNumber(call.phone)}` : ''}{call.channel === 'typed' ? ', typed' : ''}</p>
      <p className="summary">{call.summary}</p>
      {call.recording ? <audio controls preload="none" src={`/api/calls/${id}/audio`} /> : <p className="small">There is no recording of this call.</p>}
      <div className="transcript">
        {call.lines.map(l => l.role === 'note' ? <p key={l.id} className="log-note">{l.text}</p> : (
          <div key={l.id} className={`turn ${l.role}`}>
            <span className="who">{l.role === 'agent' ? 'Assistant' : 'Caller'}<span className="ms">{length(l.at_ms / 1000)}{l.reply_ms ? `, replied in ${seconds(l.reply_ms)}` : ''}</span></span>
            <p>{l.text}</p>
          </div>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {sure ? <div className="row"><button className="danger" onClick={() => api(`calls/${id}`, 'DELETE').then(deleted, e => setError(e.message))}>Delete for good</button><button className="quiet" onClick={() => setSure(false)}>Keep it</button></div>
        : <button className="quiet" onClick={() => setSure(true)}>Delete call and recording</button>}
    </article>
  )
}
