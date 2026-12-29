import { useEffect, useRef } from 'react'
import type { CallState } from './call.ts'

const WHITE = '#ffffff', MINT = '#7fd1a8', STAFF = '#f5cd79', REST = '#3f6b5f'
/** How long sound takes to move one bar along. */
const STEP = 26
interface Level { at: number; mic: number; voice: number }

/**
 * The real loudness of both sides of the call. The receptionist's voice travels out from the middle,
 * and the caller's travels in from the edges towards her. While she thinks or the desk rings, the middle moves instead.
 */
export function Voice({ levels, state, ripple }: { levels: () => { mic: number; voice: number }; state: CallState; ripple: number }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const now = useRef(state)
  const wake = useRef(() => {})
  const rippled = useRef(0)
  useEffect(() => { now.current = state; wake.current() }, [state])
  useEffect(() => { rippled.current = performance.now(); wake.current() }, [ripple])

  useEffect(() => {
    const canvas = ref.current!
    const g = canvas.getContext('2d')!
    const still = matchMedia('(prefers-reduced-motion: reduce)')
    const past: Level[] = []
    let frame = 0, mic = 0, voice = 0, think = 0, ring = 0, ringFrom = 0, quietSince = 0

    const at = (delay: number, t: number, side: 'mic' | 'voice', hint: { i: number }) => {
      while (hint.i < past.length && t - past[hint.i].at < delay) hint.i++
      const older = past[hint.i], newer = past[hint.i - 1]
      if (!older) return 0
      if (!newer) return older[side]
      return newer[side] + (older[side] - newer[side]) * ((delay - (t - newer.at)) / (newer.at - older.at))
    }
    const draw = () => {
      const t = performance.now()
      const s = now.current
      const live = s !== 'idle' && s !== 'ended'
      const l = live ? levels() : { mic: 0, voice: 0 }
      // Rise fast and fall slowly, the way loudness is heard.
      mic += (l.mic - mic) * (l.mic > mic ? 0.55 : 0.16)
      voice += (l.voice - voice) * (l.voice > voice ? 0.55 : 0.16)
      past.unshift({ at: t, mic, voice })
      while (past.length > 2 && t - past.at(-1)!.at > 3000) past.pop()
      const ringing = s === 'ringing' || s === 'connecting'
      if (ringing && ring < 0.02) ringFrom = t
      think += ((s === 'thinking' ? 1 : 0) - think) * 0.14
      ring += ((ringing ? 1 : 0) - ring) * 0.12

      const dpr = devicePixelRatio
      const w = canvas.width, h = canvas.height
      const bar = 4 * dpr, space = 8 * dpr
      const half = Math.floor(w / space / 2)
      const calm = still.matches
      const speaker = s === 'staff' ? STAFF : WHITE
      const out = { i: 0 }
      const mics: number[] = []
      const inward = { i: 0 }
      for (let d = half; d >= 0; d--) mics[d] = calm ? mic * (d / half) : at((half - d) * STEP, t, 'mic', inward)
      g.clearRect(0, 0, w, h)
      const put = (d: number, size: number, color: string) => {
        g.fillStyle = color
        for (const x of d ? [w / 2 - d * space, w / 2 + d * space] : [w / 2]) {
          g.beginPath()
          g.roundRect(x - bar / 2, h / 2 - size / 2, bar, size, bar / 2)
          g.fill()
        }
      }
      for (let d = 0; d <= half; d++) {
        const far = d / half
        let v = (calm ? voice * (1 - far) : at(d * STEP, t, 'voice', out)) * (1 - far * 0.55)
        if (!calm) {
          if (think > 0.01) v = Math.max(v, think * 0.2 * Math.exp(-((d / 7) ** 2)) * (0.55 + 0.45 * Math.sin(t / 130 - d * 0.75)))
          // One wave from the middle when the page opens, or the caller reaches for the call button.
          const since = (t - rippled.current) / 1500
          if (s === 'idle' && since < 1) for (const [late, tall] of [[0, 0.62], [0.1, 0.38], [0.18, 0.5]]) v = Math.max(v, tall * (1 - since) * Math.exp(-(((d - (since - late) * half * 1.3) / 1.6) ** 2)))
          if (ring > 0.01) {
            const wave = ((t - ringFrom) % 1700) / 1700
            v = Math.max(v, ring * 0.34 * (1 - wave) * Math.exp(-(((d - wave * half) / 2.6) ** 2)))
          }
        }
        const m = mics[d] * (0.5 + far * 0.5)
        const big = Math.max(v, m)
        put(d, Math.max(bar, big * h * 0.94), big < 0.015 ? REST : m > v ? MINT : speaker)
      }
      const busy = live || mic + voice + think + ring > 0.02
      if (busy) quietSince = t
      // Let the last sound travel off the edge, then stop using the processor.
      frame = busy || t - quietSince < 2500 ? requestAnimationFrame(draw) : 0
    }
    wake.current = () => { quietSince = performance.now(); if (!frame) frame = requestAnimationFrame(draw) }
    const watch = new ResizeObserver(() => {
      canvas.width = canvas.clientWidth * devicePixelRatio
      canvas.height = canvas.clientHeight * devicePixelRatio
      wake.current()
    })
    watch.observe(canvas)
    return () => { cancelAnimationFrame(frame); frame = 0; wake.current = () => {}; watch.disconnect() }
  }, [levels])
  return <canvas ref={ref} className="voice" aria-hidden="true" />
}
