// Turns the microphone into 16 kHz 16-bit audio, in 80 ms pieces.
class Mic extends AudioWorkletProcessor {
  constructor() {
    super()
    this.step = sampleRate / 16000
    this.out = new Int16Array(1280)
    this.n = 0
    this.sum = 0
    this.weight = 0
  }
  process([input]) {
    const x = input[0]
    if (!x) return true
    for (let i = 0; i < x.length; i++) {
      // Average the input samples that fall inside each output sample, sharing the one on the boundary.
      const room = this.step - this.weight
      if (room > 1) { this.sum += x[i]; this.weight += 1; continue }
      this.sum += x[i] * room
      const v = Math.max(-1, Math.min(1, this.sum / this.step))
      this.out[this.n++] = v * 32767
      this.weight = 1 - room
      this.sum = x[i] * this.weight
      if (this.n === this.out.length) {
        this.port.postMessage(this.out.buffer, [this.out.buffer])
        this.out = new Int16Array(1280)
        this.n = 0
      }
    }
    return true
  }
}
registerProcessor('mic', Mic)
