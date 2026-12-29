import { useEffect, useRef } from 'react'

/** Draws the real loudness of both sides of the call: the receptionist above the line, the caller below. */
export function Voice({ levels, live }: { levels: () => { mic: number; voice: number }; live: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const g = canvas.getContext('2d')!
    const past: { mic: number; voice: number }[] = []
    let frame = 0
    let n = 0
    const fit = () => {
      canvas.width = canvas.clientWidth * devicePixelRatio
      canvas.height = canvas.clientHeight * devicePixelRatio
      if (!live) draw()
    }
    const draw = () => {
      if (live && n++ % 2 === 0) past.unshift(levels())
      const { width: w, height: h } = canvas
      const bar = 3 * devicePixelRatio
      const gap = 3 * devicePixelRatio
      const count = Math.floor(w / (bar + gap))
      past.length = Math.min(past.length, count)
      g.clearRect(0, 0, w, h)
      const mid = h * 0.5
      for (let i = 0; i < count; i++) {
        const x = w - (i + 1) * (bar + gap)
        const p = past[i] ?? { mic: 0, voice: 0 }
        g.fillStyle = '#ffffff'
        g.fillRect(x, mid - Math.max(devicePixelRatio, p.voice * mid * 0.95), bar, Math.max(devicePixelRatio, p.voice * mid * 0.95))
        g.fillStyle = '#7fd1a8'
        g.fillRect(x, mid + devicePixelRatio, bar, Math.max(devicePixelRatio, p.mic * mid * 0.95))
      }
      if (live) frame = requestAnimationFrame(draw)
    }
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(canvas)
    if (live) draw()
    return () => { cancelAnimationFrame(frame); watch.disconnect() }
  }, [live, levels])
  return <canvas ref={ref} className="voice" aria-hidden="true" />
}
