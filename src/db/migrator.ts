import { SQLITE_MIGRATION_001, SQLITE_PRAGMAS } from './schema';
import type { SqliteDriver } from './types';

const CURRENT_SCHEMA_VERSION = 4;

/**
 * Applies SQLite safety PRAGMAs (`foreign_keys = ON`, `WAL`, `busy_timeout`)
 * and runs idempotent schema migrations.
 */
export async function initializeLocalDatabase(db: SqliteDriver): Promise<void> {
  await db.execAsync(SQLITE_PRAGMAS);

  // Ensure sync_state exists before checking schema_version
  await db.execAsync(
    `CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  );

  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM sync_state WHERE key = 'schema_version';`,
  );
  const currentVersion = row ? Number.parseInt(row.value, 10) : 0;

  if (currentVersion < 1) {
    await db.withTransactionAsync(async () => {
      await db.execAsync(SQLITE_MIGRATION_001);
      await db.runAsync(
        `INSERT INTO sync_state (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
        [String(CURRENT_SCHEMA_VERSION)],
      );
    });
  } else {
    if (currentVersion < 2) {
      await db.withTransactionAsync(async () => {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS sync_outbox_v2 (
            local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
            op_id TEXT NOT NULL UNIQUE,
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            op_type TEXT NOT NULL CHECK (op_type IN ('CREATE', 'UPDATE_MASTER', 'VOID', 'DELETE_MASTER')),
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING'
              CHECK (status IN ('PENDING', 'IN_FLIGHT', 'FAILED_RETRYABLE', 'BLOCKED_REVOKED', 'DEAD_LETTER')),
            retry_count INTEGER NOT NULL DEFAULT 0,
            next_retry_at TEXT NULL,
            last_error TEXT NULL,
            created_at TEXT NOT NULL
          );
          INSERT INTO sync_outbox_v2 (local_seq, op_id, entity_type, entity_id, op_type, payload_json, status, retry_count, next_retry_at, last_error, created_at)
          SELECT local_seq, op_id, entity_type, entity_id, op_type, payload_json, status, retry_count, next_retry_at, last_error, created_at FROM sync_outbox;
          DROP TABLE sync_outbox;
          ALTER TABLE sync_outbox_v2 RENAME TO sync_outbox;
          CREATE INDEX IF NOT EXISTS idx_outbox_pending ON sync_outbox(status, next_retry_at, local_seq);
        `);
      });
    }

    if (currentVersion < 3) {
      await db.withTransactionAsync(async () => {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS sync_outbox_v3 (
            local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
            op_id TEXT NOT NULL UNIQUE,
            business_id TEXT NOT NULL DEFAULT '',
            entity_type TEXT NOT NULL,
            entity_id TEXT NOT NULL,
            op_type TEXT NOT NULL CHECK (op_type IN ('CREATE', 'UPDATE_MASTER', 'VOID', 'DELETE_MASTER')),
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING'
              CHECK (status IN ('PENDING', 'IN_FLIGHT', 'FAILED_RETRYABLE', 'BLOCKED_REVOKED', 'DEAD_LETTER')),
            retry_count INTEGER NOT NULL DEFAULT 0,
            next_retry_at TEXT NULL,
            last_error TEXT NULL,
            created_at TEXT NOT NULL
          );
          INSERT INTO sync_outbox_v3 (local_seq, op_id, business_id, entity_type, entity_id, op_type, payload_json, status, retry_count, next_retry_at, last_error, created_at)
          SELECT
            local_seq,
            op_id,
            COALESCE(
              (SELECT value FROM sync_state WHERE key = 'active_business_id' LIMIT 1),
              CASE
                WHEN (SELECT COUNT(*) FROM businesses) = 1 THEN (SELECT id FROM businesses LIMIT 1)
                ELSE ''
              END
            ),
            entity_type,
            entity_id,
            op_type,
            payload_json,
            status,
            retry_count,
            next_retry_at,
            last_error,
            created_at
          FROM sync_outbox;
          DROP TABLE sync_outbox;
          ALTER TABLE sync_outbox_v3 RENAME TO sync_outbox;
          CREATE INDEX IF NOT EXISTS idx_outbox_pending ON sync_outbox(business_id, status, next_retry_at, local_seq);
        `);
        await db.runAsync(
          `INSERT INTO sync_state (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
          [String(CURRENT_SCHEMA_VERSION)],
        );
      });
    }

    if (currentVersion < 4) {
      await db.withTransactionAsync(async () => {
        const cols = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(businesses);`);
        const hasUsername = cols.some((c) => c.name === 'username');
        if (!hasUsername) {
          await db.execAsync(`ALTER TABLE businesses ADD COLUMN username TEXT NULL;`);
        }
        await db.runAsync(
          `INSERT INTO sync_state (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
          [String(CURRENT_SCHEMA_VERSION)],
        );
      });
    }
  }
}

export async function getSyncStateValue(db: SqliteDriver, key: string): Promise<string | null> {
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM sync_state WHERE key = ?;`,
    [key],
  );
  return row ? row.value : null;
}

export async function setSyncStateValue(
  db: SqliteDriver,
  key: string,
  value: string,
): Promise<void> {
  await db.runAsync(
    `INSERT INTO sync_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
    [key, value],
  );
}

export async function removeSyncStateValue(db: SqliteDriver, key: string): Promise<void> {
  await db.runAsync(`DELETE FROM sync_state WHERE key = ?;`, [key]);
}
