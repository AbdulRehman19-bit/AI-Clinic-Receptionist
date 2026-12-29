import { useEffect, useState } from 'react'
import { Check } from '../Icons.tsx'

/** Says briefly that something was saved. */
export const toast = (text: string) => { window.dispatchEvent(new CustomEvent('toast', { detail: text })) }

export function Toast() {
  const [note, setNote] = useState<{ n: number; text: string } | null>(null)
  useEffect(() => {
    let timer = 0
    const show = (e: Event) => {
      setNote(old => ({ n: (old?.n ?? 0) + 1, text: (e as CustomEvent<string>).detail }))
      clearTimeout(timer)
      timer = window.setTimeout(() => setNote(null), 4000)
    }
    window.addEventListener('toast', show)
    return () => { window.removeEventListener('toast', show); clearTimeout(timer) }
  }, [])
  return <div className="toast-place" role="status">{note && <p key={note.n} className="toast"><Check />{note.text}</p>}</div>
}
