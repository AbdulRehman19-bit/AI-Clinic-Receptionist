import { useCallback, useEffect, useState } from 'react'
import { api } from './api.ts'
import { Check } from './Icons.tsx'

interface Info { kind: 'appointment' | 'offer'; clinic: string; doctor: string; when: string; status: string; confirmed?: boolean; ref?: string }

export default function LinkPage({ token }: { token: string }) {
  const [info, setInfo] = useState<Info | null>(null)
  const [error, setError] = useState('')
  const [sure, setSure] = useState(false)
  const load = useCallback(() => api<Info>(`links/${encodeURIComponent(token)}`).then(setInfo, e => setError(e.status === 404 ? 'This link does not match any visit.' : e.message)), [token])
  useEffect(() => { void load() }, [load])
  const act = (action: string) => api(`links/${encodeURIComponent(token)}`, 'POST', { action }).then(() => { setSure(false); setError(''); return load() }, e => { setError(e.message); void load() })

  const title = !info ? '' : info.kind === 'offer'
    ? { offered: 'A visit opened up', done: 'The visit is yours', ended: 'This offer has ended' }[info.status]
    : info.status === 'booked' ? (info.confirmed ? 'You are confirmed' : 'Your visit') : info.status === 'cancelled' ? 'This visit is cancelled' : 'This visit has passed'

  return (
    <main className="link-page">
      <p className="brand">{info?.clinic}</p>
      {info && (info.confirmed || info.status === 'done') && info.status !== 'cancelled' && <Check />}
      {info && <h1 key={title}><span className="swap">{title}</span></h1>}
      {info && info.status !== 'ended' && <p className="link-when">{info.doctor}<br />{info.when}</p>}
      {info?.ref && <p>Reference {info.ref}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {info?.kind === 'appointment' && info.status === 'booked' && (sure ? (
        <div className="row"><button className="danger" onClick={() => act('cancel')}>Yes, cancel it</button><button className="quiet" onClick={() => setSure(false)}>Keep it</button></div>
      ) : (
        <div className="row">{!info.confirmed && <button className="main" onClick={() => act('confirm')}>I will be there</button>}<button className="quiet" onClick={() => setSure(true)}>Cancel visit</button></div>
      ))}
      {info?.kind === 'offer' && info.status === 'offered' && <div className="row"><button className="main" onClick={() => act('accept')}>Take this visit</button><button className="quiet" onClick={() => act('decline')}>No thanks</button></div>}
    </main>
  )
}
