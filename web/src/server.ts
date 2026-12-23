/** Start the app with the settings in the environment, and stop it cleanly. */

import { createApp, describe } from './app.ts'
import { readConfig, type Config } from './config.ts'
import { createDb } from './db.ts'
import { createStore } from './store.ts'

function settings(): Config {
  try {
    return readConfig(process.env)
  } catch (error) {
    // These messages name settings, never their values.
    console.error(`Not starting. ${(error as Error).message}.`)
    process.exit(1)
  }
}

const config = settings()
const db = createDb(config.databaseUrl, error => console.error(`database connection: ${describe(error)}`))
const store = createStore(db, config.maxRowsPerComputer, Date.now)
const server = createApp({ config, store })

server.listen(config.port, config.host, () => console.log(`Listening on port ${config.port}`))
// The database isn't touched here: it is asked first when someone signed in, or a computer, needs it.

let stopping = false
async function stop(): Promise<void> {
  if (stopping) return
  stopping = true
  // Cloud Run allows ten seconds.
  setTimeout(() => process.exit(1), 8_000).unref()
  server.close()
  server.closeIdleConnections()
  try {
    await store.flush()
    await db.end()
  } catch (error) {
    console.error(`stopping: ${describe(error)}`)
  }
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
