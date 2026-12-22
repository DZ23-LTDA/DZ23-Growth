import { postgresSaleV2Backend } from '../sales-v2/index.js';
import { PostgresOfflineSyncRepository } from './offline-sync.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { OfflineSyncBackend } from './offline-sync.types.js';

/**
 * F5-D6: backend Postgres da sincronização offline — a venda v2 da D3 (repositório e efeitos: razão, F3, outbox, espelho) e as
 * tabelas da D6, na MESMA transação da empresa (`withTenantScope`). O SAVEPOINT da pendência de estoque é `tx.transaction(...)`:
 * a mesma conexão, nunca uma segunda.
 */
export function postgresOfflineSyncBackend(database: DatabaseService): OfflineSyncBackend<DatabaseTransaction> {
  return {
    sales: postgresSaleV2Backend(database),
    repository: new PostgresOfflineSyncRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    savepoint: (tx, work) => tx.transaction(work),
    auditTransaction: (tx) => tx,
  };
}
