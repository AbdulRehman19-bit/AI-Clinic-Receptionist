// Without headphones, the receptionist's own voice can leak back into the microphone and be recognised as the caller.
// Browsers remove most of it, but not always, so her own words are also recognised here and taken out.

const NUMBER: Record<string, string> = Object.fromEntries('zero one two three four five six seven eight nine ten eleven twelve'.split(' ').map((w, i) => [w, String(i)]))
const wordsOf = (t: string) => (t.toLowerCase().replace(/[’`]/g, "'").match(/[\p{L}\d']+/gu) ?? []).map(w => NUMBER[w] ?? w)

/** The same word, allowing for a word that is still being heard and small mishearings. */
function same(heard: string, said: string, last: boolean): boolean {
  if (heard === said) return true
  if (last && heard.length >= 2 && said.startsWith(heard)) return true
  if (heard.length < 4 || said.length < 4) return false
  const stem = Math.min(heard.length, said.length) - 1
  return heard.slice(0, stem) === said.slice(0, stem)
}

export interface Split { matched: number; total: number; rest: string }

/** Splits what was heard into the receptionist's own words at the start, and whatever the caller added after them. */
export function splitEcho(heard: string, said: string): Split {
  const h = wordsOf(heard)
  const s = wordsOf(said)
  let best = { matched: 0, end: 0 }
  for (let start = 0; start < s.length; start++) {
    if (!h.length || !(same(h[0], s[start], h.length === 1) || (h[1] && same(h[1], s[start], h.length === 2)))) continue
    let at = start
    let matched = 0
    let end = 0
    let missed = 0
    for (let i = 0; i < h.length; i++) {
      let hit = -1
      // After a few misheard words, look further ahead, but only for a word that is long enough to be sure of.
      for (let j = at; j < Math.min(s.length, at + 4 + missed * 2); j++) if (same(h[i], s[j], i === h.length - 1) && (missed < 2 || h[i].length >= 4)) { hit = j; break }
      if (hit < 0) { missed++; continue }
      at = hit + 1
      matched++
      end = i + 1
      missed = 0
    }
    if (matched > best.matched) best = { matched, end }
  }
  // A few words in common is normal conversation; most of them in the same order is not.
  if (best.matched < best.end * 0.6) best = { matched: 0, end: 0 }
  // Find where the caller's own words begin in the original text.
  const spans = [...heard.replace(/[’`]/g, "'").matchAll(/[\p{L}\d']+/gu)]
  const rest = best.end < spans.length ? heard.slice(spans[best.end].index) : ''
  return { matched: best.matched, total: h.length, rest: best.matched ? rest : heard }
}

/** Short words worth stopping for, even when the rest was only echo. */
export const isClearWord = (t: string) => /^(yes|yeah|no|nope|stop|wait|hold on|sorry|hello|excuse me|help|bye|goodbye|thanks|okay|ok|\d[\d ]*)[.,!? -]*$/i.test(t.trim())

/** How loud the microphone has been, to tell the caller from a television across the room. */
export class Loudness {
  private frames: number[] = []
  /** How loud the caller usually is, once they have spoken. */
  private usual = 0

  add(pcm: Buffer) {
    let sum = 0
    const n = pcm.length >> 1
    for (let i = 0; i < n; i += 4) { const v = pcm.readInt16LE(i * 2); sum += v * v }
    this.frames.push(Math.sqrt(sum / Math.max(1, n / 4)))
    if (this.frames.length > 60) this.frames.shift()
  }
  private peak(frames: number) {
    const f = this.frames.slice(-frames).sort((a, b) => b - a)
    return f[Math.min(2, f.length - 1)] ?? 0
  }
  /** The caller just finished a turn while the receptionist was quiet. */
  learn() {
    const now = this.peak(40)
    this.usual = this.usual ? this.usual * 0.6 + now * 0.4 : now
  }
  describe() { return `level ${Math.round(this.peak(12))} of ${Math.round(this.usual)}` }
  /** Much quieter than the caller normally is. */
  isBackground() { return this.usual > 0 && this.peak(12) < this.usual * 0.3 }
}
