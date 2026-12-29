import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'

/** Loads from the server, and again whenever something changes there. An older answer never replaces a newer one. */
export function useData<T>(path: string, version = 0) {
  const [state, setState] = useState<{ path: string; data: T } | null>(null)
  const [error, setError] = useState('')
  const latest = useRef(0)
  const reload = useCallback(() => {
    const n = ++latest.current
    return api<T>(path).then(
      d => { if (n === latest.current) { setState({ path, data: d }); setError('') } },
      e => { if (n === latest.current) setError(e.message) },
    )
  }, [path])
  useEffect(() => { void reload() }, [reload, version])
  return { data: state?.path === path ? state.data : null, error, reload }
}
