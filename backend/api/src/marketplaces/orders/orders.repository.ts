/**
 * F7-B4: lojas, correspondências, pedidos e a fila (migração 20270101000500). Só armazenamento: quem decide é `OrderIntakeService`. Tudo roda
 * na transação de quem chama, no escopo da empresa (RLS).
 *
 * A fila é a própria linha do pedido. Cada sinal soma em `signal_seq`; quem pega a vez anota o número que viu e, no fim, grava em
 * `processed_seq`. Sinal que chega durante a consulta deixa os dois diferentes, e o pedido é consultado de novo: nada se perde e avisos
 * repetidos viram uma consulta.
 */
import { randomUUID } from 'node:crypto';

import { sql, type SQL } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { MarketplaceId } from '../marketplace.port.js';
import type { InformedPayers } from './order-mapper.js';

export const ORDER_STATES = ['recebido', 'aguardando_pagamento', 'importado', 'precisa_atencao', 'cancelado', 'descartado'] as const;
export type OrderState = (typeof ORDER_STATES)[number];
export const ORDER_EVENT_KINDS = ['aviso', 'consulta', 'venda', 'cancelamento', 'atencao', 'pessoa'] as const;
export type OrderEventKind = (typeof ORDER_EVENT_KINDS)[number];
export const STORE_STATUSES = ['rascunho', 'ativa', 'pausada'] as const;
export type StoreStatus = (typeof STORE_STATUSES)[number];
export type TokenState = 'ok' | 'renovando' | 'incerta' | 'recusada';

export interface MarketplaceScope { tenantId: string; companyId: string }

export interface StoreRecord {
  id: string;
  marketplace: MarketplaceId;
  /** Junto com `marketplace`, diz QUAL loja é, mesmo depois de desconectar e conectar de novo. */
  externalStoreId: string | null;
  connectionId: string;
  displayName: string;
  status: StoreStatus;
  locationId: string | null;
  salespersonId: string | null;
  payoutTermDays: number;
  /** Pedido pago antes disto não vira venda. */
  importFrom: Date | null;
  pausedUntil: Date | null;
  lastErrorCode: string | null;
  tokenState: TokenState;
  tokenStartedAt: Date | null;
  /** Conexão cuja renovação foi recusada: credencial gravada de novo muda isto e libera. */
  tokenConnectionRef: string | null;
}
export type StoreInput = Pick<StoreRecord, 'marketplace' | 'externalStoreId' | 'connectionId' | 'displayName' | 'locationId' | 'payoutTermDays'> & { salespersonId?: string | null };
export type StorePatch = Partial<Omit<StoreRecord, 'id' | 'marketplace' | 'externalStoreId'>>;

/** O que a pessoa respondeu sobre quem pagou, e para qual versão do pedido (impressão digital) a resposta vale. */
export interface InformedPayersRecord { fingerprint: string; values: InformedPayers; by: string; at: string }

export interface OrderRecord {
  id: string;
  storeId: string;
  marketplace: MarketplaceId;
  storeName: string;
  externalId: string;
  state: OrderState;
  attentionCode: string | null;
  attentionDetail: Record<string, unknown> | null;
  notices: string[];
  orderStatus: string | null;
  paymentStatus: string | null;
  shippingStatus: string | null;
  currency: string | null;
  totalCents: number | null;
  snapshot: Record<string, unknown> | null;
  fingerprint: string | null;
  importedFingerprint: string | null;
  informedPayers: InformedPayersRecord | null;
  externalCreatedAt: Date | null;
  externalUpdatedAt: Date | null;
  paidAt: Date | null;
  buyerExternalId: string | null;
  partyId: string | null;
  salesDocumentId: string | null;
  importedAt: Date | null;
  resolvedKey: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  signalSeq: number;
  processedSeq: number;
  lastSignalAt: Date;
  nextAttemptAt: Date;
  attempts: number;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  lastErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}
export type OrderPatch = Partial<Omit<OrderRecord, 'id' | 'storeId' | 'marketplace' | 'storeName' | 'externalId' | 'createdAt' | 'updatedAt' | 'signalSeq'>>;

export interface OrderEventRecord { kind: OrderEventKind; fromState: string | null; toState: string | null; code: string | null; actorId: string; occurredAt: Date }
export interface OrderClaim { order: OrderRecord; leaseToken: string; claimedSeq: number }
export interface MappingRecord { id: string; matchKey: string; itemId: string; variantId: string | null; updatedAt: Date; updatedBy: string }
export interface SyncCursor { cursor: string | null; since: Date | null; roundStartedAt: Date | null; nextRunAt: Date; attempts: number }

