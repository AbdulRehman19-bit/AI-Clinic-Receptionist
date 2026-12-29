/** Removes formatting a voice would read out or stumble on. */
export function forSpeech(t: string): string {
  return t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_#`~]+/g, '').replace(/^\s*[-•]\s+/gm, '').replace(/\s*\n+\s*/g, ' ').replace(/\p{Extended_Pictographic}/gu, '').replace(/ {2,}/g, ' ')
}

/** Digits are spaced out so the voice reads them one by one. On screen they belong together: "5 5 5, 0 1 4 2" is "555 0142". */
export const forReading = (t: string) => t.replace(/\b\d(?: \d)+(?:, \d(?: \d)+)*\b/g, m => m.replace(/\D/g, '').length < 3 ? m : m.replace(/(\d) (?=\d)/g, '$1').replace(/, /g, ' '))

const ORDINALS: Record<string, string> = { '1st': 'first', '2nd': 'second', '3rd': 'third' }
/** Speech recognition writes "the first one" as "the 1st 1". */
export const tidyHeard = (t: string) => t.replace(/\b(1st|2nd|3rd) 1\b(?! \d)/gi, (_, n) => `${ORDINALS[n.toLowerCase()]} one`).replace(/\b1st (?=(name|time|thing|visit|appointment|available|slot|option)\b)/gi, 'first ').replace(/\b(that|this|last|earlier|later|next) 1\b(?! \d)/gi, '$1 one')

const ABBREVIATION = /\b(dr|mr|mrs|ms|st|no|vs|a\.m|p\.m)\.$/i

/** Cuts the model's stream into pieces to speak. The first piece is short so speech starts early. */
export class Chunker {
  private buffer = ''
  private first = true
  private emit: (text: string) => void
  constructor(emit: (text: string) => void) { this.emit = emit }

  push(delta: string) {
    this.buffer += delta
    for (;;) {
      const cut = this.findCut()
      if (cut < 0) return
      this.out(this.buffer.slice(0, cut))
      this.buffer = this.buffer.slice(cut)
    }
  }

  private findCut(): number {
    // Only cut before a space: "2:30", "Dr. Ahmed" and "$40.50" must stay whole.
    const ends = /[.!?]["')]*\s|[,;:—]\s|\n/g
    for (let m; (m = ends.exec(this.buffer));) {
      const end = m.index + m[0].length
      const soft = /^[,;:—]/.test(m[0])
      if (soft && !(this.first && m.index >= 24)) continue
      if (ABBREVIATION.test(this.buffer.slice(0, m.index + 1))) continue
      return end
    }
    return -1
  }

  private out(raw: string) {
    const text = forSpeech(raw)
    if (!text.trim()) return
    this.first = false
    this.emit(text.replace(/\s*$/, ' '))
  }

  end() {
    this.out(this.buffer)
    this.buffer = ''
  }
}
