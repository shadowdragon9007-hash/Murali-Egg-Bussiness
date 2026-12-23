export type SqlBindValue = string | number | null;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowId: number;
}

/**
 * Minimal async SQLite driver interface implemented by both `expo-sqlite` (production)
 * and `sql.js` (real SQLite 3 in Jest/Node integration tests).
 */
export interface SqliteDriver {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: readonly SqlBindValue[]): Promise<SqlRunResult>;
  getFirstAsync<T>(sql: string, params?: readonly SqlBindValue[]): Promise<T | null>;
  getAllAsync<T>(sql: string, params?: readonly SqlBindValue[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
  closeAsync(): Promise<void>;
}

export type SyncOutboxEntityType =
  | 'customer'
  | 'customer_opening_balance'
  | 'trader'
  | 'trader_opening_balance'
  | 'stock_opening'
  | 'stock_adjustment'
  | 'purchase'
  | 'trader_payment'
  | 'sale'
  | 'customer_payment';

export type SyncOutboxOpType = 'CREATE' | 'UPDATE_MASTER' | 'VOID' | 'DELETE_MASTER';

export type SyncOutboxStatus =
  'PENDING' | 'IN_FLIGHT' | 'FAILED_RETRYABLE' | 'BLOCKED_REVOKED' | 'DEAD_LETTER';

export interface SyncOutboxRow {
  readonly local_seq: number;
  readonly op_id: string;
  readonly business_id: string;
  readonly entity_type: SyncOutboxEntityType;
  readonly entity_id: string;
  readonly op_type: SyncOutboxOpType;
  readonly payload_json: string;
  readonly status: SyncOutboxStatus;
  readonly retry_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
}