export interface OrderListQuery { limit: number; state?: OrderState; storeId?: string; cursor?: { createdAt: Date; id: string } }
export interface OrderListResult { items: OrderRecord[]; next: { createdAt: Date; id: string } | null }

export interface SignalInput {
  externalId: string;
  dueAt: Date;
  now: Date;
  /** Identificador da entrega: repetida, não soma de novo. Sem ele, todo sinal conta (R-F7-29). */
  deliveryId: string | null;
  /** Só grava pedido novo se a loja tiver menos que isto de pedidos ainda não reconhecidos. `null` = sem teto (o sinal prova a origem). */
  unknownLimit: number | null;
}

export interface OrdersRepository<Tx = unknown> {
  /** Empresa da loja que recebe o aviso; `null` = não existe ou nunca foi ligada. Sem sessão. */
  storeScope(storeId: string): Promise<MarketplaceScope | null>;
  stores(tx: Tx, scope: MarketplaceScope): Promise<StoreRecord[]>;
  storeById(tx: Tx, scope: MarketplaceScope, id: string, lock?: boolean): Promise<StoreRecord | null>;
  /** Cria ou, para a mesma loja, atualiza a que já existe (a mesma linha, com os mesmos pedidos). */
  saveStore(tx: Tx, scope: MarketplaceScope, input: StoreInput, actorId: string, now: Date): Promise<StoreRecord>;
  updateStore(tx: Tx, scope: MarketplaceScope, id: string, patch: StorePatch, actorId?: string): Promise<void>;

  /** Soma um sinal. `false` = entrega repetida ou teto de desconhecidos. */
  signal(tx: Tx, scope: MarketplaceScope, storeId: string, input: SignalInput): Promise<boolean>;
  claim(tx: Tx, scope: MarketplaceScope, storeId: string, input: { now: Date; leaseMs: number; limit: number }): Promise<OrderClaim[]>;
  /** Devolve a vez sem gastar tentativa. */
  release(tx: Tx, scope: MarketplaceScope, claims: readonly OrderClaim[], nextAttemptAt: Date): Promise<void>;
  /** Trava a linha até o fim da transação. */
  lockOrder(tx: Tx, scope: MarketplaceScope, id: string): Promise<OrderRecord | null>;
  orderById(tx: Tx, scope: MarketplaceScope, id: string): Promise<OrderRecord | null>;
  /** Os que já existem, por identificador da loja (leitura periódica: só consulta o que mudou). */
  knownVersions(tx: Tx, scope: MarketplaceScope, storeId: string, externalIds: readonly string[]): Promise<Map<string, { updatedAt: Date | null; fingerprint: string | null }>>;
  updateOrder(tx: Tx, scope: MarketplaceScope, id: string, patch: OrderPatch, now: Date): Promise<void>;
  addEvent(tx: Tx, scope: MarketplaceScope, order: { id: string; storeId: string }, event: OrderEventRecord): Promise<void>;
  events(tx: Tx, scope: MarketplaceScope, orderId: string): Promise<OrderEventRecord[]>;
  list(tx: Tx, scope: MarketplaceScope, query: OrderListQuery): Promise<OrderListResult>;
  /** Põe de volta na fila os pedidos parados por este item. */
  requeueWaitingFor(tx: Tx, scope: MarketplaceScope, storeId: string, matchKey: string, now: Date): Promise<number>;
  requeue(tx: Tx, scope: MarketplaceScope, id: string, now: Date): Promise<boolean>;

  mappings(tx: Tx, scope: MarketplaceScope, storeId: string, keys?: readonly string[]): Promise<MappingRecord[]>;
  saveMapping(tx: Tx, scope: MarketplaceScope, storeId: string, input: { matchKey: string; itemId: string; variantId: string | null }, actorId: string, now: Date): Promise<MappingRecord>;

