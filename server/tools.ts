import { z } from 'zod'
import { all, get, insert, run } from './db.ts'
import type { Row } from './db.ts'
import * as booking from './booking.ts'
import type { Part } from './booking.ts'
import { WEEKDAYS, nowLocal, sayBirthDate, sayPhone, sayTimes, sayWhen } from './time.ts'
import { emergencyLine } from './prompt.ts'
import { doctorFor, isGoodbye, readBirthDate, readName, readPhone, readReason, saidBirthDate, saidName, saidPhone, saidYes } from './heard.ts'

/** `heard` turns true once the caller has listened to the summary being read back. */
type Pending = { turn: number; heard: boolean } & (
  | { kind: 'booking'; patient: { name: string; phone: string; dob: string }; doctorId: number; start: string; reason: string }
  | { kind: 'reschedule'; id: number; start: string }
  | { kind: 'cancel'; id: number })

type Field = 'name' | 'phone' | 'dob' | 'reason'
/** A booking being put together, one answer at a time. */
interface Form { doctorId?: number; start?: string; name?: string; phone?: string; dob?: string; reason?: string; asked?: Field }

/** What the tools know about the call. */
export interface CallState {
  id: string
  turn: number
  lastCallerText: string
  /** The words being answered. Newer than lastCallerText while an answer is prepared early. */
  answering: string
  /** Everything the caller has said, one entry per turn. */
  said: string[]
  pending: Pending | null
  form: Form
  /** The detail just asked for, and in which turn. */
  asking: { tool: 'prepare_booking' | 'verify_patient'; field: Field; turn: number } | null
  /** Details given so far for the identity check. */
  check: { phone?: string; dob?: string }
  /** Which caller turn the current identity check began with. */
  checkFrom: number
  /** Patients this caller has proven they are, by phone and birth date. */
  verified: Set<number>
  failedChecks: number
  actions: string[]
  emergency: boolean
  staffOnline: () => boolean
  onAction: (card: { title: string; detail: string }) => void
  onAlert: () => void
}

export interface ToolResult { result: object; say?: string; then?: 'end' | 'transfer' }

const part = z.enum(['any', 'morning', 'afternoon', 'evening'])
const phone = z.string().describe('Digits only')
const dob = z.string().describe('YYYY-MM-DD')

interface Tool { description: string; schema: z.ZodObject; run: (args: any, c: CallState) => ToolResult }
const tool = <S extends z.ZodObject>(description: string, schema: S, run: (args: z.infer<S>, c: CallState) => ToolResult): Tool => ({ description, schema, run })

const setPatient = (c: CallState, id: number) => run('UPDATE calls SET patient_id = ? WHERE id = ?', id, c.id)

