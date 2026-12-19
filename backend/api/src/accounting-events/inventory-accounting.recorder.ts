import { sql } from 'drizzle-orm';

import { DEFAULT_BUSINESS_TIME_ZONE, businessDateOf } from '../../../shared/src/business-date.js';
import { numericToQtyMilli } from '../../../shared/src/quantity.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { INVENTORY_ACCOUNTING_EVENT_TYPES, AccountingEventError } from './accounting-event.js';
import { AutoAccountingEventSink, InMemoryAccountingEventStore } from './accounting-event.repository.js';
import { INVENTORY_ACCOUNTING_ENTITY, inventoryAccountingEvents, inventoryOriginRef } from './inventory.events.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { InventoryAccountingPort } from '../inventory/ledger/inventory-accounting.port.js';
import type { StoredMovementRow } from '../inventory/ledger/stock-ledger.repository.js';
import type { InventoryScope, PostedMovement, StockMovementKind } from '../inventory/ledger/stock-ledger.types.js';
import type { AccountingEvent, AccountingEventType, AccountingScope } from './accounting-event.js';
import type { AccountingEventReader, AccountingEventSink } from './accounting-event.repository.js';
import type { InventoryMovementFact, InventoryOriginal } from './inventory.events.js';

/**
 * F5-H1 (ADR-0007 §2.13): a porta `InventoryAccountingPort` do razão de estoque — grava o `AccountingEvent` do domínio
 * `inventory` NA MESMA transação do movimento (T7, só inserção; nenhuma conexão nova: tudo pela `tx` recebida). Se o evento falhar,
 * o movimento é desfeito junto.
 *
 *   1. lê os movimentos da operação no razão (valor COM sinal, estorno/devolução, quem gravou, quando);
 *   2. tira os que já estão num evento (o mesmo movimento nunca entra em dois eventos);
 *   3. acha o evento do original de cada estorno/devolução (pela origem do original e pela lista de movimentos do evento);
 *   4. monta e grava os eventos (`inventory.events.ts`) pelo mesmo log do financeiro (`AutoAccountingEventSink`: transação do
 *      Postgres → `accounting_events`; outra → log em memória).
 *
 * Sem conta contábil (F8), gravado em todos os ambientes (decisão 18). `occurredOn` = data de negócio no fuso da EMPRESA
 * (`public.companies.timezone`): o evento do estoque não tem estabelecimento (o contrato só aceita estabelecimento no fiscal).
 *
 * Abertura do legado (ADR-0007 P-07): não emite evento na F5. `openingBalanceSummary` entrega à F8 a soma por produto da abertura
 * gravada no razão (sem rota pública).
 */

