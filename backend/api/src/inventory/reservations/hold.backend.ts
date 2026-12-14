/**
 * F5-B4: o que as rotas de reserva e bloqueio precisam — o repositório, uma transação da empresa por operação e a
 * transação de banco para a trilha gravar junto. Postgres (dz23_app no escopo da empresa) ou memória (app de teste).
 */
import { PostgresInventoryHoldRepository } from './reservation.repository.js';
import { InMemoryInventoryHoldRepository } from './in-memory-reservation.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { LedgerSqlClient } from '../ledger/index.js';
import type { InventoryHoldRepository } from './reservation.repository.js';
import type { InventoryScope } from './reservation.types.js';

export interface InventoryHoldBackend<Tx> {
  repository: InventoryHoldRepository<Tx>;
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Relógio (validade, liberação). Padrão: agora. */
  now?(): Date;
}

export function postgresHoldBackend(database: DatabaseService): InventoryHoldBackend<LedgerSqlClient> {
  return {
    repository: new PostgresInventoryHoldRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
  };
}

export type InMemoryHoldBackend = InventoryHoldBackend<unknown> & { memory: InMemoryInventoryHoldRepository };

export function inMemoryHoldBackend(memory = new InMemoryInventoryHoldRepository(), now: () => Date = () => new Date('2026-12-13T12:00:00.000Z')): InMemoryHoldBackend {
  return {
    repository: memory,
    transaction: (_scope, work) => memory.transaction(work),
    auditTransaction: () => undefined,
    now,
    memory,
  };
}
