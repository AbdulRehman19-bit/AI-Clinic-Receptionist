const day = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00Z`)
const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...o })
export const longDate = (d: string) => f({ weekday: 'long', month: 'long', day: 'numeric' }).format(day(d))
export const shortDate = (d: string) => f({ weekday: 'short', month: 'short', day: 'numeric' }).format(day(d))
export const birthDate = (d: string) => f({ day: 'numeric', month: 'long', year: 'numeric' }).format(day(d))
export const addDays = (d: string, n: number) => new Date(day(d).getTime() + n * 86400_000).toISOString().slice(0, 10)
export const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
export function clockTime(t: string) {
  const m = mins(t)
  return `${Math.floor(m / 60) % 12 || 12}:${String(m % 60).padStart(2, '0')} ${m < 720 ? 'AM' : 'PM'}`
}
export const when = (l: string) => `${shortDate(l)}, ${clockTime(l.slice(11))}`
export const length = (sec: number) => { const s = Math.max(0, sec); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` }
export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
export const phoneNumber = (p: string) => p.length === 7 ? `${p.slice(0, 3)} ${p.slice(3)}` : p.length === 10 ? `${p.slice(0, 3)} ${p.slice(3, 6)} ${p.slice(6)}` : p
