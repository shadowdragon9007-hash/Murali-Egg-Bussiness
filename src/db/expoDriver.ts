import * as SQLite from 'expo-sqlite';
import { initializeLocalDatabase } from './migrator';
import type { SqlBindValue, SqliteDriver, SqlRunResult } from './types';

export function createExpoSqliteDriver(expoDb: SQLite.SQLiteDatabase): SqliteDriver {
  return {
    async execAsync(sql: string): Promise<void> {
      await expoDb.execAsync(sql);
    },
    async runAsync(sql: string, params: readonly SqlBindValue[] = []): Promise<SqlRunResult> {
      const result = await expoDb.runAsync(sql, ...params);
      return {
        changes: result.changes,
        lastInsertRowId: result.lastInsertRowId,
      };
    },
    async getFirstAsync<T>(sql: string, params: readonly SqlBindValue[] = []): Promise<T | null> {
      return expoDb.getFirstAsync<T>(sql, ...params);
    },
    async getAllAsync<T>(sql: string, params: readonly SqlBindValue[] = []): Promise<T[]> {
      return expoDb.getAllAsync<T>(sql, ...params);
    },
    async withTransactionAsync(task: () => Promise<void>): Promise<void> {
      await expoDb.withExclusiveTransactionAsync(async () => {
        await task();
      });
    },
    async closeAsync(): Promise<void> {
      await expoDb.closeAsync();
    },
  };
}

let cachedDbPromise: Promise<SqliteDriver> | null = null;

export async function getLocalDatabase(): Promise<SqliteDriver> {
  if (!cachedDbPromise) {
    cachedDbPromise = (async () => {
      const rawDb = await SQLite.openDatabaseAsync('egg_business_manager.db');
      const driver = createExpoSqliteDriver(rawDb);
      await initializeLocalDatabase(driver);
      return driver;
    })();
  }
  return cachedDbPromise;
}
