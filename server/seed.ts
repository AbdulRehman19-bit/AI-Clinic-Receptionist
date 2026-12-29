import { all, get, insert, run, transaction, oldDoctors } from './db.ts'
import { addDays, addMinutes, nowLocal, today, weekday } from './time.ts'
import { newRef, newToken } from './booking.ts'

const SETTINGS = {
  clinic_name: 'Northgate Family Clinic',
  receptionist_name: 'Nora',
  address: '42 Northgate Road, next to the public library',
  phone: '555 0100',
  emergency_number: '911',
  currency: '$',
  record_calls: 'yes',
  keep_days: '30',
}

const DOCTORS = [
  { name: 'Dr. Sara Ahmed', specialty: 'General medicine', sees: 'fever, colds, check-ups, vaccinations, blood pressure, anything unsure', fee: 40, followUp: 25, about: 'Family doctor for 12 years. Speaks English and Urdu.', slot: 20, days: [1, 2, 3, 4, 5, 6], hours: [['09:00', '13:00'], ['14:00', '17:00']] },
  { name: 'Dr. Daniel Reyes', specialty: 'Children', sees: 'patients under 16, child vaccinations', fee: 45, followUp: 30, about: "Children's doctor for 9 years. Speaks English and Spanish.", slot: 20, days: [1, 2, 3, 4, 5], hours: [['10:00', '13:00'], ['14:00', '18:00']] },
  { name: 'Dr. Priya Nair', specialty: 'Skin', sees: 'rashes, acne, moles, hair and nails', fee: 60, followUp: 40, about: 'Skin specialist for 11 years. Speaks English and Hindi.', slot: 30, days: [2, 4, 6], hours: [['11:00', '16:00']] },
  { name: 'Dr. Thomas Keller', specialty: 'Bones and joints', sees: 'back pain, joint pain, sports injuries, fracture follow-up', fee: 70, followUp: 45, about: 'Orthopedic specialist for 18 years. Speaks English and German.', slot: 30, days: [1, 3, 5], hours: [['13:00', '19:00']] },
]

const FEES = ['Fees', "A doctor's fee covers the consultation only. Tests, vaccines and procedures cost extra, and the front desk gives the price first. The follow-up fee applies to a visit with the same doctor within 14 days."]
const ANSWERS = [
  FEES,
  ['Opening hours', 'The front desk is open Monday to Friday 9 AM to 7 PM and Saturday 9 AM to 5 PM. Closed on Sunday.'],
  ['Parking', 'Free parking for patients behind the building, entrance from Mill Lane. Step-free entrance at the front.'],
  ['Payment', 'Cash, cards and contactless. Payment is taken at the front desk after the visit.'],
  ['Insurance', 'We accept Harbor Health, Unity Care and MediPlan. Bring your insurance card. For other insurers you pay first and claim it back.'],
  ['What to bring', 'Photo ID, insurance card if you have one, and a list of current medicines. Arrive 10 minutes early for a first visit.'],
  ['Fasting blood test', 'No food for 8 to 12 hours before the test. Water is fine. Ask the doctor about regular medicines. Blood tests are done Monday to Saturday 9 to 11 AM.'],
  ['Late or missed visits', 'If you are more than 15 minutes late we may need to rebook. Cancelling is free up to 2 hours before.'],
]

const PATIENTS = [
  ['Emily Carter', '5550142', '1988-03-14'],
  ['James Okafor', '5550167', '1975-11-02'],
  ['Hannah Lee', '5550183', '1993-07-21'],
  ['Omar Farooq', '5550118', '1969-01-30'],
  ['Lucas Martin', '5550126', '2017-05-09'],
  ['Grace Miller', '5550155', '1954-09-17'],
  ['Noah Bennett', '5550171', '2000-12-05'],
  ['Aisha Khan', '5550139', '1981-06-26'],
]

const REASONS = ['Check-up', 'Follow-up visit', 'Fever and cough', 'Knee pain', 'Skin rash', 'Vaccination', 'Blood pressure check', 'Back pain']

/** Gives the sample doctors in an older database the details added since. Doctors the staff added are left alone. */
function fillDetails() {
  for (const d of DOCTORS) run('UPDATE doctors SET follow_up_fee = ?, about = ? WHERE name = ?', d.followUp, d.about, d.name)
  if (!get('SELECT 1 FROM answers WHERE topic = ?', FEES[0])) run('INSERT INTO answers (topic, answer) VALUES (?, ?)', ...FEES)
}

export function seed() {
  if (get('SELECT 1 FROM settings LIMIT 1')) { if (oldDoctors) fillDetails(); return }
  transaction(() => {
    for (const [k, v] of Object.entries(SETTINGS)) run('INSERT INTO settings VALUES (?, ?)', k, v)
    for (const d of DOCTORS) {
      const id = insert('INSERT INTO doctors (name, specialty, sees, fee, follow_up_fee, about, slot_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)', d.name, d.specialty, d.sees, d.fee, d.followUp, d.about, d.slot)
      for (const day of d.days) for (const [s, e] of d.hours) run('INSERT INTO doctor_hours (doctor_id, weekday, start, end) VALUES (?, ?, ?, ?)', id, day, s, e)
    }
    for (const [t, a] of ANSWERS) run('INSERT INTO answers (topic, answer) VALUES (?, ?)', t, a)
    const patients = PATIENTS.map(([n, p, d]) => insert('INSERT INTO patients (name, phone, dob, created_at) VALUES (?, ?, ?, ?)', n, p, d, nowLocal()))
    run('INSERT INTO lab_reports (patient_id, test, status, created_at) VALUES (?, ?, ?, ?)', patients[0], 'Fasting blood test', 'ready', nowLocal())
    run('INSERT INTO lab_reports (patient_id, test, status, created_at) VALUES (?, ?, ?, ?)', patients[1], 'Cholesterol panel', 'pending', nowLocal())

    // Sample appointments from a week ago to a week ahead, always inside each doctor's hours.
    const doctors = all('SELECT * FROM doctors')
    let n = 0
    for (let offset = -7; offset <= 7; offset++) {
      const date = addDays(today(), offset)
      for (const d of doctors) {
        const hours = get('SELECT * FROM doctor_hours WHERE doctor_id = ? AND weekday = ? ORDER BY start', d.id, weekday(date))
        if (!hours) continue
        for (let i = 0; i < 2; i++) {
          n++
          const start = addMinutes(`${date}T${hours.start}`, d.slot_minutes * (i * 3 + (n % 3)))
          const past = start < nowLocal()
          const child = d.specialty === 'Children'
          const patient = child ? patients[4] : patients.filter((_, k) => k !== 4)[n % 7]
          run(`INSERT INTO appointments (ref, token, patient_id, doctor_id, start, end, reason, status, reminded, source, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'sample', ?)`,
            newRef(), newToken(), patient, d.id, start, addMinutes(start, d.slot_minutes),
            child ? 'Vaccination' : REASONS[n % REASONS.length], past ? (n % 9 === 0 ? 'no_show' : 'completed') : 'booked', addMinutes(start, -2880))
        }
      }
    }
  })
}
