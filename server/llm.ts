import { Agent, fetch } from 'undici'
import { config } from './config.ts'

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: any }
export type Msg =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: ToolCall[]; from?: string }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface Request {
  system: string
  messages: Msg[]
  tools?: object[]
  signal: AbortSignal
  onText?: (delta: string) => void
  /** The answer broke off. Return true if none of it has been spoken, and another model can start again. */
  onRestart?: () => boolean
  /** The model has started a tool call. */
  onTool?: () => void
}
export interface Answer { text: string; toolCalls: ToolCall[]; provider: string }

interface Provider {
  name: string; url: string; key: string; model: string; effort?: string; pausedUntil: number
  /** What is left of the free limits, as the provider last reported it. */
  tokensLeft: number; tokensPerMinute: number; tokensAt: number; tokensBack: number; requestsLeft: number; requestsBack: number
}

// Setting up a connection takes several round trips, so keep them open between turns.
const agent = new Agent({ keepAliveTimeout: 90_000, keepAliveMaxTimeout: 300_000, connect: { timeout: 5000 } })

const effortFor = (model: string) =>
  model.includes('gemini') ? 'minimal' : model.includes('gpt-oss') ? 'low' : model.includes('qwen') ? 'none' : undefined

const providers: Provider[] = [
  ...config.groq.models.map(model => ({ name: 'groq', url: config.groq.url, key: config.groq.key, model })),
  { name: 'gemini', ...config.gemini },
  ...(config.groq.lastResort === 'none' ? [] : [{ name: 'groq', url: config.groq.url, key: config.groq.key, model: config.groq.lastResort }]),
].filter(p => p.key).map(p => ({ ...p, effort: effortFor(p.model), pausedUntil: 0, tokensLeft: Infinity, tokensPerMinute: 0, tokensAt: 0, tokensBack: 0, requestsLeft: Infinity, requestsBack: 0 }))

export const llmReady = () => providers.length > 0
export const llmNames = () => providers.map(p => `${p.name} ${p.model}`)

/** Opens or refreshes the connection while the caller is still talking. Doesn't use up any AI requests. */
let warmed = 0
export function warmUp() {
  if (Date.now() - warmed < 20_000) return
  warmed = Date.now()
  for (const p of new Map(providers.map(p => [p.url, p])).values()) {
    fetch(`${p.url}/models`, { dispatcher: agent, headers: { authorization: `Bearer ${p.key}` }, signal: AbortSignal.timeout(5000) }).then(r => r.arrayBuffer()).catch(() => {})
  }
}

/** "1h40m48s", "21.1s" and "450ms" in milliseconds. */
function duration(t: string): number {
  let ms = 0
  for (const [, n, unit] of t.matchAll(/([\d.]+)(ms|h|m|s)/g)) ms += Number(n) * { ms: 1, s: 1000, m: 60_000, h: 3600_000 }[unit as 'ms']
  return ms
}

/** Forget rate-limit pauses. Used by the tests. */
export const unpauseAll = () => providers.forEach(p => { p.pausedUntil = 0; p.tokensLeft = p.requestsLeft = Infinity })

/** After this long with no answer, ask a second model too and use whichever is first. */
const HEDGE_MS = 900
const FIRST_OUTPUT_MS = 6000
const STALL_MS = 6000

/** Gemini insists on a signature on tool calls, including ones another model made. Other providers reject the extra field. */
function wireMessages(p: Provider, system: string, messages: Msg[]) {
  const out: any[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    const last = out.at(-1)
    if (m.role === 'user' && last.role === 'user') last.content += ` ${m.content}`
    else if (m.role === 'assistant') {
      if (!m.content.trim() && !m.tool_calls?.length) continue
      // The clinic speaks first on a call, but some models expect the user to.
      if (last.role === 'system') out.push({ role: 'user', content: '(The call connects.)' })
      if (last.role === 'assistant' && !last.tool_calls && !m.tool_calls) { last.content += ` ${m.content}`; continue }
      const { from, tool_calls, ...rest } = m
      const calls = tool_calls?.map((c, i) => {
        const { extra_content, ...call } = c
        if (p.name !== 'gemini') return call
        if (from === 'gemini') return c
        return i === 0 ? { ...call, extra_content: { google: { thought_signature: 'skip_thought_signature_validator' } } } : call
      })
      out.push(calls?.length ? { ...rest, content: rest.content || null, tool_calls: calls } : rest)
    } else out.push({ ...m })
  }
  return out
}

