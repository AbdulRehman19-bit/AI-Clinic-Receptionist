// Plays pieces of speech back to back. Can pause, resume and stop within a few milliseconds, without clicks.
class Player extends AudioWorkletProcessor {
  constructor() {
    super()
    this.reset(0)
    this.paused = false
    this.gain = 1
    this.dropping = false
    this.tick = 0
    this.port.onmessage = ({ data: m }) => {
      if (m.t === 'audio') {
        if (m.gen !== this.gen) this.reset(m.gen)
        this.queue.push({ pcm: new Int16Array(m.pcm), step: m.rate / sampleRate })
      } else if (m.t === 'pause') this.paused = true
      else if (m.t === 'resume') this.paused = false
      else if (m.t === 'clear') { this.dropping = true; this.paused = false }
      else if (m.t === 'end') { if (m.gen !== this.gen) this.reset(m.gen); this.ending = true }
    }
  }
  reset(gen) {
    this.gen = gen
    this.queue = []
    this.at = 0
    this.played = 0
    this.started = false
    this.ending = false
    this.dropping = false
    this.gain = 1
  }
  process(_in, [output]) {
    const out = output[0]
    const fade = 1 / (sampleRate * 0.008)
    for (let i = 0; i < out.length; i++) {
      const quiet = this.paused || this.dropping
      this.gain = quiet ? Math.max(0, this.gain - fade) : Math.min(1, this.gain + fade)
      if (quiet && this.gain === 0) {
        if (this.dropping) { const g = this.gen; this.reset(g); this.gen = -1 }
        out[i] = 0
        continue
      }
      const piece = this.queue[0]
      if (!piece) { out[i] = 0; continue }
      if (!this.started) { this.started = true; this.port.postMessage({ t: 'playing', gen: this.gen }) }
      const k = Math.floor(this.at)
      const a = piece.pcm[k]
      const b = k + 1 < piece.pcm.length ? piece.pcm[k + 1] : this.queue[1]?.pcm[0] ?? a
      out[i] = (a + (b - a) * (this.at - k)) / 32768 * this.gain
      this.at += piece.step
      this.played += 1000 / sampleRate
      if (this.at >= piece.pcm.length) { this.at -= piece.pcm.length; this.queue.shift() }
    }
    for (let c = 1; c < output.length; c++) output[c].set(out)
    if (this.ending && !this.queue.length) { this.ending = false; this.port.postMessage({ t: 'done', gen: this.gen, ms: this.played }) }
    else if (this.started && !this.paused && ++this.tick % 40 === 0 && this.queue.length) this.port.postMessage({ t: 'pos', gen: this.gen, ms: this.played })
    return true
  }
}
registerProcessor('player', Player)
