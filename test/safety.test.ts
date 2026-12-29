import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isEmergency, isFiller, isListeningNoise } from '../server/safety.ts'
import { digitsIn, doctorFor, isGoodbye, readBirthDate, readName, readPhone, readReason, isHalfAnswer, saidBirthDate, saidName, saidPhone, saidYes } from '../server/heard.ts'
import { Chunker, tidyHeard, forReading } from '../server/text.ts'

for (const t of [
  'I have chest pain', "My husband can't breathe", 'she is having trouble breathing', 'my chest hurts really bad', 'I think he is having a heart attack',
  "He's bleeding heavily", "the cut won't stop bleeding", 'my son passed out', 'she is unconscious', "my mother's face is drooping", 'my baby is having a seizure',
  'I want to kill myself', 'I am feeling suicidal', 'my daughter swallowed bleach', 'I took too many pills', 'his throat is closing', "he's choking", 'the baby is turning blue',
  'I have no appointment but I have chest pain', "I can’t breathe", 'shortness of breath since this morning', 'I am coughing up blood', "I'm not breathing well",
]) test(`emergency: ${t}`, () => assert.ok(isEmergency(t)))

for (const t of [
  'I would like to book an appointment', 'I have no chest pain', "I don't have any chest pain", 'my father had a heart attack last year', 'I need a follow-up after my heart attack',
  'I have a sore throat', 'my knee hurts', 'I want to book a blood test', 'she used to have trouble breathing', 'do you treat back pain', 'my nose was bleeding a little yesterday', 'I have a history of seizures',
  'can you move my appointment to the left', 'without any difficulty breathing',
]) test(`not an emergency: ${t}`, () => assert.ok(!isEmergency(t)))

test('listening noises do not interrupt, answers do', () => {
  for (const t of ['mm-hmm', 'Uh-huh.', 'um', 'Right.', '']) assert.ok(isListeningNoise(t), t)
  for (const t of ['yes', 'No', 'okay', '555', 'wait', 'um yes', 'stop']) assert.ok(!isListeningNoise(t), t)
  assert.ok(!isFiller('uh-huh')); assert.ok(isFiller('Um, uh')); assert.ok(!isFiller('5'))
})