export function addTask(c: { id: string }, kind: string, name: string, phone: string, detail: string, urgent = false) {
  return insert('INSERT INTO tasks (call_id, kind, name, phone, detail, urgent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, kind, name, phone, detail, urgent ? 1 : 0, nowLocal())
}

function ownAppointment(c: CallState, ref: string): Row {
  if (!c.verified.size) throw new booking.BookingError('Call verify_patient first.')
  const a = get('SELECT id, patient_id FROM appointments WHERE ref = ?', ref.toUpperCase().replace(/\s/g, ''))
  if (!a || !c.verified.has(a.patient_id)) throw new booking.BookingError('This caller has no appointment with that reference.')
  const full = booking.getAppointment(a.id)
  if (full.status !== 'booked' || full.start < nowLocal()) throw new booking.BookingError('That appointment is not active any more.')
  return full
}

const knownPatient = (c: CallState): Row => {
  const p = c.verified.size ? get('SELECT * FROM patients WHERE id = ?', [...c.verified][0]) : undefined
  if (!p) throw new booking.BookingError('Call verify_patient first.')
  return p
}

const verifiedPatients = (c: CallState) => [...c.verified].map(id => get('SELECT name, phone, dob FROM patients WHERE id = ?', id)!)

/** Models sometimes fill in a missing number with an invented one. Accept only what the caller said, or what is on their verified record. */
function mustBeSaid(c: CallState, phone: string, dob?: string) {
  const known = verifiedPatients(c)
  if (!saidPhone(c.said, phone) && !known.some(p => p.phone === phone)) throw new booking.BookingError('The caller has not said that phone number. Ask for the whole phone number.')
  if (dob && !saidBirthDate(c.said, dob) && !known.some(p => p.dob === dob)) throw new booking.BookingError('The caller has not said that date of birth. Ask for the date of birth.')
}

const QUESTIONS: Record<Field, [first: string, again: string]> = {
  name: ["I'll hold that time for you. What is the patient's full name?", "Sorry, I didn't get the full name. Could you say the first and last name?"],
  phone: ["Thank you. What's the best phone number?", "Sorry, I didn't get the whole number. Could you say the phone number again?"],
  dob: ["And the patient's date of birth?", "Sorry, I didn't get that. Could you say the date of birth again, with the year?"],
  reason: ['And what is the visit for?', 'Sorry, what is the reason for the visit?'],
}

/**
 * Some answers are too simple to need the AI model: a name, a number, a date or "yes", right after being asked for it.
 * Handling them here is faster and exact. Anything unclear returns null and goes to the model.
 */
export function quickAnswer(text: string, c: CallState, turn: number): { name: string; args: object } | null {
  if (c.pending?.heard && c.pending.turn === turn - 1 && saidYes(text)) return { name: 'confirm_change', args: {} }
  // With a change still waiting for a yes, the model should ask about it first.
  if (!c.pending && isGoodbye(text)) return { name: 'end_call', args: {} }
  if (c.asking?.turn !== turn - 1) return null
  const { field, tool } = c.asking
  const value = field === 'name' ? readName(text) : field === 'phone' ? readPhone(text) : field === 'dob' ? readBirthDate(text) : readReason(text)
  return !value ? null : { name: tool, args: { [{ name: 'patient_name', phone: 'phone', dob: 'date_of_birth', reason: 'reason' }[field]]: value } }
}

const NEXT = 'The summary has been read to the caller. When they agree, call confirm_change.'
const ELSE = 'Is there anything else I can help with?'
const REFUSED = /^\s*(no|nope|nah|wait|stop|hold on|not yet|don't)\b/i
const AGREED = /\b(yes|yeah|yep|right|correct|perfect|fine|good|great|sure|please|go ahead|book it|do it|okay|ok|that works)\b/i

export const tools: Record<string, Tool> = {
  check_availability: tool('Find free appointment times. Use before offering any time.', z.object({
    doctor_id: z.number().int().optional().describe('Leave out for any doctor'),
    from_date: z.string().optional().describe('YYYY-MM-DD, the first day to look at'),
    weekday: z.enum(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']).optional().describe('Only if the caller named a weekday'),
    part_of_day: part.optional(),
    time: z.string().optional().describe('HH:MM 24-hour, if the caller wants a time near this'),
    reason: z.string().optional().describe('For a new visit: the problem they mentioned, in a few words'),
  }), (a, c) => {
    if (a.reason?.trim()) c.form.reason = a.reason.trim().replace(/[.?!]+$/, '').slice(0, 200)
    const time = a.time && /^([01]\d|2[0-3]):[0-5]\d$/.test(a.time) ? a.time : undefined
    const find = (doctorId?: number) => booking.findSlots({ doctorId, from: a.from_date, part: a.part_of_day as Part, weekday: a.weekday ? WEEKDAYS.indexOf(a.weekday) : undefined, time, limit: 3 })
    // Models sometimes name the right doctor to the caller but leave them out of the search.
    const guess = a.doctor_id ? undefined : doctorFor(`${c.answering} ${a.reason ?? ''}`, booking.listDoctors())
    let slots = find(a.doctor_id ?? guess)
    if (!slots.length && guess) slots = find()
    if (!slots.length) return { result: { free: [], note: 'Nothing free in the next 60 days. Offer the waiting list or another doctor.' } }
    return { result: { free: slots.map(s => ({ doctor_id: s.doctorId, doctor: s.doctor, start: s.start })), offer: [...Map.groupBy(slots, s => s.doctor)].map(([d, list]) => `${d}: ${sayTimes(list.map(s => s.start))}`).join('. ') } }
  }),

  prepare_booking: tool('Hold a new appointment. Call it as soon as the caller has chosen a time, with the details they have given so far. It asks the caller for whatever is missing and then reads everything back. Call it again to correct a detail. Does not book.', z.object({
    doctor_id: z.number().int().optional(), start: z.string().optional().describe('A start value from check_availability'),
    patient_name: z.string().optional(), phone: phone.optional(), date_of_birth: dob.optional(), reason: z.string().optional().describe('Why they want the visit, in a few words, from anything they said earlier'),
  }), (a, c) => {
    const f = c.form
    if (a.doctor_id) f.doctorId = a.doctor_id
    if (a.start) f.start = a.start
    if (!f.doctorId || !f.start) throw new booking.BookingError('Call check_availability and let the caller choose a time first.')
    booking.hold(c.id, f.doctorId, f.start)

    // Models sometimes fill in a missing detail with an invented one. Keep only what the caller said.
    const known = verifiedPatients(c)
    const name = a.patient_name?.trim().replace(/\s+/g, ' ')
    if (name && name.includes(' ') && (saidName(c.said, name) || known.some(p => p.name === name))) f.name = name
    const number = a.phone?.replace(/\D/g, '') ?? ''
    if (/^\d{7,15}$/.test(number) && (saidPhone(c.said, number) || known.some(p => p.phone === number))) f.phone = number
    if (a.date_of_birth && (saidBirthDate(c.said, a.date_of_birth) || known.some(p => p.dob === a.date_of_birth))) {
      try { f.dob = booking.checkBirthDate(a.date_of_birth) } catch { /* Asked for again below. */ }
    }
    if (a.reason?.trim()) f.reason = a.reason.trim().replace(/[.?!]+$/, '').slice(0, 200)

    const missing = (['name', 'phone', 'dob', 'reason'] as const).filter(k => !f[k])
    if (missing.length) {
      c.pending = null
      const again = f.asked === missing[0]
      f.asked = missing[0]
      c.asking = { tool: 'prepare_booking', field: missing[0], turn: c.turn }
      return { result: { held: true, still_missing: missing }, say: QUESTIONS[missing[0]][again ? 1 : 0] }
    }
    const patient = { name: f.name!, phone: f.phone!, dob: f.dob! }
    const reason = f.reason!
    c.pending = { kind: 'booking', turn: c.turn, heard: false, patient, doctorId: f.doctorId, start: f.start, reason }
    return {
      result: { ready: true, next: NEXT },
      say: `So that is ${patient.name}, with ${booking.getDoctor(f.doctorId).name}, ${sayWhen(f.start)}. Phone ${sayPhone(patient.phone)}, born ${sayBirthDate(patient.dob)}. Is that right?`,
    }
  }),

  verify_patient: tool('Check who the caller is before discussing existing appointments, lab reports or refills. Not for new visits. Call it straight away, with whatever they have given so far. It asks the caller for the phone number and date of birth.', z.object({ phone: phone.optional(), date_of_birth: dob.optional() }), (a, c) => {
    if (c.failedChecks >= 3) return { result: { verified: false, next: 'Too many attempts. Call transfer_to_staff or take a message.' } }
    const k = c.check
    const number = a.phone?.replace(/\D/g, '') ?? ''
    if (/^\d{7,15}$/.test(number) && saidPhone(c.said.slice(c.checkFrom), number)) k.phone = number
    if (a.date_of_birth && saidBirthDate(c.said.slice(c.checkFrom), a.date_of_birth)) {
      try { k.dob = booking.checkBirthDate(a.date_of_birth) } catch { /* Asked for below. */ }
    }
    if (!k.phone || !k.dob) {
      c.asking = { tool: 'verify_patient', field: k.phone ? 'dob' : 'phone', turn: c.turn }
      const say = k.phone ? 'Thank you. And your date of birth?' : "I can look that up. What's the phone number on your record?"
      return { result: { verified: false, still_missing: k.phone ? ['date_of_birth'] : ['phone', 'date_of_birth'] }, say }
    }
    const people = all('SELECT * FROM patients WHERE phone = ? AND dob = ?', k.phone, k.dob)
    const tried = `${sayPhone(k.phone)}, and ${sayBirthDate(k.dob)}`
    c.check = {}
    if (!people.length) {
      if (++c.failedChecks >= 3) return { result: { verified: false, next: 'No match, and no more attempts. Say so, then call transfer_to_staff or take a message.' } }
      // Only what is said from now on counts, so the next try is not filled in from the first one.
      c.checkFrom = c.said.length
      c.asking = { tool: 'verify_patient', field: 'phone', turn: c.turn }
      return { result: { verified: false }, say: `I couldn't find a match for ${tried}. Let's try once more. What's the phone number?` }
    }
    people.forEach(p => c.verified.add(p.id))
    setPatient(c, people[0].id)
    c.onAction({ title: 'Identity checked', detail: people.map(p => p.name).join(', ') })
    return {
      result: {
        verified: true,
        patients: people.map(p => ({
          name: p.name, phone: p.phone, date_of_birth: p.dob,
          upcoming: all(`SELECT a.ref, a.start, a.reason, d.name doctor, d.id doctor_id FROM appointments a JOIN doctors d ON d.id = a.doctor_id
            WHERE a.patient_id = ? AND a.status = 'booked' AND a.start > ? ORDER BY a.start LIMIT 4`, p.id, nowLocal()).map(x => ({ ...x, say: sayWhen(x.start) })),
          lab_reports: all('SELECT test, status FROM lab_reports WHERE patient_id = ?', p.id),
        })),
      },
    }
  }),

  prepare_reschedule: tool('Check and hold a new time for an existing appointment. Does not move it.', z.object({
    appointment_ref: z.string(), new_start: z.string().describe('A start value from check_availability, same doctor'),
  }), (a, c) => {
    const old = ownAppointment(c, a.appointment_ref)
    booking.hold(c.id, old.doctor_id, a.new_start, old.id)
    c.pending = { kind: 'reschedule', turn: c.turn, heard: false, id: old.id, start: a.new_start }
    return { result: { ready: true, next: NEXT }, say: `I'll move ${old.patient}'s visit with ${old.doctor} from ${sayWhen(old.start)}, to ${sayWhen(a.new_start)}. Is that right?` }
  }),

  prepare_cancel: tool('Get a cancellation ready for the caller to confirm. Does not cancel.', z.object({ appointment_ref: z.string() }), (a, c) => {
    const old = ownAppointment(c, a.appointment_ref)
    c.pending = { kind: 'cancel', turn: c.turn, heard: false, id: old.id }
    return { result: { ready: true, next: NEXT }, say: `I'll cancel ${old.patient}'s visit with ${old.doctor}, ${sayWhen(old.start)}. Is that right?` }
  }),

  confirm_change: tool('Carry out the prepared booking, move or cancellation. Only after the caller has said yes to the summary.', z.object({}), (_a, c) => {
    const p = c.pending
    if (!p) throw new booking.BookingError('Nothing is prepared. Prepare the change first.')
    // The model can't skip the read-back: the caller must have spoken since the summary was prepared.
    if (p.turn >= c.turn) throw new booking.BookingError('The caller has not answered yet. Read the summary and ask first.')
    if (!p.heard) throw new booking.BookingError('The caller spoke over the summary and did not hear it. Read it again, shorter, and ask if it is right.')
    if (REFUSED.test(c.lastCallerText) && !AGREED.test(c.lastCallerText)) throw new booking.BookingError('The caller did not agree. Ask what to change.')
    if (p.kind === 'booking') {
      const patientId = booking.findOrAddPatient(p.patient.name, p.patient.phone, p.patient.dob)
      const a = booking.book({ patientId, doctorId: p.doctorId, start: p.start, reason: p.reason, source: 'phone', callId: c.id, owner: c.id })
      setPatient(c, patientId)
      c.pending = null
      c.form = {}
      c.actions.push(`Booked ${a.doctor}, ${sayWhen(a.start)}`)
      c.onAction({ title: 'Appointment booked', detail: `${a.doctor}, ${sayWhen(a.start)}. Reference ${a.ref}` })
      return { result: { done: true, reference: a.ref }, say: `You're booked with ${a.doctor}, ${sayWhen(a.start)}. A text confirmation is on its way. ${ELSE}` }
    }
    if (p.kind === 'reschedule') {
      const a = booking.reschedule(p.id, p.start, c.id)
      c.pending = null
      c.actions.push(`Moved ${a.doctor} to ${sayWhen(a.start)}`)
      c.onAction({ title: 'Appointment moved', detail: `${a.doctor}, ${sayWhen(a.start)}. Reference ${a.ref}` })
      return { result: { done: true }, say: `It's moved to ${sayWhen(a.start)}. A text confirmation is on its way. ${ELSE}` }
    }
    const a = booking.cancel(p.id)
    c.pending = null
    c.actions.push(`Cancelled ${a.doctor}, ${sayWhen(a.start)}`)
    c.onAction({ title: 'Appointment cancelled', detail: `${a.doctor}, ${sayWhen(a.start)}` })
    return { result: { done: true }, say: `It's cancelled. ${ELSE}` }
  }),

  join_waitlist: tool('Add someone to the waiting list for a doctor. They get a text when a time opens.', z.object({
    doctor_id: z.number().int(), from_date: z.string().describe('YYYY-MM-DD'), to_date: z.string().describe('YYYY-MM-DD'), part_of_day: part,
    patient_name: z.string(), phone, date_of_birth: dob, reason: z.string(),
  }), (a, c) => {
    const doctor = booking.getDoctor(a.doctor_id)
    mustBeSaid(c, booking.cleanPhone(a.phone), booking.checkBirthDate(a.date_of_birth))
    const patientId = booking.findOrAddPatient(a.patient_name, a.phone, a.date_of_birth)
    booking.joinWaitlist({ patientId, doctorId: a.doctor_id, from: a.from_date, to: a.to_date, part: a.part_of_day, reason: a.reason })
    setPatient(c, patientId)
    c.actions.push(`Joined the waiting list for ${doctor.name}`)
    c.onAction({ title: 'Added to waiting list', detail: doctor.name })
    return { result: { done: true } }
  }),

  request_refill: tool('Send a repeat prescription request to the doctor for approval. Verify the patient first.', z.object({ medicine: z.string(), note: z.string().optional() }), (a, c) => {
    const p = knownPatient(c)
    addTask(c, 'refill', p.name, p.phone, `Refill request: ${a.medicine}${a.note ? `. ${a.note}` : ''}`)
    c.actions.push(`Requested a refill of ${a.medicine}`)
    c.onAction({ title: 'Refill request sent', detail: a.medicine })
    return { result: { done: true, note: 'The doctor must approve it. They will get a text when it is ready.' } }
  }),

  take_message: tool('Leave a message or callback request for clinic staff.', z.object({
    name: z.string(), phone, message: z.string(), urgent: z.boolean().optional(),
  }), (a, c) => {
    mustBeSaid(c, booking.cleanPhone(a.phone))
    addTask(c, 'callback', a.name, booking.cleanPhone(a.phone), a.message, a.urgent)
    c.actions.push('Left a message for staff')
    c.onAction({ title: 'Message taken', detail: a.message })
    return { result: { done: true, note: 'Staff will call back.' } }
  }),

  transfer_to_staff: tool('Connect the caller to a person at the clinic.', z.object({ reason: z.string() }), (a, c) => {
    if (!c.staffOnline()) return { result: { connected: false, next: 'Nobody is available. Say so and offer to take a message with name and number.' } }
    c.actions.push(`Asked for a person: ${a.reason}`)
    return { result: { connecting: true }, say: "I'll connect you to someone now. Please hold.", then: 'transfer' }
  }),

  report_emergency: tool('Use at once if the caller or someone with them may be in danger.', z.object({ situation: z.string() }), (a, c) => {
    raiseEmergency(c, a.situation)
    return { result: { alerted: true }, say: emergencyLine() }
  }),

  end_call: tool('Hang up after the goodbye.', z.object({}), () => ({ result: { ended: true }, then: 'end' })),
}

export function raiseEmergency(c: CallState, words: string) {
  if (!c.emergency) {
    const p = get('SELECT p.name, p.phone FROM calls c JOIN patients p ON p.id = c.patient_id WHERE c.id = ?', c.id)
    addTask(c, 'emergency', p?.name ?? 'Unknown caller', p?.phone ?? '', `Possible emergency. Caller said: "${words}"`, true)
    c.actions.push('Possible emergency')
    c.onAction({ title: 'Staff alerted', detail: 'Possible emergency' })
  }
  c.emergency = true
  c.onAlert()
}

export const toolDefinitions = Object.entries(tools).map(([name, t]) => {
  const { $schema, additionalProperties, ...parameters } = z.toJSONSchema(t.schema) as any
  for (const [key, p] of Object.entries(parameters.properties ?? {}) as [string, any][]) {
    delete p.minimum; delete p.maximum
    // Models often send null for a detail they don't have, and some services reject the whole call unless null is allowed.
    if (!parameters.required?.includes(key) && typeof p.type === 'string') { p.type = [p.type, 'null']; if (p.enum) p.enum = [...p.enum, null] }
  }
  return { type: 'function', function: { name, description: t.description, parameters } }
})

export function runTool(name: string, args: string, c: CallState): ToolResult {
  const t = tools[name]
  if (!t) return { result: { error: `There is no tool called ${name}.` } }
  let input: unknown
  try { input = JSON.parse(args || '{}') } catch { return { result: { error: 'The arguments were not valid JSON. Try again.' } } }
  // Models sometimes send null or "" for a field they mean to leave out.
  if (input && typeof input === 'object') input = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== null && v !== ''))
  const parsed = t.schema.safeParse(input)
  if (!parsed.success) return { result: { error: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') } }
  try {
    return t.run(parsed.data, c)
  } catch (e) {
    if (e instanceof booking.BookingError) return { result: { error: e.message } }
    console.error(`[tool] ${name}`, e)
    return { result: { error: 'That did not work. Apologise and offer to take a message.' } }
  }
}
