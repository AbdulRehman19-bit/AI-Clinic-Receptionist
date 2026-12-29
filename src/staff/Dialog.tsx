import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

export function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal() }, [])
  return (
    <dialog ref={ref} aria-label={title} onClose={close} onClick={e => { if (e.target === ref.current) ref.current?.close() }}>
      <div className="dialog-body">
        <header><h2>{title}</h2><button className="quiet" onClick={() => ref.current?.close()}>Close</button></header>
        {children}
      </div>
    </dialog>
  )
}
