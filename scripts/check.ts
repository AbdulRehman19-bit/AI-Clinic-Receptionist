// Tests your keys against the real services and measures the delay: npm run check
import { setTimeout as sleep } from 'node:timers/promises'
import { config } from '../server/config.ts'
import { Stt, Tts } from '../server/speech.ts'

let ok = true
const pass = (t: string) => console.log(`  OK    ${t}`)
const fail = (t: string) => { ok = false; console.log(`  FAIL  ${t}`) }
const median = (n: number[]) => [...n].sort((a, b) => a - b)[Math.floor(n.length / 2)]

async function tryModel(name: string, url: string, key: string, model: string, effort?: string): Promise<number | null> {
  const times: number[] = []
  for (let i = 0; i < 3; i++) {
    const start = performance.now()
    const r = await fetch(`${url}/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model, stream: true, max_tokens: 500, ...(effort ? { reasoning_effort: effort } : {}),
        messages: [{ role: 'system', content: 'You are a clinic receptionist. Use the tool to look up free times.' }, { role: 'user', content: 'What is free on Friday?' }],
        tools: [{ type: 'function', function: { name: 'check_availability', description: 'Find free times', parameters: { type: 'object', properties: { day: { type: 'string' } }, required: ['day'] } } }],
      }),
    }).catch(e => e as Error)
    if (r instanceof Error || !r.ok) {
      const why = r instanceof Error ? r.message : `${r.status} ${(await r.text()).replace(/\s+/g, ' ').slice(0, 180)}`
      console.log(`  ----  ${name} ${model}: ${why}`)
      return null
    }
    let first = 0
    let text = ''
    for await (const b of r.body!) { first ||= performance.now() - start; text += Buffer.from(b).toString() }
    if (!text.includes('check_availability')) { console.log(`  ----  ${name} ${model}: answered, but did not use the tool`); return null }
    times.push(first)
  }
  pass(`${name} ${model}: starts answering in ${Math.round(median(times))} ms`)
  return median(times)
}

console.log('\nAI model')
if (!config.gemini.key && !config.groq.key) fail('No key yet. Add GEMINI_API_KEY to .env')
const jobs: Promise<{ provider: string; model: string; ms: number | null }>[] = []
if (config.gemini.key) {
  for (const model of new Set([config.gemini.model, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'])) {
    jobs.push(tryModel('Gemini', config.gemini.url, config.gemini.key, model, 'minimal').then(ms => ({ provider: 'gemini', model, ms })))
  }
}
if (config.groq.key) for (const model of config.groq.models) jobs.push(tryModel('Groq', config.groq.url, config.groq.key, model, model.includes('gpt-oss') ? 'low' : 'none').then(ms => ({ provider: 'groq', model, ms })))
const models = await Promise.all(jobs)
if (jobs.length && models.every(m => m.ms === null)) fail('No AI model worked.')
const best = models.filter(m => m.provider === 'gemini' && m.ms !== null).sort((a, b) => a.ms! - b.ms!)[0]
if (best && best.model !== config.gemini.model) console.log(`  Tip: ${best.model} was fastest. Set GEMINI_MODEL=${best.model} in .env to use it.`)

console.log('\nSpeech')
if (!config.deepgram.key) fail('No key yet. Add DEEPGRAM_API_KEY to .env')
else {
  const line = 'Hello, I would like to book an appointment for Friday morning.'
  const pieces: Buffer[] = []
  let start = 0
  let first = 0
  const spoken = await new Promise<boolean>(done => {
    const tts = new Tts({
      audio: (_g, pcm) => { first ||= performance.now() - start; pieces.push(pcm) },
      finished: () => { tts.close(); done(pieces.length > 0) },
      cannotSpeak: () => { tts.close(); done(false) },
    })
    // Wait for the connection, as in a call, so this measures speaking and not connecting.
    setTimeout(() => { start = performance.now(); tts.speak(1, line); tts.flush(1, true) }, 1500)
    setTimeout(() => done(false), 12_000).unref()
  })
  if (!spoken) fail('Speaking did not work. Check DEEPGRAM_API_KEY.')
  else {
    pass(`Speaking: first sound in ${Math.round(first)} ms`)
    const pcm24 = Buffer.concat(pieces)
    const n = Math.floor(pcm24.length / 2 * 2 / 3)
    const pcm16 = Buffer.alloc(n * 2 + 16000 * 2 * 3)
    for (let i = 0; i < n; i++) pcm16.writeInt16LE(pcm24.readInt16LE(Math.floor(i * 1.5) * 2), i * 2)
    let heard = ''
    let silence = 0
    const stt = new Stt({ start() {}, update() {}, eager() {}, resumed() {}, end: (t, s) => { heard ||= t; silence ||= s }, failed() {} }, [])
    const t0 = performance.now()
    for (let at = 0; at < pcm16.length && !heard; at += 2560) {
      stt.send(pcm16.subarray(at, at + 2560))
      await sleep(Math.max(0, (at / 2560 + 1) * 80 - (performance.now() - t0)))
    }
    await sleep(heard ? 0 : 1000)
    stt.close()
    if (/appointment/i.test(heard)) pass(`Hearing: understood "${heard}"${silence ? `, knew you had finished after ${silence} ms` : ''}`)
    else fail(`Hearing did not work. Heard: "${heard}"`)
  }
}
console.log(ok ? '\nEverything works. Start with: npm run dev\n' : '\nFix the items marked FAIL, then run this again.\n')
process.exit(ok ? 0 : 1)
