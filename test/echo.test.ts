import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Loudness, isClearWord, splitEcho } from '../server/echo.ts'

const HOURS = 'We are open Monday to Friday from nine in the morning until seven in the evening. Parking is free.'

test('her own voice is recognised, even half heard or misheard', () => {
  for (const heard of ['We are open Monday', 'We are open Mon', 'Friday from 9 in the morning until 7', 'open Monday to friday for nine in the morning', 'parking is free']) {
    const r = splitEcho(heard, HOURS)
    assert.ok(r.matched >= 3, `${heard}: ${r.matched}`); assert.equal(r.rest.trim(), '', heard)
  }
})

test('what the caller adds after an echo is kept, word for word', () => {
  assert.equal(splitEcho('We are open Monday to Friday sorry, do you do X-rays?', HOURS).rest, 'sorry, do you do X-rays?')
  assert.equal(splitEcho('Is that right? Yes, that is right.', 'Phone 5 5 5, 0 1 8 8. Is that right?').rest, 'Yes, that is right.')
})

test('ordinary replies are not mistaken for an echo', () => {
  for (const heard of ['Can I bring my son on Saturday?', 'What about the weekend', 'No, I need to cancel it']) assert.equal(splitEcho(heard, HOURS).rest, heard)
})

test('clear short words count, stray ones do not', () => {
  for (const t of ['Stop.', 'yes', 'No!', '5 5 5']) assert.ok(isClearWord(t), t)
  for (const t of ['the', 'clinic', 'you']) assert.ok(!isClearWord(t), t)
})

test('quiet speech counts as background only once the caller has been heard', () => {
  const frame = (v: number) => { const b = Buffer.alloc(2560); for (let i = 0; i < 1280; i++) b.writeInt16LE(i % 2 ? v : -v, i * 2); return b }
  const l = new Loudness()
  for (let i = 0; i < 12; i++) l.add(frame(400)); assert.equal(l.isBackground(), false)
  for (let i = 0; i < 40; i++) l.add(frame(6000)); l.learn()
  for (let i = 0; i < 15; i++) l.add(frame(400)); assert.equal(l.isBackground(), true)
  for (let i = 0; i < 15; i++) l.add(frame(5000)); assert.equal(l.isBackground(), false)
})
