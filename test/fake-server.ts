// Runs the whole app with stand-in speech and AI, for checking the screens without keys: node test/fake-server.ts
import { fakeAi, fakeDeepgram } from './helpers.ts'
import path from 'node:path'

const dg = await fakeDeepgram()
const ai = await fakeAi((m, body) => {
  if (!body.tools) return { text: 'The caller booked a visit for knee pain and asked about parking.' }
  const last = m.at(-1)
  if (last.role === 'tool') {
    const r = JSON.parse(last.content)
    if (r.free) return { text: `${r.offer}. Which suits you?`, delay: 250 }
    return { text: r.next ?? r.error ?? 'Done.' }
  }
  const t = String(m.filter((x: any) => x.role === 'user').at(-1).content).toLowerCase()
  if (/person|human/.test(t)) return { tools: [{ name: 'transfer_to_staff', args: { reason: 'asked for a person' } }] }
  if (/knee|appointment|visit/.test(t)) return { tools: [{ name: 'check_availability', args: { doctor_id: 4 } }], delay: 250 }
  if (/first|book/.test(t)) {
    const slot = JSON.parse(m.filter((x: any) => x.role === 'tool').at(-1).content).free[0].start
    return { tools: [{ name: 'prepare_booking', args: { doctor_id: 4, start: slot, patient_name: 'Emily Carter', phone: '5550142', date_of_birth: '1988-03-14', reason: 'Knee pain' } }] }
  }
  if (/yes/.test(t)) return { tools: [{ name: 'confirm_change', args: {} }] }
  if (/bye/.test(t)) return { text: 'Thank you for calling. Goodbye.', tools: [{ name: 'end_call', args: {} }] }
  return { text: 'Parking is free behind the building, with the entrance on Mill Lane. Can I help with anything else?', delay: 300 }
})
Object.assign(process.env, { DEEPGRAM_URL: dg.url, DEEPGRAM_API_KEY: 'x', GROQ_URL: ai.url, GROQ_API_KEY: 'x', GEMINI_URL: ai.url, GEMINI_API_KEY: 'x', RING_MS: '20000', CLINIC_TIMEZONE: Intl.DateTimeFormat().resolvedOptions().timeZone })
const { createApp } = await import('../server/app.ts')
const { createServer } = await import('vite')
let pages: any = (_q: any, r: any) => r.end()
const server = createApp(() => pages)
const vite = await createServer({ root: path.resolve(import.meta.dirname, '..'), server: { middlewareMode: true, hmr: { server } }, appType: 'spa' })
pages = vite.middlewares
server.listen(3100, '127.0.0.1', () => console.log('http://localhost:3100'))
