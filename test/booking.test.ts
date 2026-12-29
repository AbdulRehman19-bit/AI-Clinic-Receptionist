import './helpers.ts'
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'

const { all, get, run } = await import('../server/db.ts')
const { seed } = await import('../server/seed.ts')
const b = await import('../server/booking.ts')
const { clock, isDate, isLocalTime, nowLocal, sayBirthDate, sayPhone, sayWhen, sayTime } = await import('../server/time.ts')

// Monday 11 January 2027, 8:00 in New York.
const MONDAY = '2027-01-11'
clock.now = () => new Date('2027-01-11T13:00:00Z')
seed()
const AHMED = 1, NAIR = 3
const patient = b.findOrAddPatient('Test Person', '555-0199', '1990-02-03')
beforeEach(() => { run('DELETE FROM appointments'); run('DELETE FROM holds'); run('DELETE FROM waitlist'); run('DELETE FROM messages'); run('DELETE FROM doctor_leave') })
const mk = (start: string, who = patient) => b.book({ patientId: who, doctorId: AHMED, start, reason: 'x', source: 'test' })

test('clinic time follows the clinic, not the computer', () => assert.equal(nowLocal(), '2027-01-11T08:00'))
test('real dates and times only', () => {
  assert.ok(isDate('2028-02-29')); assert.ok(!isDate('2027-02-29')); assert.ok(!isDate('2027-13-01'))
  assert.ok(isLocalTime('2027-01-11T09:00')); assert.ok(!isLocalTime('2027-01-11T24:00')); assert.ok(!isLocalTime('2027-01-11 09:00'))
})
test('dates are spoken naturally', () => {
  assert.equal(sayWhen('2027-01-11T14:30'), 'today, Monday, January 11 at 2:30 PM')
  assert.equal(sayPhone('5550142'), '5 5 5, 0 1 4 2'); assert.equal(sayPhone('2125550142'), '2 1 2, 5 5 5, 0 1 4 2'); assert.equal(sayBirthDate('1988-03-14'), 'March 14, 1988')
  assert.equal(sayTime('12:00'), '12 PM'); assert.equal(sayTime('00:05'), '12:05 AM')
})
test('free times follow working hours and lunch', () => {
  const t = b.freeTimes(AHMED, MONDAY)
  assert.equal(t[0], '09:00'); assert.ok(t.includes('12:40')); assert.ok(!t.includes('13:00')); assert.ok(t.includes('14:00')); assert.equal(t.at(-1), '16:40')
})
test('no times on days off, on leave, in the past, or too far ahead', () => {
  assert.deepEqual(b.freeTimes(AHMED, '2027-01-17'), [])
  assert.deepEqual(b.freeTimes(NAIR, MONDAY), [])
  assert.deepEqual(b.freeTimes(AHMED, '2027-01-10'), [])
  assert.deepEqual(b.freeTimes(AHMED, '2027-06-07'), [])
  run('INSERT INTO doctor_leave (doctor_id, from_date, to_date) VALUES (?, ?, ?)', AHMED, MONDAY, '2027-01-12')
  assert.deepEqual(b.freeTimes(AHMED, '2027-01-12'), []); assert.ok(b.freeTimes(AHMED, '2027-01-13').length)
})
test('times too close to now are not offered', () => {
  const was = clock.now
  clock.now = () => new Date('2027-01-11T14:45:00Z')
  assert.equal(b.freeTimes(AHMED, MONDAY)[0], '10:20')
  clock.now = was
})
test('a slot can be booked once', () => {
  mk(`${MONDAY}T09:00`)
  const other = b.findOrAddPatient('Other Person', '5550198', '1991-02-03')
  assert.throws(() => mk(`${MONDAY}T09:00`, other), b.BookingError)
  assert.equal(get('SELECT COUNT(*) n FROM appointments')!.n, 1)
  assert.throws(() => run(`INSERT INTO appointments (ref, token, patient_id, doctor_id, start, end, reason, source, created_at) SELECT 'X', 'X', patient_id, doctor_id, start, end, reason, source, created_at FROM appointments`), /UNIQUE/)
})
test('times that are not on the schedule are refused', () => {
  for (const t of [`${MONDAY}T09:10`, `${MONDAY}T13:00`, `${MONDAY}T03:00`, 'tomorrow']) assert.throws(() => mk(t), b.BookingError)
})
test('one patient cannot be in two places at once', () => {
  mk('2027-01-12T11:00')
  assert.throws(() => b.book({ patientId: patient, doctorId: NAIR, start: '2027-01-12T11:00', reason: 'x', source: 'test' }), /already has a visit/)
})
test('a held time is hidden from other callers and returns when the hold ends', () => {
  b.hold('call-1', AHMED, `${MONDAY}T09:00`)
  assert.ok(!b.freeTimes(AHMED, MONDAY).includes('09:00'))
  assert.throws(() => b.hold('call-2', AHMED, `${MONDAY}T09:00`), b.BookingError)
  assert.ok(b.freeTimes(AHMED, MONDAY, { owner: 'call-1' }).includes('09:00'))
  const was = clock.now
  clock.now = () => new Date(was().getTime() + 4 * 60_000)
  assert.ok(b.freeTimes(AHMED, MONDAY).includes('09:00'))
  clock.now = was
})
test('moving frees the old time and takes the new one', () => {
  const a = mk(`${MONDAY}T09:00`)
  const moved = b.reschedule(a.id, `${MONDAY}T09:20`)
  assert.equal(moved.start, `${MONDAY}T09:20`); assert.equal(moved.ref, a.ref)
  assert.ok(b.freeTimes(AHMED, MONDAY).includes('09:00')); assert.ok(!b.freeTimes(AHMED, MONDAY).includes('09:20'))
})
test('cancelling twice is refused', () => {
  const a = mk(`${MONDAY}T09:00`)
  b.cancel(a.id)
  assert.throws(() => b.cancel(a.id), b.BookingError); assert.throws(() => b.reschedule(a.id, `${MONDAY}T10:00`), b.BookingError)
})
test('the freed time goes to the waiting list in order, then to the next person', () => {
  const a = mk(`${MONDAY}T09:00`)
  const p2 = b.findOrAddPatient('Second Person', '5550177', '1980-01-01'), p3 = b.findOrAddPatient('Third Person', '5550178', '1980-01-02')
  const w = { doctorId: AHMED, from: MONDAY, to: MONDAY, reason: 'x' }
  b.joinWaitlist({ ...w, patientId: p3, part: 'afternoon' })
  b.joinWaitlist({ ...w, patientId: p2, part: 'morning' })
  b.joinWaitlist({ ...w, patientId: p3, part: 'any' })
  b.cancel(a.id)
  const first = get(`SELECT * FROM waitlist WHERE status = 'offered'`)!
  assert.equal(first.patient_id, p2)
  assert.ok(!b.freeTimes(AHMED, MONDAY).includes('09:00'))
  b.declineOffer(first)
  const second = get(`SELECT * FROM waitlist WHERE status = 'offered'`)!
  assert.equal(second.patient_id, p3)
  assert.equal(b.acceptOffer(second).start, `${MONDAY}T09:00`)
  assert.throws(() => b.acceptOffer(get('SELECT * FROM waitlist WHERE id = ?', second.id)!), b.BookingError)
})
test('an unanswered offer expires', () => {
  const a = mk(`${MONDAY}T15:00`)
  b.joinWaitlist({ patientId: patient, doctorId: AHMED, from: MONDAY, to: MONDAY, part: 'any', reason: 'x' })
  b.cancel(a.id)
  const was = clock.now
  clock.now = () => new Date(was().getTime() + 3 * 3600_000)
  b.runSchedule()
  assert.equal(get('SELECT status FROM waitlist')!.status, 'expired'); assert.ok(b.freeTimes(AHMED, MONDAY).includes('15:00'))
  clock.now = was
})
test('one reminder, the day before', () => {
  mk('2027-01-13T09:00')
  b.runSchedule()
  const reminders = () => all(`SELECT * FROM messages WHERE kind = 'reminder'`).length
  assert.equal(reminders(), 0)
  const was = clock.now
  clock.now = () => new Date('2027-01-12T15:00:00Z')
  b.runSchedule(); b.runSchedule()
  assert.equal(reminders(), 1)
  clock.now = was
})
test('patients are matched by phone, birth date and a similar name', () => {
  assert.equal(b.findOrAddPatient('Tesst Person', '(555) 0199', '1990-02-03'), patient)
  assert.notEqual(b.findOrAddPatient('Olivia Person', '5550199', '1990-02-03'), patient)
  for (const bad of ['123', 'five five five']) assert.throws(() => b.findOrAddPatient('A Person', bad, '1990-02-03'), /phone number/)
  for (const bad of ['1990-02-30', '2030-01-01', '1850-01-01', 'March']) assert.throws(() => b.findOrAddPatient('A Person', '5550199', bad), /date of birth/)
})
test('suggested times: near the asked time, in the asked part of the day', () => {
  assert.equal(b.findSlots({ doctorId: AHMED, from: MONDAY, time: '15:00', limit: 1 })[0].start, `${MONDAY}T15:00`)
  assert.ok(b.findSlots({ part: 'evening' }).every(s => s.start.slice(11) >= '17:00'))
  assert.ok(b.findSlots({ from: '2020-01-01' }).every(s => s.start > nowLocal()))
})

test('a named weekday gives only that weekday', () => {
  const found = b.findSlots({ doctorId: 1, weekday: 4, limit: 3 })
  assert.equal(found.length, 3)
  assert.ok(found.every(s => new Date(`${s.start.slice(0, 10)}T00:00Z`).getUTCDay() === 4))
})