class ProviderError extends Error {
  status: number
  constructor(message: string, status = 0) { super(message); this.status = status }
}

/** Still allowed in a turn that has already asked the caller something. Anything else waits for the answer. */
const AFTER_QUESTION = new Set(['report_emergency', 'transfer_to_staff'])
/** How much more to read after a question, in case an urgent tool call follows it. */
const RUN_ON_CHARS = 40
/** Replies are short. Free limits count this as if it were used, so a high number means fewer calls. */
const MAX_TOKENS = 500

async function streamOnce(p: Provider, req: Request): Promise<Answer> {
  const began = Date.now()
  let firstAt = 0
  const ac = new AbortController()
  const onAbort = () => ac.abort()
  req.signal.addEventListener('abort', onAbort, { once: true })
  if (req.signal.aborted) ac.abort()
  let timer = setTimeout(() => ac.abort(new ProviderError('slow to answer')), FIRST_OUTPUT_MS)
  const alive = () => {
    clearTimeout(timer)
    timer = setTimeout(() => ac.abort(new ProviderError('stopped mid-answer')), STALL_MS)
  }
  try {
    const send = () => fetch(`${p.url}/chat/completions`, {
      method: 'POST', signal: ac.signal, dispatcher: agent,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.key}` },
      body: JSON.stringify({
        model: p.model, stream: true, temperature: 0.3, max_tokens: MAX_TOKENS,
        messages: wireMessages(p, req.system, req.messages),
        ...(req.tools?.length ? { tools: req.tools, tool_choice: 'auto' } : {}),
        ...(p.effort ? { reasoning_effort: p.effort } : {}),
      }),
    })
    let res = await send()
    if (res.status === 400 && p.effort) {
      const body = await res.text()
      if (!/reasoning|thinking/i.test(body)) throw new ProviderError(body.slice(0, 300), 400)
      p.effort = undefined
      res = await send()
    }
    const tokens = res.headers.get('x-ratelimit-remaining-tokens')
    if (tokens !== null) {
      p.tokensLeft = Number(tokens)
      p.tokensAt = Date.now()
      p.tokensPerMinute = Number(res.headers.get('x-ratelimit-limit-tokens') ?? 0)
      p.tokensBack = Date.now() + duration(res.headers.get('x-ratelimit-reset-tokens') ?? '')
      p.requestsLeft = Number(res.headers.get('x-ratelimit-remaining-requests') ?? Infinity)
      p.requestsBack = Date.now() + duration(res.headers.get('x-ratelimit-reset-requests') ?? '')
    }
    if (!res.ok || !res.body) {
      const body = await res.text()
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after')) || (/per.?day|daily/i.test(body) ? 600 : 30)
        p.pausedUntil = Date.now() + wait * 1000
      } else if (res.status === 401 || res.status === 403) p.pausedUntil = Date.now() + 60_000
      throw new ProviderError(`${res.status} ${body.slice(0, 300)}`, res.status)
    }

    let text = ''
    let finished = false
    let asked = false
    let ranOn = 0
    const calls: ToolCall[] = []
    const decoder = new TextDecoder()
    let buffer = ''
    const handle = (line: string) => {
      if (!line.startsWith('data:')) return
      const data = line.slice(5).trim()
      if (data === '[DONE]') { finished = true; return }
      const chunk = JSON.parse(data)
      if (chunk.error) throw new ProviderError(chunk.error.message ?? 'stream error')
      const choice = chunk.choices?.[0]
      if (!choice) return
      if (choice.finish_reason) finished = true
      const delta = choice.delta ?? {}
      if (delta.tool_calls?.length) req.onTool?.()
      if (delta.content) {
        // Asking a question ends the turn. Models sometimes run on, answering for the caller or asking three things at once.
        const q = req.tools?.length && !asked ? delta.content.indexOf('?') : -1
        const words = asked ? '' : q < 0 ? delta.content : delta.content.slice(0, q + 1)
        if (asked) ranOn += delta.content.length
        else if (q >= 0) { asked = true; ranOn = delta.content.length - q - 1 }
        if (words) { text += words; req.onText?.(words) }
      }
      for (const d of delta.tool_calls ?? []) {
        // Some providers leave out the index and send each call whole.
        const i = d.index ?? (d.id ? calls.length : Math.max(0, calls.length - 1))
        const c = (calls[i] ??= { id: d.id || `call_${Math.random().toString(36).slice(2, 11)}`, type: 'function', function: { name: '', arguments: '' } })
        if (d.function?.name) c.function.name = d.function.name
        if (d.function?.arguments) c.function.arguments += d.function.arguments
        if (d.extra_content) c.extra_content = d.extra_content
      }
    }
    for await (const bytes of res.body) {
      firstAt ||= Date.now()
      alive()
      buffer += decoder.decode(bytes, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop()!
      lines.forEach(handle)
      if (ranOn > RUN_ON_CHARS && !calls.length) { finished = true; buffer = ''; break }
    }
    if (buffer) handle(buffer)
    if (process.env.TIMING) console.log(`          [${p.model} (${p.requestsLeft} left today) first ${firstAt - began} ms, all ${Date.now() - began} ms${calls.length ? `, ${calls.map(c => c.function.name + c.function.arguments).join(' ')}` : ''}]`)
    // Some streams end without the closing marker. A whole sentence is good enough.
    if (asked || (!calls.length && /[.!?]\s*$/.test(text))) finished = true
    if (!finished) throw new ProviderError('the answer was cut off')
    return { text, toolCalls: calls.filter(c => c?.function.name && (!asked || AFTER_QUESTION.has(c.function.name))), provider: p.name }
  } catch (e) {
    throw ac.signal.reason instanceof ProviderError ? ac.signal.reason : e
  } finally {
    clearTimeout(timer)
    req.signal.removeEventListener('abort', onAbort)
  }
}

/** Roughly how much of the per-minute limit a request uses. */
const sizeOf = (req: Request) => (req.system.length + JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length) / 4 + MAX_TOKENS

/** The per-minute limit refills steadily, so part of it is back after a few seconds. */
const tokensNow = (p: Provider) => p.tokensBack <= Date.now() ? Infinity : p.tokensLeft + (Date.now() - p.tokensAt) / 60_000 * p.tokensPerMinute

/** Models with room left in their limits come first, in the order they are listed. */
function inOrder(req: Request): Provider[] {
  const now = Date.now()
  const size = sizeOf(req)
  const usable = (p: Provider) => p.pausedUntil <= now && (p.requestsLeft > 0 || p.requestsBack <= now) && tokensNow(p) >= size
  return [...providers].sort((a, b) => Number(usable(b)) - Number(usable(a)))
}

/**
 * Asks the first model. If it fails, or is slow to start, the next one is asked as well.
 * The first to produce anything wins and the others are stopped, so the caller never hears two answers.
 */
export function ask(req: Request): Promise<Answer> {
  const order = inOrder(req)
  if (!order.length) return Promise.reject(new ProviderError('No AI model key is set'))
  return new Promise((resolve, reject) => {
    const racers = new Map<Provider, AbortController>()
    let winner: Provider | null = null
    let next = 0
    let done = false
    let hedge: NodeJS.Timeout | undefined
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(hedge)
      req.signal.removeEventListener('abort', onAbort)
      for (const ac of racers.values()) ac.abort()
      fn()
    }
    const onAbort = () => finish(() => reject(new ProviderError('stopped')))
    const claim = (p: Provider) => {
      if (winner || done) return winner === p && !done
      winner = p
      clearTimeout(hedge)
      for (const [q, ac] of racers) if (q !== p) ac.abort()
      return true
    }
    const launch = () => {
      const p = order[next++]
      if (!p || done || winner) return
      const ac = new AbortController()
      racers.set(p, ac)
      clearTimeout(hedge)
      if (next < order.length) hedge = setTimeout(launch, HEDGE_MS)
      streamOnce(p, { ...req, signal: ac.signal, onText: d => { if (claim(p)) req.onText?.(d) }, onTool: () => { claim(p) } }).then(
        answer => { if (claim(p)) finish(() => resolve(answer)) },
        (e: Error) => {
          if (done || (winner && winner !== p)) return
          racers.delete(p)
          console.warn(`[ai] ${p.name} ${p.model} failed: ${e.message}`)
          // Words already spoken can't be taken back. A tool call that broke off can be asked again.
          if (winner === p && spoke && !req.onRestart?.()) { finish(() => reject(e)); return }
          winner = null
          spoke = false
          if (next < order.length) launch()
          else if (!racers.size) finish(() => reject(e))
        },
      )
    }
    let spoke = false
    const { onText } = req
    req = { ...req, onText: d => { spoke = true; onText?.(d) } }
    if (req.signal.aborted) { onAbort(); return }
    req.signal.addEventListener('abort', onAbort, { once: true })
    launch()
  })
}
