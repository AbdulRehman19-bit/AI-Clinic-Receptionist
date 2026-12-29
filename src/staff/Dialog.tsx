import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

export function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const leaving = useRef(0)
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); return () => clearTimeout(leaving.current) }, [])
  const leave = () => {
    if (leaving.current) return
    ref.current?.classList.add('leaving')
    leaving.current = window.setTimeout(() => ref.current?.close(), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 130)
  }
  return (
    <dialog ref={ref} aria-label={title} onClose={close} onCancel={e => { if (e.target === ref.current) { e.preventDefault(); leave() } }} onClick={e => { if (e.target === ref.current) leave() }}>
      <div className="dialog-body">
        <header><h2>{title}</h2><button className="quiet" onClick={leave}>Close</button></header>
        {children}
      </div>
    </dialog>
  )
}
