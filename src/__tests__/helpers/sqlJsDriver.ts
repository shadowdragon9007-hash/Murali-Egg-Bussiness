import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import {
  initializeLocalDatabase,
  type SqlBindValue,
  type SqliteDriver,
  type SqlRunResult,
} from '@/db';

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

async function getSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs();
  }
  return sqlJsPromise;
}

export interface TestSqliteHandle {
  readonly driver: SqliteDriver;
  exportBytes(): Uint8Array;
}

/**
 * Real SQLite 3 driver powered by `sql.js` (WASM) supporting export/reopen
 * from persisted bytes to simulate app close + reopen in Jest & Node tests.
 */
export async function createTestSqliteDriver(initialBytes?: Uint8Array): Promise<TestSqliteHandle> {
  const SQL = await getSqlJs();
  const rawDb: Database = initialBytes ? new SQL.Database(initialBytes) : new SQL.Database();
  let inTx = false;

  const driver: SqliteDriver = {
    async execAsync(sql: string): Promise<void> {
      rawDb.exec(sql);
    },
    async runAsync(sql: string, params: readonly SqlBindValue[] = []): Promise<SqlRunResult> {
      const stmt = rawDb.prepare(sql);
      try {
        stmt.bind([...params]);
        while (stmt.step()) {
          // drain
        }
      } finally {
        stmt.free();
      }
      const changes = rawDb.getRowsModified();
      const rowIdRes = rawDb.exec('SELECT last_insert_rowid() AS id;');
      const lastInsertRowId = Number(rowIdRes[0]?.values[0]?.[0] ?? 0);
      return { changes, lastInsertRowId };
    },
    async getFirstAsync<T>(sql: string, params: readonly SqlBindValue[] = []): Promise<T | null> {
      const stmt = rawDb.prepare(sql);
      try {
        stmt.bind([...params]);
        if (!stmt.step()) {
          return null;
        }
        return stmt.getAsObject() as unknown as T;
      } finally {
        stmt.free();
      }
    },
    async getAllAsync<T>(sql: string, params: readonly SqlBindValue[] = []): Promise<T[]> {
      const stmt = rawDb.prepare(sql);
      const rows: T[] = [];
      try {
        stmt.bind([...params]);
        while (stmt.step()) {
          rows.push(stmt.getAsObject() as unknown as T);
        }
      } finally {
        stmt.free();
      }
      return rows;
    },
    async withTransactionAsync(task: () => Promise<void>): Promise<void> {
      if (inTx) {
        await task();
        return;
      }
      inTx = true;
      rawDb.exec('BEGIN IMMEDIATE;');
      try {
        await task();
        rawDb.exec('COMMIT;');
      } catch (err) {
        rawDb.exec('ROLLBACK;');
        throw err;
      } finally {
        inTx = false;
      }
    },
    async closeAsync(): Promise<void> {
      rawDb.close();
    },
  };

  await initializeLocalDatabase(driver);

  return {
    driver,
    exportBytes: () => rawDb.export(),
  };
}
