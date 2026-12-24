/**
 * Postgres. Connections are short-lived and no statement is kept between them, so a
 * connection pooler can sit in front. Tables are created and upgraded behind a lock.
 */

import pg from 'pg'

// Times are whole milliseconds, well inside what a number holds exactly.
pg.types.setTypeParser(20, Number)

const MIGRATION_LOCK = 7_271_430

/** Add to the end; never change one that has run. */
const MIGRATIONS = [
  `
  CREATE TABLE computers (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL UNIQUE,
    key_hash text,
    created_at bigint NOT NULL,
    revoked_at bigint,
    last_sync_at bigint,
    items integer NOT NULL DEFAULT 0,
    bytes bigint NOT NULL DEFAULT 0
  );
  CREATE TABLE responses (
    id text PRIMARY KEY,
    computer_id integer NOT NULL REFERENCES computers(id),
    session_id text NOT NULL,
    subagent boolean NOT NULL,
    at bigint NOT NULL,
    model text,
    usage jsonb NOT NULL,
    skill text,
    task text
  );
  CREATE TABLE sessions (
    id text PRIMARY KEY,
    computer_id integer NOT NULL REFERENCES computers(id),
    title text,
    project text,
    model text,
    started_at bigint,
    last_activity_at bigint,
    status text NOT NULL,
    subagents integer NOT NULL,
    needs_input boolean NOT NULL,
    unread boolean NOT NULL
  );
  CREATE TABLE claims (
    id text PRIMARY KEY,
    computer_id integer NOT NULL REFERENCES computers(id),
    session_id text NOT NULL,
    kind text NOT NULL,
    result text,
    claimed_at bigint NOT NULL,
    reason text,
    evidence_url text,
    dismissed boolean NOT NULL
  );
  `,
  // What each project needs, as one computer last sent it. Replaced whole, so it can't grow.
  `
  CREATE TABLE project_needs (
    computer_id integer PRIMARY KEY REFERENCES computers(id),
    report jsonb NOT NULL
  );
  `,
]

export interface Db {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<T[]>
  /** All or nothing. */
  transaction<T>(work: (query: Db['query']) => Promise<T>): Promise<T>
  /** Resolves when the tables are up to date. Every query waits for it. */
  ready(): Promise<void>
  end(): Promise<void>
}

export function createDb(connectionString: string, onError: (error: unknown) => void): Db {
  const pool = new pg.Pool({
    connectionString,
    max: 4,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 20_000,
    query_timeout: 30_000,
  })
  // Without a listener, a dropped idle connection would end the process.
  pool.on('error', onError)

  async function inTransaction<T>(work: (query: Db['query']) => Promise<T>): Promise<T> {
    const client = await pool.connect()
    let broken = false
    try {
      await client.query('BEGIN')
      const value = await work(async (text, values) => (await client.query(text, values)).rows)
      await client.query('COMMIT')
      return value
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { broken = true })
      throw error
    } finally {
      client.release(broken)
    }
  }

  const migrate = () => inTransaction(async query => {
    await query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK])
    await query('CREATE TABLE IF NOT EXISTS web_schema (version integer PRIMARY KEY)')
    const [{ version }] = await query<{ version: number }>('SELECT COALESCE(MAX(version), 0) AS version FROM web_schema')
    for (let next = version; next < MIGRATIONS.length; next++) {
      await query(MIGRATIONS[next])
      await query('INSERT INTO web_schema (version) VALUES ($1)', [next + 1])
    }
  })

  let migrated: Promise<void> | null = null
  const ready = () => {
    migrated ??= migrate().catch(error => {
      migrated = null
      throw error
    })
    return migrated
  }

  return {
    ready,
    async query(text, values) {
      await ready()
      return (await pool.query(text, values)).rows
    },
    async transaction(work) {
      await ready()
      return inTransaction(work)
    },
    end: () => pool.end(),
  }
}
