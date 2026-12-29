import { config } from './config.ts'

// Appointments use the clinic's own wall-clock time as "YYYY-MM-DDTHH:MM", so they sort and compare as text.
export const clock = { now: () => new Date() }

const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: config.timezone, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})

export function nowLocal(d = clock.now()): string {
  const p = Object.fromEntries(parts.formatToParts(d).map(x => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}
export const today = () => nowLocal().slice(0, 10)

const asUtc = (local: string) => new Date(local.length === 10 ? `${local}T00:00Z` : `${local}Z`)

export function addMinutes(local: string, n: number): string {
  return new Date(asUtc(local).getTime() + n * 60_000).toISOString().slice(0, 16)
}
export const addDays = (date: string, n: number) => addMinutes(date, n * 1440).slice(0, 10)
export const weekday = (date: string) => asUtc(date).getUTCDay()
export const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
export const toHhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

export function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = asUtc(s)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}
export function isLocalTime(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(s) && isDate(s.slice(0, 10))
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function sayTime(hhmm: string): string {
  const m = toMinutes(hhmm)
  const h = Math.floor(m / 60) % 12 || 12
  return `${h}${m % 60 ? `:${String(m % 60).padStart(2, '0')}` : ''} ${m < 720 ? 'AM' : 'PM'}`
}
export function sayDate(date: string): string {
  const name = `${WEEKDAYS[weekday(date)]}, ${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`
  if (date === today()) return `today, ${name}`
  if (date === addDays(today(), 1)) return `tomorrow, ${name}`
  return name
}
export const sayBirthDate = (d: string) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`
/** Digits in small groups, the way people read a number out: "5 5 5, 0 1 4 2". */
export function sayPhone(digits: string): string {
  const groups = digits.length <= 7 ? [digits.slice(0, 3), digits.slice(3)] : [...(digits.slice(0, -4).match(/.{1,3}/g) ?? []), digits.slice(-4)]
  return groups.map(g => g.split('').join(' ')).join(', ')
}
/** Times to offer, without repeating the day: "tomorrow at 1:30 PM or 4:30 PM, or Friday, January 1 at 9 AM". */
export function sayTimes(starts: string[]): string {
  return [...Map.groupBy(starts, s => s.slice(0, 10))].map(([d, list]) => {
    const day = d === today() ? 'today' : d === addDays(today(), 1) ? 'tomorrow' : sayDate(d)
    return `${day} at ${list.map(s => sayTime(s.slice(11))).join(' or ')}`
  }).join(', or ')
}
export const sayWhen = (local: string) => `${sayDate(local.slice(0, 10))} at ${sayTime(local.slice(11))}`