const cut = (t: string) => { const out: string[] = []; const c = new Chunker(x => out.push(x)); for (const ch of t) c.push(ch); c.end(); return out }
test('speech is cut at natural places', () => {
  assert.deepEqual(cut('Dr. Ahmed is free at 2:30 PM. The fee is $40.50. Is that okay?'), ['Dr. Ahmed is free at 2:30 PM. ', 'The fee is $40.50. ', 'Is that okay? '])
  assert.equal(cut('I can offer you Tuesday at nine in the morning, or Wednesday at ten.')[0], 'I can offer you Tuesday at nine in the morning, ')
  assert.deepEqual(cut('Sure, one moment.'), ['Sure, one moment. '])
})
test('formatting never reaches the voice', () => assert.equal(cut('**Hello** 😀 [here](http://x.y)\n- one').join(''), 'Hello here one '))
test('spaced digits are joined on screen, other numbers are left alone', () => {
  assert.equal(forReading('Call 9 1 1 now. Phone 5 5 5, 0 1 4 2, born March 14, 1988 at 2:30 PM'), 'Call 911 now. Phone 555 0142, born March 14, 1988 at 2:30 PM')
  assert.equal(forReading('January 5 2 people'), 'January 5 2 people')
})
test('"the first one" is written as people say it', () => {
  assert.equal(tidyHeard('The 1st 1 works for me.'), 'The first one works for me.')
  assert.equal(tidyHeard('My 1st name is Laura'), 'My first name is Laura')
  assert.equal(tidyHeard('I was born on the 1st 1 9 9 0'), 'I was born on the 1st 1 9 9 0')
})
test('only numbers and dates the caller said are accepted', () => {
  assert.equal(digitsIn('June the fifth, nineteen ninety'), '51990')
  assert.equal(digitsIn('double five five, oh one four two'), '5550142')
  assert.equal(digitsIn('the 3rd of May two thousand and seven'), '32007')
  assert.equal(digitsIn('twenty third, nineteen eighty eight'), '231988')
  assert.ok(saidPhone(['It is 555', '0142.'], '5550142')); assert.ok(!saidPhone(['Laura Bennett'], '5550142'))
  assert.ok(saidBirthDate(['June the 5th 19 90.'], '1990-06-05')); assert.ok(saidBirthDate(['14/03/88'], '1988-03-14'))
  assert.ok(!saidBirthDate(['My number is 5550188'], '1990-12-12'))
})
test('clear answers are read exactly, unclear ones go to the AI model', () => {
  for (const [t, v] of [['Laura Bennett.', 'Laura Bennett'], ["My name is Mary Ann O'Neil", "Mary Ann O'Neil"], ["Yes, it's James Okafor.", 'James Okafor'], ['Laura', null], ['What for?', null], ['Can You wait', null], ['It is for my son Lucas Martin', null], ['Hello There', null]] as const) assert.equal(readName(t), v, t)
  for (const [t, v] of [['5550188.', '5550188'], ['Sure, my number is five five five, oh one double eight', '5550188'], ['555 01', null], ['5550188 but call after 5', null], ['Why do you need it?', null]] as const) assert.equal(readPhone(t), v, t)
  for (const [t, v] of [['June the 5th 19 90', '1990-06-05'], ['March fourteenth, nineteen eighty eight', '1988-03-14'], ["I was born on the 2nd of May, 2007", '2007-05-02'], ['June the 5th 19', null], ['1990', null], ['05/06/1990', null], ['June or July 5 1990', null]] as const) assert.equal(readBirthDate(t), v, t)
  assert.equal(readReason('My knee has been hurting for 2 weeks.'), 'My knee has been hurting for 2 weeks')
  for (const t of ['Actually can we do Friday', 'What do you mean?', 'Knee']) assert.equal(readReason(t), null, t)
  for (const t of ['Yes.', 'Yes, that is right. Thank you.', "That's correct", 'Yep, go ahead', 'Yes please']) assert.ok(saidYes(t), t)
  for (const t of ['No', 'Yes but at 3', "No, that's right", "That's not right", 'okay', 'Yes, my name is Nora', 'Is that right?', "It isn't right"]) assert.ok(!saidYes(t), t)
  assert.ok(saidName(['No, my first name is Laura'], 'Laura Bennett')); assert.ok(saidName(['L. A. U. R. A.'], 'Laura Bennett')); assert.ok(!saidName(['The first one'], 'John Doe'))
})
test('an answer that stops partway is recognised', () => {
  const NAME = "What is the patient's full name?", BORN = 'And the date of birth?', PHONE = "What's the best phone number?"
  for (const [t, q] of [['Laura.', NAME], ['March 14th.', BORN], ['June the 5th 19', BORN], ['555', PHONE]]) assert.ok(isHalfAnswer(t, q), t)
  for (const [t, q] of [['Laura Bennett', NAME], ['No.', NAME], ['Why?', NAME], ['Laura.', PHONE], ['June 5th 1990', BORN], ['5550188', PHONE], ['I forgot', PHONE]]) assert.ok(!isHalfAnswer(t, q), t)
})
test('goodbyes are recognised only when nothing else is said', () => {
  for (const t of ['Bye.', 'No, that is all. Thank you, bye.', "That's it, thanks", 'Okay, goodbye then']) assert.ok(isGoodbye(t), t)
  for (const t of ['No', 'Thank you', 'Bye the way, one more thing', 'Before I say goodbye, where do I park?', 'Is that all?']) assert.ok(!isGoodbye(t), t)
})
test('a named problem finds its doctor, and vague ones are left alone', () => {
  const doctors = [[1, 'General medicine'], [2, 'Children'], [3, 'Skin'], [4, 'Bones and joints']].map(([id, specialty]) => ({ id: Number(id), specialty: String(specialty) }))
  for (const [t, id] of [["I'd like to see someone about my knee", 4], ['My son has a rash', 2], ['I have a rash', 3], ['I feel unwell', undefined], ['My knee hurts but any doctor is fine', undefined], ['Can I come back tomorrow', undefined]] as const) assert.equal(doctorFor(t, doctors), id, t)
})
