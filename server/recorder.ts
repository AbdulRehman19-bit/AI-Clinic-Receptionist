import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { config } from './config.ts'

const RATE = 16000

/** Builds a stereo recording on one timeline: caller on the left, clinic on the right. */
export class Recorder {
  private started = Date.now()
  private left: Int16Array
  private right: Int16Array
  private leftEnd = 0
  private rightEnd = 0
  private used = 0

  constructor() {
    this.left = new Int16Array(RATE * 60)
    this.right = new Int16Array(RATE * 60)
  }

  private now() { return Math.floor((Date.now() - this.started) * RATE / 1000) }

  private room(n: number) {
    if (n <= this.left.length) return
    const size = Math.max(n, this.left.length * 2)
    for (const side of ['left', 'right'] as const) {
      const bigger = new Int16Array(size)
      bigger.set(this[side])
      this[side] = bigger
    }
  }

  caller(pcm: Buffer) {
    const n = pcm.length >> 1
    const now = this.now()
    let at = this.leftEnd
    if (at < now - n - RATE / 2) at = now - n
    this.room(at + n)
    for (let i = 0; i < n; i++) this.left[at + i] = pcm.readInt16LE(i * 2)
    this.leftEnd = at + n
    this.used = Math.max(this.used, this.leftEnd)
  }

  clinic(pcm: Buffer, rate: number) {
    const inCount = pcm.length >> 1
    const n = Math.floor(inCount * RATE / rate)
    const at = Math.max(this.rightEnd, this.now())
    this.room(at + n)
    for (let i = 0; i < n; i++) this.right[at + i] = pcm.readInt16LE(Math.floor(i * rate / RATE) * 2)
    this.rightEnd = at + n
    this.used = Math.max(this.used, this.rightEnd)
  }

  /** The caller interrupted, so audio that was queued past this moment was never heard. */
  cut() {
    const now = this.now()
    if (this.rightEnd > now) this.right.fill(0, now, this.rightEnd)
    this.rightEnd = Math.min(this.rightEnd, now)
    this.used = Math.max(this.leftEnd, this.rightEnd)
  }

  async save(id: string): Promise<boolean> {
    if (this.used < RATE) return false
    const out = Buffer.alloc(44 + this.used * 4)
    out.write('RIFF', 0); out.writeUInt32LE(36 + this.used * 4, 4); out.write('WAVEfmt ', 8)
    out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(2, 22); out.writeUInt32LE(RATE, 24)
    out.writeUInt32LE(RATE * 4, 28); out.writeUInt16LE(4, 32); out.writeUInt16LE(16, 34)
    out.write('data', 36); out.writeUInt32LE(this.used * 4, 40)
    for (let i = 0; i < this.used; i++) {
      out.writeInt16LE(this.left[i], 44 + i * 4)
      out.writeInt16LE(this.right[i], 46 + i * 4)
    }
    await writeFile(path.join(config.dataDir, 'recordings', `${id}.wav`), out)
    return true
  }
}
