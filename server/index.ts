import { createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { ROOT, config } from './config.ts'
import { createApp } from './app.ts'
import { llmNames } from './llm.ts'

const production = process.argv.includes('--production')
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain' }

let pages: Parameters<typeof createApp>[0] = () => (_req, res) => { res.writeHead(503).end('Starting') }
const server = createApp(() => pages())

if (production) {
  const dist = path.join(ROOT, 'dist')
  if (!existsSync(path.join(dist, 'index.html'))) {
    console.error('Run "npm run build" first.')
    process.exit(1)
  }
  pages = () => (req, res) => {
    let wanted = '/'
    try { wanted = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname) } catch { /* A malformed address gets the front page. */ }
    const file = path.join(dist, path.normalize(wanted))
    const found = file.startsWith(dist + path.sep) && existsSync(file) && statSync(file).isFile() ? file : path.join(dist, 'index.html')
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(found)] ?? 'application/octet-stream', 'Cache-Control': found.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache' })
    createReadStream(found).pipe(res)
  }
} else {
  const { createServer } = await import('vite')
  const vite = await createServer({ root: ROOT, server: { middlewareMode: true, hmr: { server } }, appType: 'spa' })
  pages = () => (req, res) => vite.middlewares(req, res)
}

server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set a different PORT in .env.` : e)
  process.exit(1)
})
server.listen(config.port, '127.0.0.1', () => {
  console.log(`\n  Call page:       http://localhost:${config.port}`)
  console.log(`  Staff dashboard: http://localhost:${config.port}/staff   (sign-in details are in .env)\n`)
  console.log(`  Speech:   ${config.deepgram.key ? 'Deepgram' : 'no key yet, add DEEPGRAM_API_KEY to .env'}`)
  console.log(`  AI model: ${llmNames().join(', then ') || 'no key yet, add GROQ_API_KEY to .env'}\n`)
})
