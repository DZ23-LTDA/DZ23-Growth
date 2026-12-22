/**
 * F5-B4: o que as rotas de reserva e bloqueio precisam — o repositório, uma transação da empresa por operação e a
 * transação de banco para a trilha gravar junto. Postgres (dz23_app no escopo da empresa) ou memória (app de teste).
 */
import { postgresBlindCounts } from '../counts/blind-counts.repository.js';
import { PostgresInventoryHoldRepository } from './reservation.repository.js';
import { InMemoryInventoryHoldRepository } from './in-memory-reservation.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { BlindCount } from '../counts/blind-counts.repository.js';
import type { LedgerSqlClient } from '../ledger/index.js';
import type { InventoryHoldRepository } from './reservation.repository.js';
import type { InventoryScope } from './reservation.types.js';

export interface InventoryHoldBackend<Tx> {
  repository: InventoryHoldRepository<Tx>;
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Relógio (validade, liberação). Padrão: agora. */
  now?(): Date;
  /**
   * FIX-O13B (R2-M-02): contagens CEGAS ativas dos depósitos — com uma, o 409 de falta de estoque de quem não aprova
   * inventário vem sem o disponível. Obrigatória (como a FIX-O12B): a memória declara "nenhuma"; se faltar mesmo assim, a
   * rota esconde de quem não aprova (falha fechada).
   */
  blindCounts(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<BlindCount[]>;
}

export function postgresHoldBackend(database: DatabaseService): InventoryHoldBackend<LedgerSqlClient> {
  return {
    repository: new PostgresInventoryHoldRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
    blindCounts: postgresBlindCounts,
  };
}

export type InMemoryHoldBackend = InventoryHoldBackend<unknown> & { memory: InMemoryInventoryHoldRepository };

export function inMemoryHoldBackend(memory = new InMemoryInventoryHoldRepository(), now: () => Date = () => new Date('2026-12-13T12:00:00.000Z')): InMemoryHoldBackend {
  return {
    repository: memory,
    transaction: (_scope, work) => memory.transaction(work),
    auditTransaction: () => undefined,
    now,
    // Em memória não há contagem cega (o teste que precisa dela injeta a sua): declarado, não omitido (FIX-O13B).
    blindCounts: async () => [],
    memory,
  };
}
