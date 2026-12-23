/**
 * For trying the app on one machine: the normal app, with a clock that can be moved
 * forward, to see how it looks when a computer has been quiet. The minutes to add are
 * read from the file named by CLOCK_FILE. Not part of the built app or the container.
 */
import { readFileSync } from 'node:fs'
import { createApp } from '../../src/app.ts'
import { readConfig } from '../../src/config.ts'
import { createDb } from '../../src/db.ts'
import { createStore } from '../../src/store.ts'

const now = () => {
  let minutes = 0
  try {
    minutes = Number(readFileSync(process.env.CLOCK_FILE!, 'utf8')) || 0
  } catch {
    // No file: the real time.
  }
  return Date.now() + minutes * 60_000
}

const config = readConfig(process.env)
const db = createDb(config.databaseUrl, () => {})
const store = createStore(db, config.maxRowsPerComputer, now)
createApp({ config, store, now }).listen(config.port, '127.0.0.1')
process.on('SIGTERM', () => {
  store.flush().finally(() => process.exit(0))
})