  cursor(tx: Tx, scope: MarketplaceScope, storeId: string): Promise<SyncCursor | null>;
  saveCursor(tx: Tx, scope: MarketplaceScope, storeId: string, cursor: SyncCursor, now: Date): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Pedidos parados que voltam à fila de uma vez quando a pessoa liga um item. */
const REQUEUE_LIMIT = 1_000;

type Row = Record<string, unknown>;
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : value instanceof Date ? value : new Date(String(value)));
const number = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const json = (value: unknown): Record<string, unknown> | null => (typeof value === 'string' ? JSON.parse(value) as Record<string, unknown> : (value ?? null) as Record<string, unknown> | null);
const textArray = (values: readonly string[]): SQL => (values.length === 0 ? sql`'{}'::text[]` : sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`);

function toStore(row: Row): StoreRecord {
  return {
    id: String(row.id), marketplace: row.marketplace as MarketplaceId, externalStoreId: text(row.external_store_id), connectionId: String(row.connection_id), displayName: String(row.display_name),
    status: row.status as StoreStatus, locationId: text(row.location_id), salespersonId: text(row.salesperson_id), payoutTermDays: Number(row.payout_term_days), importFrom: date(row.import_from),
    pausedUntil: date(row.paused_until), lastErrorCode: text(row.last_error_code), tokenState: row.token_state as TokenState, tokenStartedAt: date(row.token_started_at), tokenConnectionRef: text(row.token_connection_ref),
  };
}
function toOrder(row: Row): OrderRecord {
  return {
    id: String(row.id), storeId: String(row.store_id), marketplace: row.marketplace as MarketplaceId, storeName: String(row.display_name), externalId: String(row.external_id), state: row.state as OrderState,
    attentionCode: text(row.attention_code), attentionDetail: json(row.attention_detail), notices: Array.isArray(row.notices) ? row.notices.map(String) : [], orderStatus: text(row.order_status),
    paymentStatus: text(row.payment_status), shippingStatus: text(row.shipping_status), currency: text(row.currency), totalCents: number(row.total_cents), snapshot: json(row.snapshot),
    fingerprint: text(row.fingerprint), importedFingerprint: text(row.imported_fingerprint), informedPayers: json(row.informed_payers) as InformedPayersRecord | null, externalCreatedAt: date(row.external_created_at), externalUpdatedAt: date(row.external_updated_at), paidAt: date(row.paid_at),
    buyerExternalId: text(row.buyer_external_id), partyId: text(row.party_id), salesDocumentId: text(row.sales_document_id), importedAt: date(row.imported_at), resolvedKey: text(row.resolved_key),
    resolutionNote: text(row.resolution_note), resolvedBy: text(row.resolved_by), resolvedAt: date(row.resolved_at), signalSeq: Number(row.signal_seq), processedSeq: Number(row.processed_seq),
    lastSignalAt: date(row.last_signal_at)!, nextAttemptAt: date(row.next_attempt_at)!, attempts: Number(row.attempts), leaseToken: text(row.lease_token), leaseExpiresAt: date(row.lease_expires_at),
    lastErrorCode: text(row.last_error_code), createdAt: date(row.created_at)!, updatedAt: date(row.updated_at)!,
  };
}
const toMapping = (row: Row): MappingRecord => ({ id: String(row.id), matchKey: String(row.match_key), itemId: String(row.item_id), variantId: text(row.variant_id), updatedAt: date(row.updated_at)!, updatedBy: String(row.updated_by) });

const at = (value: Date | null | undefined): SQL => sql`${value?.toISOString() ?? null}::timestamptz`;
const uuid = (value: string | null | undefined): SQL => sql`${value ?? null}::uuid`;
const plain = (value: unknown): SQL => sql`${value ?? null}`;
const asJson = (value: unknown): SQL => sql`${value === null || value === undefined ? null : JSON.stringify(value)}::jsonb`;

/** Campo do código → coluna e como gravar. Campo fora da lista não é gravável. */
type Columns<P> = { [K in keyof P]-?: readonly [string, (value: P[K]) => SQL] };
const STORE_COLUMNS: Columns<StorePatch> = {
  connectionId: ['connection_id', uuid], displayName: ['display_name', plain], status: ['status', plain], locationId: ['location_id', uuid], salespersonId: ['salesperson_id', uuid],
  payoutTermDays: ['payout_term_days', plain], importFrom: ['import_from', at], pausedUntil: ['paused_until', at], lastErrorCode: ['last_error_code', plain], tokenState: ['token_state', plain],
  tokenStartedAt: ['token_started_at', at], tokenConnectionRef: ['token_connection_ref', plain],
};
const ORDER_COLUMNS: Columns<OrderPatch> = {
  state: ['state', plain], attentionCode: ['attention_code', plain], attentionDetail: ['attention_detail', asJson], notices: ['notices', (value) => textArray(value ?? [])], orderStatus: ['order_status', plain],
  paymentStatus: ['payment_status', plain], shippingStatus: ['shipping_status', plain], currency: ['currency', plain], totalCents: ['total_cents', plain], snapshot: ['snapshot', asJson], fingerprint: ['fingerprint', plain],
  importedFingerprint: ['imported_fingerprint', plain], informedPayers: ['informed_payers', asJson], externalCreatedAt: ['external_created_at', at], externalUpdatedAt: ['external_updated_at', at], paidAt: ['paid_at', at], buyerExternalId: ['buyer_external_id', plain],
  partyId: ['party_id', uuid], salesDocumentId: ['sales_document_id', uuid], importedAt: ['imported_at', at], resolvedKey: ['resolved_key', plain], resolutionNote: ['resolution_note', plain],
  resolvedBy: ['resolved_by', plain], resolvedAt: ['resolved_at', at], processedSeq: ['processed_seq', plain], lastSignalAt: ['last_signal_at', at], nextAttemptAt: ['next_attempt_at', at], attempts: ['attempts', plain],
  leaseToken: ['lease_token', uuid], leaseExpiresAt: ['lease_expires_at', at], lastErrorCode: ['last_error_code', plain],
};
function assignments<P extends object>(columns: Columns<P>, patch: P): SQL[] {
  const assign = <K extends keyof P>(field: K): SQL[] => {
    const value = patch[field];
    if (value === undefined) return [];
    if (!Object.hasOwn(columns, field)) throw new Error(`MARKETPLACE_FIELD_NOT_WRITABLE:${String(field)}`);
    const [column, write] = columns[field];
    return [sql`${sql.identifier(column)} = ${write(value)}`];
  };
  return (Object.keys(patch) as Array<keyof P>).flatMap((field) => assign(field));
}

const ORDER_FROM = sql`public.marketplace_orders AS o JOIN public.marketplace_stores AS s ON s.tenant_id = o.tenant_id AND s.company_id = o.company_id AND s.id = o.store_id`;
const inScope = (alias: string, scope: MarketplaceScope): SQL => sql`${sql.identifier(alias)}.tenant_id = ${scope.tenantId} AND ${sql.identifier(alias)}.company_id = ${scope.companyId}`;

export class DrizzleOrdersRepository implements OrdersRepository<DatabaseTransaction> {
  constructor(private readonly database: Pick<DatabaseService, 'withRlsContext'>) {}

  async storeScope(storeId: string): Promise<MarketplaceScope | null> {
    if (!UUID.test(storeId)) return null;
    const { rows } = await this.database.withRlsContext({}, (tx) => tx.execute(sql`SELECT tenant_id, company_id FROM dz23_private.marketplace_store_scope(${storeId}::uuid)`));
    const row = rows[0] as Row | undefined;
    return row ? { tenantId: String(row.tenant_id), companyId: String(row.company_id) } : null;
  }

  async stores(tx: DatabaseTransaction, scope: MarketplaceScope): Promise<StoreRecord[]> {
    const { rows } = await tx.execute(sql`SELECT s.* FROM public.marketplace_stores AS s WHERE ${inScope('s', scope)} ORDER BY s.created_at, s.id`);
    return (rows as Row[]).map(toStore);
  }

  async storeById(tx: DatabaseTransaction, scope: MarketplaceScope, id: string, lock = false): Promise<StoreRecord | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await tx.execute(sql`SELECT s.* FROM public.marketplace_stores AS s WHERE ${inScope('s', scope)} AND s.id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`);
    return rows[0] ? toStore(rows[0] as Row) : null;
  }

  async saveStore(tx: DatabaseTransaction, scope: MarketplaceScope, input: StoreInput, actorId: string, now: Date): Promise<StoreRecord> {
    const { rows } = await tx.execute(sql`
      INSERT INTO public.marketplace_stores AS s (tenant_id, company_id, marketplace, external_store_id, connection_id, display_name, location_id, salesperson_id, payout_term_days, created_at, updated_at, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.marketplace}, ${input.externalStoreId}, ${input.connectionId}::uuid, ${input.displayName}, ${uuid(input.locationId)}, ${uuid(input.salespersonId)},
              ${input.payoutTermDays}, ${at(now)}, ${at(now)}, ${actorId}, ${actorId})
      ON CONFLICT (tenant_id, company_id, marketplace, external_store_id) DO UPDATE SET connection_id = EXCLUDED.connection_id, display_name = EXCLUDED.display_name, location_id = EXCLUDED.location_id,
        salesperson_id = EXCLUDED.salesperson_id, payout_term_days = EXCLUDED.payout_term_days, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
      RETURNING s.*`);
    return toStore(rows[0] as Row);
  }

  async updateStore(tx: DatabaseTransaction, scope: MarketplaceScope, id: string, patch: StorePatch, actorId?: string): Promise<void> {
    const sets = assignments(STORE_COLUMNS, patch);
    await tx.execute(sql`UPDATE public.marketplace_stores AS s SET ${sql.join([...sets, sql`updated_at = pg_catalog.now()`, ...(actorId ? [sql`updated_by = ${actorId}`] : [])], sql`, `)}
      WHERE ${inScope('s', scope)} AND s.id = ${id}::uuid`);
  }

  async signal(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, input: SignalInput): Promise<boolean> {
    if (input.unknownLimit !== null) {
      const { rows } = await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM public.marketplace_orders AS o WHERE ${inScope('o', scope)} AND o.store_id = ${storeId}::uuid AND o.external_id = ${input.externalId}) AS known,
        (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM public.marketplace_orders AS o WHERE ${inScope('o', scope)} AND o.store_id = ${storeId}::uuid AND o.external_updated_at IS NULL LIMIT ${input.unknownLimit}) AS few)::int AS unknown`);
      const row = rows[0] as Row;
      if (row.known !== true && Number(row.unknown) >= input.unknownLimit) return false;
    }
    // Pedido com sinal ainda por atender: junta, sem adiar a consulta que já estava marcada. Depois de uma falha, o aviso novo não fura a espera.
    const { rows } = await tx.execute(sql`
      INSERT INTO public.marketplace_orders AS o (tenant_id, company_id, store_id, external_id, last_signal_at, next_attempt_at, created_at, updated_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${storeId}::uuid, ${input.externalId}, ${at(input.now)}, ${at(input.dueAt)}, ${at(input.now)}, ${at(input.now)})
      ON CONFLICT (tenant_id, company_id, store_id, external_id) DO UPDATE SET signal_seq = o.signal_seq + 1, last_signal_at = EXCLUDED.last_signal_at,
        next_attempt_at = CASE WHEN o.processed_seq < o.signal_seq THEN o.next_attempt_at ELSE EXCLUDED.next_attempt_at END, updated_at = EXCLUDED.updated_at
      RETURNING o.id, o.state`);
    const row = rows[0] as Row;
    if (input.deliveryId === null) return true;
    const event = await tx.execute(sql`
      INSERT INTO public.marketplace_order_events (tenant_id, company_id, store_id, order_id, kind, delivery_id, to_state, actor_id, occurred_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${storeId}::uuid, ${String(row.id)}::uuid, 'aviso', ${input.deliveryId}, ${String(row.state)}, 'sistema:lojas', ${at(input.now)})
      ON CONFLICT (tenant_id, company_id, store_id, delivery_id) WHERE delivery_id IS NOT NULL DO NOTHING RETURNING id`);
    return event.rows.length > 0;
  }

  async claim(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, input: { now: Date; leaseMs: number; limit: number }): Promise<OrderClaim[]> {
    const leaseToken = randomUUID();
    const { rows } = await tx.execute(sql`
      WITH picked AS (
        SELECT o.id FROM public.marketplace_orders AS o
         WHERE ${inScope('o', scope)} AND o.store_id = ${storeId}::uuid AND o.processed_seq < o.signal_seq AND o.next_attempt_at <= ${at(input.now)} AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= ${at(input.now)})
         ORDER BY o.next_attempt_at, o.created_at, o.id LIMIT ${input.limit} FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE public.marketplace_orders AS o SET lease_token = ${leaseToken}::uuid, lease_expires_at = ${at(new Date(input.now.getTime() + input.leaseMs))}, updated_at = ${at(input.now)}
          FROM picked WHERE o.id = picked.id RETURNING o.*
      )
      SELECT claimed.*, s.marketplace, s.display_name FROM claimed JOIN public.marketplace_stores AS s ON s.id = claimed.store_id ORDER BY claimed.next_attempt_at, claimed.created_at, claimed.id`);
    return (rows as Row[]).map((row) => ({ order: toOrder(row), leaseToken, claimedSeq: Number(row.signal_seq) }));
  }

  async release(tx: DatabaseTransaction, scope: MarketplaceScope, claims: readonly OrderClaim[], nextAttemptAt: Date): Promise<void> {
    for (const { order, leaseToken } of claims) {
      await tx.execute(sql`UPDATE public.marketplace_orders AS o SET lease_token = NULL, lease_expires_at = NULL, next_attempt_at = ${at(nextAttemptAt)}
        WHERE ${inScope('o', scope)} AND o.id = ${order.id}::uuid AND o.lease_token = ${leaseToken}::uuid`);
    }
  }

  async lockOrder(tx: DatabaseTransaction, scope: MarketplaceScope, id: string): Promise<OrderRecord | null> {
    return this.readOrder(tx, scope, id, sql`FOR UPDATE OF o`);
  }

  async orderById(tx: DatabaseTransaction, scope: MarketplaceScope, id: string): Promise<OrderRecord | null> {
    return this.readOrder(tx, scope, id, sql``);
  }

  private async readOrder(tx: DatabaseTransaction, scope: MarketplaceScope, id: string, lock: SQL): Promise<OrderRecord | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await tx.execute(sql`SELECT o.*, s.marketplace, s.display_name FROM ${ORDER_FROM} WHERE ${inScope('o', scope)} AND o.id = ${id}::uuid ${lock}`);
    return rows[0] ? toOrder(rows[0] as Row) : null;
  }

  async knownVersions(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, externalIds: readonly string[]): Promise<Map<string, { updatedAt: Date | null; fingerprint: string | null }>> {
    const { rows } = await tx.execute(sql`SELECT o.external_id, o.external_updated_at, o.fingerprint FROM public.marketplace_orders AS o
      WHERE ${inScope('o', scope)} AND o.store_id = ${storeId}::uuid AND o.external_id = ANY (${textArray(externalIds)})`);
    return new Map((rows as Row[]).map((row) => [String(row.external_id), { updatedAt: date(row.external_updated_at), fingerprint: text(row.fingerprint) }]));
  }

  async updateOrder(tx: DatabaseTransaction, scope: MarketplaceScope, id: string, patch: OrderPatch, now: Date): Promise<void> {
    await tx.execute(sql`UPDATE public.marketplace_orders AS o SET ${sql.join([...assignments(ORDER_COLUMNS, patch), sql`updated_at = ${at(now)}`], sql`, `)} WHERE ${inScope('o', scope)} AND o.id = ${id}::uuid`);
  }

  async addEvent(tx: DatabaseTransaction, scope: MarketplaceScope, order: { id: string; storeId: string }, event: OrderEventRecord): Promise<void> {
    await tx.execute(sql`INSERT INTO public.marketplace_order_events (tenant_id, company_id, store_id, order_id, kind, from_state, to_state, code, actor_id, occurred_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${order.storeId}::uuid, ${order.id}::uuid, ${event.kind}, ${event.fromState}, ${event.toState}, ${event.code}, ${event.actorId}, ${at(event.occurredAt)})`);
  }

  async events(tx: DatabaseTransaction, scope: MarketplaceScope, orderId: string): Promise<OrderEventRecord[]> {
    const { rows } = await tx.execute(sql`SELECT e.* FROM public.marketplace_order_events AS e WHERE ${inScope('e', scope)} AND e.order_id = ${orderId}::uuid ORDER BY e.occurred_at DESC, e.id LIMIT 200`);
    return (rows as Row[]).map((row) => ({ kind: row.kind as OrderEventKind, fromState: text(row.from_state), toState: text(row.to_state), code: text(row.code), actorId: String(row.actor_id), occurredAt: date(row.occurred_at)! }));
  }

  async list(tx: DatabaseTransaction, scope: MarketplaceScope, query: OrderListQuery): Promise<OrderListResult> {
    const where = [inScope('o', scope)];
    if (query.state) where.push(sql`o.state = ${query.state}`);
    if (query.storeId) where.push(sql`o.store_id = ${query.storeId}::uuid`);
    if (query.cursor) where.push(sql`(o.created_at, o.id) < (${at(query.cursor.createdAt)}, ${query.cursor.id}::uuid)`);
    const { rows } = await tx.execute(sql`SELECT o.*, s.marketplace, s.display_name FROM ${ORDER_FROM} WHERE ${sql.join(where, sql` AND `)} ORDER BY o.created_at DESC, o.id DESC LIMIT ${query.limit + 1}`);
    const items = (rows as Row[]).slice(0, query.limit).map(toOrder);
    const last = items.at(-1);
    return { items, next: rows.length > query.limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  }

  async requeueWaitingFor(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, matchKey: string, now: Date): Promise<number> {
    const { rows } = await tx.execute(sql`UPDATE public.marketplace_orders AS o SET signal_seq = o.signal_seq + 1, next_attempt_at = ${at(now)}, attempts = 0
      WHERE ${inScope('o', scope)} AND o.id IN (SELECT w.id FROM public.marketplace_orders AS w WHERE ${inScope('w', scope)} AND w.store_id = ${storeId}::uuid AND w.state = 'precisa_atencao' AND w.sales_document_id IS NULL
        AND w.snapshot -> 'items' @> ${JSON.stringify([{ key: matchKey }])}::jsonb ORDER BY w.created_at LIMIT ${REQUEUE_LIMIT}) RETURNING o.id`);
    return rows.length;
  }

  async requeue(tx: DatabaseTransaction, scope: MarketplaceScope, id: string, now: Date): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const { rows } = await tx.execute(sql`UPDATE public.marketplace_orders AS o SET signal_seq = o.signal_seq + 1, next_attempt_at = ${at(now)}, attempts = 0 WHERE ${inScope('o', scope)} AND o.id = ${id}::uuid RETURNING o.id`);
    return rows.length > 0;
  }

  async mappings(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, keys?: readonly string[]): Promise<MappingRecord[]> {
    const { rows } = await tx.execute(sql`SELECT m.* FROM public.marketplace_item_mappings AS m WHERE ${inScope('m', scope)} AND m.store_id = ${storeId}::uuid
      ${keys ? sql`AND m.match_key = ANY (${textArray(keys)})` : sql``} ORDER BY m.match_key LIMIT 2000`);
    return (rows as Row[]).map(toMapping);
  }

  async saveMapping(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, input: { matchKey: string; itemId: string; variantId: string | null }, actorId: string, now: Date): Promise<MappingRecord> {
    const { rows } = await tx.execute(sql`
      INSERT INTO public.marketplace_item_mappings AS m (tenant_id, company_id, store_id, match_key, item_id, variant_id, created_at, updated_at, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${storeId}::uuid, ${input.matchKey}, ${input.itemId}::uuid, ${uuid(input.variantId)}, ${at(now)}, ${at(now)}, ${actorId}, ${actorId})
      ON CONFLICT (tenant_id, company_id, store_id, match_key) DO UPDATE SET item_id = EXCLUDED.item_id, variant_id = EXCLUDED.variant_id, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
      RETURNING m.*`);
    return toMapping(rows[0] as Row);
  }

  async cursor(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string): Promise<SyncCursor | null> {
    const { rows } = await tx.execute(sql`SELECT c.* FROM public.marketplace_sync_cursors AS c WHERE ${inScope('c', scope)} AND c.store_id = ${storeId}::uuid`);
    const row = rows[0] as Row | undefined;
    return row ? { cursor: text(row.cursor), since: date(row.since), roundStartedAt: date(row.round_started_at), nextRunAt: date(row.next_run_at)!, attempts: Number(row.attempts) } : null;
  }

  async saveCursor(tx: DatabaseTransaction, scope: MarketplaceScope, storeId: string, cursor: SyncCursor, now: Date): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.marketplace_sync_cursors (tenant_id, company_id, store_id, cursor, since, round_started_at, next_run_at, attempts, updated_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${storeId}::uuid, ${cursor.cursor}, ${at(cursor.since)}, ${at(cursor.roundStartedAt)}, ${at(cursor.nextRunAt)}, ${cursor.attempts}, ${at(now)})
      ON CONFLICT (tenant_id, company_id, store_id) DO UPDATE SET cursor = EXCLUDED.cursor, since = EXCLUDED.since, round_started_at = EXCLUDED.round_started_at, next_run_at = EXCLUDED.next_run_at,
        attempts = EXCLUDED.attempts, updated_at = EXCLUDED.updated_at`);
  }
}