/** Leitura dos movimentos fora do Postgres (o razão em memória implementa). */
export interface InventoryMovementReader<Tx> {
  loadMovements(tx: Tx, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, StoredMovementRow>>;
  /** Todos os movimentos da empresa (razão em memória), para o resumo da abertura. */
  movements?(scope: InventoryScope): StoredMovementRow[];
}

export interface InventoryAccountingRecorderDeps<Tx> {
  /** Leitura do razão quando a transação NÃO é do Postgres (app de teste). No Postgres o gravador lê pela própria transação. */
  movements?: InventoryMovementReader<Tx>;
  /** Padrão: `AutoAccountingEventSink` (Postgres → `accounting_events`; outra → memória desta instância). */
  events?: AccountingEventSink<unknown> & Partial<Pick<AccountingEventReader<unknown>, 'list'>>;
  /** Fuso fora do Postgres (padrão America/Sao_Paulo). */
  timeZone?: (scope: InventoryScope) => string;
}

export interface InventoryOpeningBalanceProduct {
  productId: string;
  qtyMilli: number;
  valueCents: number;
  /** Alguma linha de abertura do produto entrou sem custo (valor zero: `cost_price` desconhecido no legado). */
  costUnknown: boolean;
  /** Data de negócio (fuso da empresa) da abertura. */
  openedOn: string;
}

export interface InventoryOpeningBalanceSummary {
  /** Por produto, em ordem de id. */
  products: InventoryOpeningBalanceProduct[];
  totalValueCents: number;
  costUnknownCount: number;
  /** Primeira data de abertura (nula sem abertura). */
  openedOn: string | null;
}

type FoundEvent = { id: string; type: AccountingEventType; movementIds: string[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const lower = (value: string) => value.toLowerCase();
const textOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const isoOf = (value: unknown): string => (value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());
const uuidArray = (values: readonly string[]) => sql`${`{${values.join(',')}}`}::uuid[]`;
const textArray = (values: readonly string[]) => sql`${`{${values.map((value) => `"${value.replace(/["\\]/gu, '')}"`).join(',')}}`}::text[]`;

function isDatabaseTransaction(tx: unknown): tx is DatabaseTransaction {
  return typeof tx === 'object' && tx !== null && typeof (tx as { execute?: unknown }).execute === 'function';
}

function cents(value: unknown): number {
  const text = String(value);
  if (!/^-?\d+$/u.test(text) || !Number.isSafeInteger(Number(text))) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Valor do razão de estoque fora dos centavos inteiros.');
  return Number(text);
}

export class InventoryAccountingRecorder<Tx = unknown> implements InventoryAccountingPort<Tx> {
  private readonly events: AccountingEventSink<unknown> & Partial<Pick<AccountingEventReader<unknown>, 'list'>>;

  constructor(private readonly deps: InventoryAccountingRecorderDeps<Tx> = {}) {
    this.events = deps.events ?? new AutoAccountingEventSink();
  }

  async record(tx: Tx, scope: InventoryScope, movements: PostedMovement[], origin: { kind: string; id: string }): Promise<void> {
    const fresh = movements.filter((movement) => !movement.replayed);
    if (fresh.length === 0) return;
    const ids = [...new Set(fresh.map((movement) => lower(movement.id)))];
    const facts = await this.loadFacts(tx, scope, ids);
    for (const id of ids) {
      if (!facts.has(id)) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Movimento de estoque da operação não encontrado no razão desta empresa.');
    }
    // Diferença de custo da devolução de compra: só no movimento devolvido agora (fora do razão).
    for (const movement of fresh) {
      const fact = facts.get(lower(movement.id))!;
      fact.costDifferenceCents = movement.kind === 'purchase_return' ? movement.costDifferenceCents : 0;
    }

    // 2. O mesmo movimento nunca entra em dois eventos.
    const originRef = inventoryOriginRef(origin.kind, origin.id);
    const already = new Set((await this.findEvents(tx, scope, originRef, ids)).flatMap((event) => event.movementIds));
    const pending = ids.filter((id) => !already.has(id)).map((id) => facts.get(id)!);
    if (pending.length === 0) return;

    // 3. O evento do original de cada estorno/devolução.
    const originalIds = [...new Set(pending.flatMap((fact) => [fact.reversesMovementId, fact.returnedMovementId].filter((id): id is string => id !== null)))];
    const originals = new Map<string, InventoryOriginal>();
    if (originalIds.length > 0) {
      const originalFacts = await this.loadFacts(tx, scope, originalIds);
      const byOrigin = new Map<string, string[]>();
      for (const fact of originalFacts.values()) {
        originals.set(fact.id, { kind: fact.kind, event: null });
        if (fact.originKind === null || fact.originId === null) continue;
        const ref = inventoryOriginRef(fact.originKind, fact.originId);
        byOrigin.set(ref, [...(byOrigin.get(ref) ?? []), fact.id]);
      }
      for (const [ref, movementIds] of byOrigin) {
        for (const event of await this.findEvents(tx, scope, ref, movementIds)) {
          for (const id of movementIds) if (event.movementIds.includes(id)) originals.set(id, { ...originals.get(id)!, event: { id: event.id, type: event.type } });
        }
      }
    }

    // 4. Eventos da operação.
    const timeZone = await this.timeZoneOf(tx, scope);
    for (const event of inventoryAccountingEvents(scope, { origin, movements: pending, originals, timeZone })) await this.events.record(tx, event);
  }

  /**
   * ADR-0007 P-07: a abertura do legado gravada no razão (`opening_balance`), por produto — quantidade, valor, se entrou sem custo e
   * a data. A F8 soma esta parcela à dos eventos (Σ eventos `inventory` ≠ valor do estoque pela abertura). Sem rota pública.
   */
  async openingBalanceSummary(tx: Tx, scope: InventoryScope): Promise<InventoryOpeningBalanceSummary> {
    const timeZone = await this.timeZoneOf(tx, scope);
    let rows: Array<{ productId: string; qtyMilli: number; valueCents: number; costUnknown: boolean; openedAt: string }>;
    if (isDatabaseTransaction(tx)) {
      const result = await tx.execute(sql`
        SELECT m.product_id::text AS product_id, pg_catalog.sum(m.quantity)::text AS quantity, pg_catalog.sum(m.value_cents)::text AS value_cents,
               pg_catalog.bool_or(m.value_cents = 0) AS cost_unknown, pg_catalog.min(m.created_at) AS opened_at
          FROM public.inventory_stock_movements AS m
         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.movement_type = 'opening_balance' AND m.location_id IS NOT NULL
         GROUP BY m.product_id
         ORDER BY m.product_id
      `);
      rows = (result.rows as Array<Record<string, unknown>>).map((row) => ({
        productId: String(row.product_id), qtyMilli: numericToQtyMilli(String(row.quantity)), valueCents: cents(row.value_cents), costUnknown: row.cost_unknown === true,
        openedAt: isoOf(row.opened_at),
      }));
    } else {
      const all = this.deps.movements?.movements?.(scope);
      if (!all) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Resumo da abertura: o razão em memória não foi informado ao gravador.');
      const byProduct = new Map<string, { productId: string; qtyMilli: number; valueCents: number; costUnknown: boolean; openedAt: string }>();
      for (const row of all) {
        if (row.kind !== 'opening_balance' || row.locationId === null) continue;
        const current = byProduct.get(row.productId) ?? { productId: row.productId, qtyMilli: 0, valueCents: 0, costUnknown: false, openedAt: row.createdAt };
        current.qtyMilli += row.qtyMilli;
        current.valueCents += row.valueCents;
        current.costUnknown ||= row.valueCents === 0;
        if (row.createdAt < current.openedAt) current.openedAt = row.createdAt;
        byProduct.set(row.productId, current);
      }
      rows = [...byProduct.values()].sort((left, right) => (left.productId < right.productId ? -1 : left.productId > right.productId ? 1 : 0));
    }
    const products = rows.map((row) => ({ productId: row.productId, qtyMilli: row.qtyMilli, valueCents: row.valueCents, costUnknown: row.costUnknown,
      openedOn: businessDateOf(new Date(row.openedAt), timeZone) }));
    const dates = products.map((product) => product.openedOn).sort();
    return {
      products,
      totalValueCents: products.reduce((sum, product) => sum + product.valueCents, 0),
      costUnknownCount: products.filter((product) => product.costUnknown).length,
      openedOn: dates[0] ?? null,
    };
  }

  /* ------------------------------------------------------------------------------------------------ */

  private async timeZoneOf(tx: Tx, scope: InventoryScope): Promise<string> {
    if (isDatabaseTransaction(tx)) return readCompanyTimeZone(tx, scope);
    return this.deps.timeZone?.(scope) ?? DEFAULT_BUSINESS_TIME_ZONE;
  }

  private async loadFacts(tx: Tx, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, InventoryMovementFact>> {
    const wanted = [...new Set(ids.map(lower))].filter((id) => UUID.test(id));
    if (wanted.length === 0) return new Map();
    if (isDatabaseTransaction(tx)) {
      const result = await tx.execute(sql`
        SELECT m.id::text AS id, m.movement_type, m.product_id::text AS product_id, m.location_id::text AS location_id, m.lot_id::text AS lot_id,
               m.value_cents::text AS value_cents, m.reverses_movement_id::text AS reverses_movement_id, m.returned_movement_id::text AS returned_movement_id,
               m.origin_kind, m.origin_id, m.created_at, m.created_by
          FROM public.inventory_stock_movements AS m
         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.id = ANY(${uuidArray(wanted)})
      `);
      return new Map((result.rows as Array<Record<string, unknown>>).map((row) => [String(row.id), {
        id: String(row.id), kind: String(row.movement_type) as StockMovementKind, productId: String(row.product_id), locationId: textOrNull(row.location_id),
        lotId: textOrNull(row.lot_id), valueCents: cents(row.value_cents), reversesMovementId: textOrNull(row.reverses_movement_id),
        returnedMovementId: textOrNull(row.returned_movement_id), originKind: textOrNull(row.origin_kind), originId: textOrNull(row.origin_id),
        createdAt: isoOf(row.created_at), createdBy: textOrNull(row.created_by), costDifferenceCents: 0,
      } satisfies InventoryMovementFact]));
    }
    if (!this.deps.movements) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Evento do estoque: o razão em memória não foi informado ao gravador.');
    const rows = await this.deps.movements.loadMovements(tx, scope, wanted);
    return new Map([...rows.values()].map((row) => [lower(row.id), {
      id: lower(row.id), kind: row.kind, productId: lower(row.productId), locationId: row.locationId === null ? null : lower(row.locationId),
      lotId: row.lotId === null ? null : lower(row.lotId), valueCents: row.valueCents, reversesMovementId: row.reversesMovementId, returnedMovementId: row.returnedMovementId,
      originKind: row.originKind, originId: row.originId, createdAt: row.createdAt, createdBy: null, costDifferenceCents: 0,
    } satisfies InventoryMovementFact]));
  }

  /** Eventos do estoque da origem que contêm algum dos movimentos (Postgres: pelo índice da origem; memória: o log inteiro). */
  private async findEvents(tx: Tx, scope: AccountingScope, originRef: string, movementIds: readonly string[]): Promise<FoundEvent[]> {
    if (movementIds.length === 0) return [];
    if (isDatabaseTransaction(tx)) {
      const result = await tx.execute(sql`
        SELECT e.id::text AS id, e.event_type, e.payload -> 'refs' -> 'movementIds' AS movement_ids
          FROM public.accounting_events AS e
         WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.source_domain = 'inventory'
           AND e.source_entity = ${INVENTORY_ACCOUNTING_ENTITY} AND e.source_entity_id = ${originRef}
           AND pg_catalog.jsonb_exists_any(e.payload -> 'refs' -> 'movementIds', ${textArray(movementIds)})
         ORDER BY e.seq
      `);
      return (result.rows as Array<{ id: string; event_type: AccountingEventType; movement_ids: unknown }>).map((row) => ({
        id: row.id, type: row.event_type, movementIds: Array.isArray(row.movement_ids) ? row.movement_ids.map(String) : [],
      }));
    }
    const wanted = new Set(movementIds);
    return (await this.memoryEvents(tx, scope))
      .filter((event) => event.source.domain === 'inventory' && event.source.entity === INVENTORY_ACCOUNTING_ENTITY && event.source.entityId === originRef
        && (event.refs.movementIds ?? []).some((id) => wanted.has(id)))
      .map((event) => ({ id: event.id, type: event.type, movementIds: event.refs.movementIds ?? [] }));
  }

  private async memoryEvents(tx: Tx, scope: AccountingScope): Promise<AccountingEvent[]> {
    const reader = this.events instanceof AutoAccountingEventSink ? this.events.memory
      : this.events instanceof InMemoryAccountingEventStore ? this.events : this.events.list ? this.events as Pick<AccountingEventReader<unknown>, 'list'> : null;
    if (!reader) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Evento do estoque: o log em memória não permite leitura.');
    const all: AccountingEvent[] = [];
    let afterSeq: string | undefined;
    for (;;) {
      const page = await reader.list(tx, scope, { types: INVENTORY_ACCOUNTING_EVENT_TYPES, limit: 500, ...(afterSeq ? { afterSeq } : {}) });
      all.push(...page.items);
      if (!page.nextAfterSeq) return all;
      afterSeq = page.nextAfterSeq;
    }
  }
}
