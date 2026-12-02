// SQLite metadata (node:sqlite, WAL) and its migrations, keyed by a version
// table: each entry of `migrations` runs once, in order, in one transaction.
import { DatabaseSync } from "node:sqlite"

const migrations: ReadonlyArray<string> = [
  `
  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    session_id TEXT NOT NULL,
    session_name TEXT,
    cwd TEXT,
    harness TEXT,
    last_seen INTEGER,
    activity TEXT,
    offline INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (host, session_id)
  );
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    project TEXT,
    head INTEGER NOT NULL,
    link_agent_id TEXT REFERENCES agents (id),
    link_conversation INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE versions (
    artifact_id TEXT NOT NULL REFERENCES artifacts (id),
    number INTEGER NOT NULL,
    author TEXT NOT NULL,
    message TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, number)
  );
  CREATE TABLE version_files (
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version, path),
    FOREIGN KEY (artifact_id, version) REFERENCES versions (artifact_id, number)
  );
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts (id),
    kind TEXT NOT NULL,
    version INTEGER,
    anchor TEXT,
    location TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX threads_by_artifact ON threads (artifact_id);
  CREATE TABLE deliveries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    agent_id TEXT NOT NULL REFERENCES agents (id),
    artifact_id TEXT NOT NULL REFERENCES artifacts (id),
    payload TEXT NOT NULL,
    state TEXT NOT NULL,
    lease_until INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX deliveries_queue ON deliveries (agent_id, state, seq);
  CREATE TABLE delivery_threads (
    delivery_id TEXT NOT NULL REFERENCES deliveries (id),
    thread_id TEXT NOT NULL REFERENCES threads (id),
    PRIMARY KEY (delivery_id, thread_id)
  );
  CREATE INDEX delivery_threads_by_thread ON delivery_threads (thread_id);
  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL REFERENCES threads (id),
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    context TEXT,
    delivery_id TEXT REFERENCES deliveries (id),
    at INTEGER NOT NULL
  );
  CREATE INDEX messages_by_thread ON messages (thread_id);
  `,
  // Browser sign-in (one-time login codes, sessions; both stored as sha256 of the secret) and
  // how often a delivery's lease expired without an ack.
  `
  CREATE TABLE login_codes (
    hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE TABLE browser_sessions (
    hash TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  ALTER TABLE deliveries ADD COLUMN expiries INTEGER NOT NULL DEFAULT 0;
  `
]

export const schemaVersion = migrations.length

/** Runs `body` in one IMMEDIATE transaction: all of it commits, or none. */
export const transaction = <A>(db: DatabaseSync, body: () => A): A => {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = body()
    db.exec("COMMIT")
    return result
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export const openDatabase = (path: string): DatabaseSync => {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA foreign_keys = ON")
  db.exec("PRAGMA busy_timeout = 5000")
  db.exec("PRAGMA synchronous = NORMAL")
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)")
  const row = db.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined
  const current = row?.version ?? 0
  if (current > migrations.length) {
    db.close()
    throw new Error(`the database is at schema ${current}, newer than this server (${migrations.length})`)
  }
  for (let index = current; index < migrations.length; index++) {
    transaction(db, () => {
      db.exec(migrations[index] ?? "")
      db.exec("DELETE FROM schema_version")
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(index + 1)
    })
  }
  return db
}
