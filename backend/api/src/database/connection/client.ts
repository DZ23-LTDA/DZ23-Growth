import { drizzle } from 'drizzle-orm/node-postgres';

import type { DatabasePoolManager } from '../pool/pool.manager.js';

export type DatabaseClient = ReturnType<typeof createDatabaseClient>;
export type DatabaseTransaction = Parameters<Parameters<DatabaseClient['transaction']>[0]>[0];

export function createDatabaseClient(poolManager: DatabasePoolManager) {
  return drizzle(poolManager.getPool());
}
