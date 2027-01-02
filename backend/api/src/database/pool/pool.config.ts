import type { AppEnv } from '../../config/env.js';
import type { PoolConfig } from 'pg';

export type DatabasePoolConfig = {
  connectionString: string;
  max: number;
  min: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  statementTimeoutMillis: number;
  idleInTransactionTimeoutMillis: number;
  lockTimeoutMillis: number;
  ssl: false | { rejectUnauthorized: boolean };
};

export function createDatabasePoolConfig(env: AppEnv): DatabasePoolConfig {
  return {
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    min: env.DATABASE_POOL_MIN,
    idleTimeoutMillis: env.DATABASE_IDLE_TIMEOUT,
    connectionTimeoutMillis: env.DATABASE_CONNECTION_TIMEOUT,
    statementTimeoutMillis: env.DATABASE_STATEMENT_TIMEOUT,
    idleInTransactionTimeoutMillis: env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT,
    lockTimeoutMillis: env.DATABASE_LOCK_TIMEOUT,
    ssl: env.DATABASE_SSL ? { rejectUnauthorized: true } : false,
  };
}

export function toPgPoolConfig(config: DatabasePoolConfig): PoolConfig {
  return {
    connectionString: config.connectionString,
    max: config.max,
    min: config.min,
    idleTimeoutMillis: config.idleTimeoutMillis,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    statement_timeout: config.statementTimeoutMillis,
    idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMillis,
    lock_timeout: config.lockTimeoutMillis,
    ssl: config.ssl,
  };
}
