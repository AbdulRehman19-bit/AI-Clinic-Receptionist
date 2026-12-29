export type PlayerEvent = { t: 'playing' | 'pos' | 'done'; gen: number; ms?: number }

/** The microphone and speaker for one call. Used by callers and by staff who join a call. */
export class Phone {
  private ctx: AudioContext
  private player?: AudioWorkletNode
  private stream?: MediaStream
  private inLevel?: AnalyserNode
  private outLevel?: AnalyserNode
  private ring?: number
  private samples = new Float32Array(512)

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' })
  }

  async start(onPlayer: (e: PlayerEvent) => void) {
    await this.ctx.resume()
    await Promise.all([this.ctx.audioWorklet.addModule('/worklets/player.js'), this.ctx.audioWorklet.addModule('/worklets/mic.js')])
    this.player = new AudioWorkletNode(this.ctx, 'player', { numberOfInputs: 0, outputChannelCount: [2] })
    this.player.port.onmessage = e => onPlayer(e.data)
    this.outLevel = this.ctx.createAnalyser()
    this.outLevel.fftSize = 512
    this.player.connect(this.outLevel).connect(this.ctx.destination)
  }

  async openMic(onAudio: (pcm: ArrayBuffer) => void, onLost?: () => void) {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
    // Fires when the device is unplugged or its permission is taken away, not when the call closes it.
    this.stream.getAudioTracks()[0]?.addEventListener('ended', () => onLost?.())
    const source = this.ctx.createMediaStreamSource(this.stream)
    const mic = new AudioWorkletNode(this.ctx, 'mic', { numberOfOutputs: 0 })
    mic.port.onmessage = e => onAudio(e.data)
    this.inLevel = this.ctx.createAnalyser()
    this.inLevel.fftSize = 512
    source.connect(this.inLevel)
    source.connect(mic)
  }

  mute(on: boolean) { this.stream?.getAudioTracks().forEach(t => { t.enabled = !on }) }

  /** A packet from the server: reply number, sample rate, then sound. */
  play(packet: ArrayBuffer) {
    const v = new DataView(packet)
    const pcm = packet.slice(8)
    this.player?.port.postMessage({ t: 'audio', gen: v.getUint32(0, true), rate: v.getUint32(4, true), pcm }, [pcm])
  }
  tell(t: 'pause' | 'resume' | 'clear' | 'end', gen?: number) { this.player?.port.postMessage({ t, gen }) }

  hold(on: boolean) {
    clearInterval(this.ring)
    this.ring = undefined
    if (!on) return
    const beep = () => {
      for (const [f, at] of [[440, 0], [554, 0.22]]) {
        const o = this.ctx.createOscillator()
        const g = this.ctx.createGain()
        const t = this.ctx.currentTime + at
        o.frequency.value = f
        g.gain.setValueAtTime(0, t)
        g.gain.linearRampToValueAtTime(0.05, t + 0.03)
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5)
        o.connect(g).connect(this.ctx.destination)
        o.start(t)
        o.stop(t + 0.55)
      }
    }
    beep()
    this.ring = window.setInterval(beep, 2600)
  }

  private level(a?: AnalyserNode): number {
    if (!a) return 0
    a.getFloatTimeDomainData(this.samples)
    let sum = 0
    for (const s of this.samples) sum += s * s
    return Math.min(1, Math.sqrt(sum / this.samples.length) * 4.5)
  }
  levels() { return { mic: this.level(this.inLevel), voice: this.level(this.outLevel) } }

  close() {
    this.hold(false)
    this.stream?.getTracks().forEach(t => t.stop())
    if (this.ctx.state !== 'closed') void this.ctx.close()
  }
}
