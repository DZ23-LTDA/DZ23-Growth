import type { DatabaseService } from '../database.service.js';
import type { DatabaseClient, DatabaseTransaction } from '../connection/client.js';
import type { DatabaseHealthStatus } from '../health/database-health.js';

/**
 * O mesmo DatabaseService, preso a uma transação já aberta: os repositórios que o recebem gravam nela, e as
 * transações que eles abrem viram pontos de retorno. Serve para juntar vários repositórios numa mudança só.
 */
export function databaseInTransaction(
  database: DatabaseService,
  transaction: DatabaseTransaction,
  health: DatabaseHealthStatus,
): DatabaseService {
  const client = transaction as unknown as DatabaseClient;
  return Object.create(database, {
    open: { value: () => client },
    getClient: { value: () => client },
    health: { value: async () => health },
  }) as DatabaseService;
}
