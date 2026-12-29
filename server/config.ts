import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

export const ROOT = path.resolve(import.meta.dirname, '..')
const envPath = path.join(ROOT, '.env')

if (process.env.NODE_ENV !== 'test') {
  if (!existsSync(envPath)) {
    const password = randomBytes(9).toString('base64url')
    const text = readFileSync(path.join(ROOT, '.env.example'), 'utf8')
    writeFileSync(envPath, text.replace('STAFF_PASSWORD=', `STAFF_PASSWORD=${password}`))
  }
  process.loadEnvFile(envPath)
}

const env = (name: string, fallback = '') => (process.env[name] ?? '').trim() || fallback

export const config = {
  port: Number(env('PORT', '3000')),
  dataDir: env('DATA_DIR', path.join(ROOT, 'data')),
  timezone: env('CLINIC_TIMEZONE', Intl.DateTimeFormat().resolvedOptions().timeZone),
  staffUsername: env('STAFF_USERNAME', 'admin'),
  staffPassword: env('STAFF_PASSWORD'),
  deepgram: {
    key: env('DEEPGRAM_API_KEY'),
    url: env('DEEPGRAM_URL', 'wss://api.deepgram.com'),
    voice: env('VOICE', 'aura-2-thalia-en'),
  },
  gemini: {
    key: env('GEMINI_API_KEY'),
    url: env('GEMINI_URL', 'https://generativelanguage.googleapis.com/v1beta/openai'),
    model: env('GEMINI_MODEL', 'gemini-3.5-flash-lite'),
  },
  groq: {
    key: env('GROQ_API_KEY'),
    url: env('GROQ_URL', 'https://api.groq.com/openai/v1'),
    // Each model has its own free limits, so using two allows twice as many calls.
    models: env('GROQ_MODELS', 'openai/gpt-oss-120b,qwen/qwen3.8-27b').split(',').map(m => m.trim()).filter(Boolean),
    // Makes more mistakes, so it is used only when every other model is unavailable.
    lastResort: env('GROQ_LAST_RESORT', 'openai/gpt-oss-20b'),
  },
  // Start drafting a reply when the caller has probably finished. Uses more AI requests, saves delay.
  eagerReplies: env('EAGER_REPLIES', 'true') === 'true',
  maxLiveCalls: Number(env('MAX_LIVE_CALLS', '3')),
  maxCallMinutes: Number(env('MAX_CALL_MINUTES', '10')),
  silenceMs: Number(env('SILENCE_MS', '12000')),
  ringMs: Number(env('RING_MS', '30000')),
}
