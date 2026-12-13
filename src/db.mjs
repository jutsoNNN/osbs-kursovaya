import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'filelab.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      seq           INTEGER PRIMARY KEY AUTOINCREMENT,
      id            TEXT NOT NULL UNIQUE,
      state         TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed')),
      created_at    TEXT NOT NULL,
      started_at    TEXT,
      finished_at   TEXT,
      error_code    TEXT,
      error_message TEXT,
      params        TEXT NOT NULL,
      inputs        TEXT NOT NULL,
      results       TEXT NOT NULL DEFAULT '[]',
      summary       TEXT,
      pid           INTEGER
    );
    CREATE INDEX IF NOT EXISTS jobs_state_seq ON jobs (state, seq);
  `);
  return db;
}

// Короткая транзакция с немедленной блокировкой записи: выдача задания и смена состояния неделимы.
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* транзакция уже закрыта */ }
    throw error;
  }
}

export function toJob(row) {
  return {
    id: row.id,
    state: row.state,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
    inputs: JSON.parse(row.inputs).map(({ index, role, name, size }) => ({ index, role, name, size })),
    results: JSON.parse(row.results).map(({ name, size }) => ({
      name, size, url: `/api/jobs/${row.id}/results/${name}`,
    })),
    summary: row.summary ? JSON.parse(row.summary) : null,
  };
}
