/**
 * Junção F5 onda 3: o adaptador de estoque de Vendas (F5-B8) ligado à porta Postgres REAL de reservas (F5-B4). É o que o
 * `app.ts` usa no lugar do `NoopInventoryPort`; os testes de integração usam a mesma fábrica (o código real, não um dublê).
 *
 *   - venda confirmada: baixa pelo razão (`sale_output`), consumindo a reserva do pedido faturado dentro do `post`;
 *   - pedido com "reservar no pedido" ligado: `reserveForOrder` cria as reservas pela porta da B4 (T2 → T3 compartilhada →
 *     T5) e `releaseForOrder` libera (a E4 liga as duas chamadas no serviço de vendas);
 *   - venda cancelada: estorno pelo valor exato e liberação das reservas da venda.
 *
 * Venda gerada pelo contrato recorrente (`scheduler/recurring-contracts.main.ts`) continua com o `NoopInventoryPort`:
 * decisão da junção da onda 3 (registrada no LEDGER), até o contrato com produto ter regra própria de depósito.
 */
import { PostgresInventoryHoldRepository } from './reservations/reservation.repository.js';
import { InventoryReservationService } from './reservations/reservation.service.js';
import { createPostgresSalesInventoryAdapter } from './sales-inventory.adapter.js';

import type { LedgerSqlClient } from './ledger/index.js';
import type { SalesInventoryAdapter, SalesInventoryAuditWriter, SalesInventoryLedger } from './sales-inventory.adapter.js';

export function createSalesInventoryWithReservations(options: {
  audit?: SalesInventoryAuditWriter<LedgerSqlClient>;
  ledger?: SalesInventoryLedger<LedgerSqlClient>;
  now?: () => Date;
} = {}): SalesInventoryAdapter<LedgerSqlClient> {
  const reservations = new InventoryReservationService<LedgerSqlClient>(new PostgresInventoryHoldRepository(), options.now ? { now: options.now } : {});
  // FIX-F5-O3b (R1): o adaptador usa o MESMO relógio das reservas (antes só as reservas o recebiam).
  return createPostgresSalesInventoryAdapter({
    reservations,
    ...(options.audit ? { audit: options.audit } : {}),
    ...(options.ledger ? { ledger: options.ledger } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}
