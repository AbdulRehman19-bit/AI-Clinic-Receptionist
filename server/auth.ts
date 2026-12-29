import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { get, insert, run } from './db.ts'
import type { Row } from './db.ts'
import { config } from './config.ts'
import { nowLocal } from './time.ts'

const SESSION_MS = 12 * 60 * 60_000
const hash = (t: string) => createHash('sha256').update(t).digest('hex')

export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`
}
function matches(password: string, stored: string): boolean {
  const [salt, key] = stored.split(':')
  return timingSafeEqual(scryptSync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(key, 'hex'))
}

/** Keeps the manager account in step with .env. */
export function syncAdmin() {
  if (!config.staffPassword) { console.warn('STAFF_PASSWORD is empty in .env, so nobody can sign in at /staff.'); return }
  const s = get('SELECT * FROM staff WHERE username = ?', config.staffUsername)
  if (!s) insert('INSERT INTO staff (username, name, role, pass_hash) VALUES (?, ?, ?, ?)', config.staffUsername, 'Front desk manager', 'manager', hashPassword(config.staffPassword))
  else if (!matches(config.staffPassword, s.pass_hash)) run('UPDATE staff SET pass_hash = ? WHERE id = ?', hashPassword(config.staffPassword), s.id)
}

const NOBODY = hashPassword(randomBytes(8).toString('hex'))
const tries = new Map<string, { n: number; until: number }>()

export function signIn(ip: string, username: string, password: string): { token: string } | { error: string; status: number } {
  const t = tries.get(ip)
  if (t && t.until > Date.now() && t.n >= 5) return { error: 'Too many attempts. Wait a few minutes and try again.', status: 429 }
  const s = get('SELECT * FROM staff WHERE username = ?', username)
  // Check a password either way, so timing doesn't reveal which usernames exist.
  if (!matches(password, s?.pass_hash ?? NOBODY) || !s) {
    tries.set(ip, { n: (t && t.until > Date.now() ? t.n : 0) + 1, until: Date.now() + 5 * 60_000 })
    return { error: 'Wrong username or password.', status: 401 }
  }
  tries.delete(ip)
  const token = randomBytes(32).toString('base64url')
  run('DELETE FROM staff_sessions WHERE expires < ?', Date.now())
  run('INSERT INTO staff_sessions VALUES (?, ?, ?)', hash(token), s.id, Date.now() + SESSION_MS)
  audit(s.name, 'Signed in')
  return { token }
}

const tokenOf = (req: IncomingMessage) => /(?:^|;\s*)desk=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
export function whoIs(req: IncomingMessage): Row | undefined {
  const token = tokenOf(req)
  return token ? get('SELECT s.id, s.username, s.name, s.role FROM staff_sessions x JOIN staff s ON s.id = x.staff_id WHERE x.token_hash = ? AND x.expires > ?', hash(token), Date.now()) : undefined
}
export function signOut(req: IncomingMessage) {
  const token = tokenOf(req)
  if (token) run('DELETE FROM staff_sessions WHERE token_hash = ?', hash(token))
}
export const cookie = (req: IncomingMessage, token: string) =>
  `desk=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${token ? SESSION_MS / 1000 : 0}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`

export const audit = (name: string, action: string) => run('INSERT INTO audit (staff_name, action, at) VALUES (?, ?, ?)', name, action, nowLocal())
