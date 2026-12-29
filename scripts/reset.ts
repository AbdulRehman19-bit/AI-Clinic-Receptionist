// Deletes the demo database and recordings. The sample data is created again on the next start.
import { rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { config } from '../server/config.ts'

const probe = createConnection(config.port, '127.0.0.1')
probe.on('connect', () => { console.error('Stop the server first (Ctrl+C), then run this again.'); process.exit(1) })
probe.on('error', () => {
  for (const f of ['clinic.db', 'clinic.db-wal', 'clinic.db-shm', 'recordings']) rmSync(`${config.dataDir}/${f}`, { recursive: true, force: true })
  console.log('Demo data cleared. Start the server to create fresh sample data.')
})
