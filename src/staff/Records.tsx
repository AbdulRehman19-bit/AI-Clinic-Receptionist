import { useState } from 'react'
import { length, phoneNumber, seconds, when } from '../dates.ts'
import { useData } from './useData.ts'

export function Messages({ version }: { version: number }) {
  const { data, error } = useData<any[]>('messages', version)
  return (
    <>
      <div className="page-head"><h1>Messages</h1></div>
      <p>Texts to patients. In this demo they are listed here and not sent.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {data?.length === 0 && <p className="empty">No messages yet.</p>}
      {data && data.length > 0 && (
        <div className="table-scroll"><table><thead><tr><th>Time</th><th>To</th><th>Type</th><th>Message</th></tr></thead>
          <tbody>{data.map(m => <tr key={m.id}><td className="nowrap">{when(m.created_at)}</td><td className="nowrap">{phoneNumber(m.phone)}</td><td>{m.kind}</td><td>{m.body}{m.link && <> <a href={m.link} target="_blank" rel="noreferrer">Open link</a></>}</td></tr>)}</tbody></table></div>
      )}
    </>
  )
}

export function Reports({ version }: { version: number }) {
  const [days, setDays] = useState(7)
  const { data: r, error } = useData<any>(`reports?days=${days}`, version)
  const at = (p: number) => r.replies.length ? seconds(r.replies[Math.min(r.replies.length - 1, Math.floor(r.replies.length * p))]) : 'none yet'
  const visits = (s: string) => r.visits.find((v: any) => v.status === s)?.n ?? 0
  const came = r ? visits('completed') : 0
  const missed = r ? visits('no_show') : 0
  return (
    <>
      <div className="page-head"><h1>Reports</h1>
        <label className="inline">Period<select value={days} onChange={e => setDays(Number(e.target.value))}><option value={1}>Today</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option></select></label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {r && (
        <div className="reports">
          <section>
            <h2>Calls</h2>
            <dl className="facts">
              <div><dt>Calls answered</dt><dd>{r.calls.n}</dd></div>
              <div><dt>Average length</dt><dd>{r.calls.seconds === null ? 'none yet' : length(r.calls.seconds)}</dd></div>
              {r.outcomes.map((o: any) => <div key={o.outcome}><dt>{o.outcome[0].toUpperCase() + o.outcome.slice(1)}</dt><dd>{o.n}</dd></div>)}
            </dl>
          </section>
          <section>
            <h2>Time to reply</h2>
            <p>From when the caller stops talking to the first sound of the answer.</p>
            <dl className="facts">
              <div><dt>Half of replies within</dt><dd>{at(0.5)}</dd></div>
              <div><dt>9 out of 10 within</dt><dd>{at(0.9)}</dd></div>
              <div><dt>Replies measured</dt><dd>{r.replies.length}</dd></div>
            </dl>
          </section>
          <section>
            <h2>Visits</h2>
            <dl className="facts">
              <div><dt>Seen</dt><dd>{came}</dd></div>
              <div><dt>Did not come</dt><dd>{missed}{came + missed > 0 && ` (${Math.round(missed / (came + missed) * 100)}%)`}</dd></div>
              <div><dt>Cancelled</dt><dd>{visits('cancelled')}</dd></div>
            </dl>
            {r.sampleVisits > 0 && <p className="small">Includes sample visits that came with the demo.</p>}
          </section>
        </div>
      )}
    </>
  )
}
