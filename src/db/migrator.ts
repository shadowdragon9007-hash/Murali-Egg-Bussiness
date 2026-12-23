import { SQLITE_MIGRATION_001, SQLITE_PRAGMAS } from './schema';
import type { SqliteDriver } from './types';

const CURRENT_SCHEMA_VERSION = 1;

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
