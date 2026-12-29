import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// While working on the pages, everything else goes to the Python server.
const server = 'http://localhost:3000'

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist' },
  server: { proxy: { '/api': server, '/ws': { target: server, ws: true } } },
})
