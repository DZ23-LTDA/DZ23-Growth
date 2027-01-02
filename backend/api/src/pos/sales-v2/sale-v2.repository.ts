import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { PosFinanceLedgerService } from '../../finance/index.js';
import { recordPosInventoryAudit } from '../../inventory/inventory-stock.service.js';
import { PostgresStockLedgerRepository, StockLedgerService, numericToFactor4 } from '../../inventory/ledger/index.js';
import { variantDisplayName } from '../pos-catalog.port.js';
import { assertPosSaleWithoutLiveFiscalDocument } from '../pos-fiscal-lock.js';
import { ShiftService, postgresShiftBackend } from '../shifts/index.js';
import { PostgresTefRepository, lockApprovedTefForSale, linkTefToSale } from '../tef/index.js';
import { SaleV2Error } from './sale-v2.types.js';

import type { PartyRole } from '../../parties/parties.types.js';
import type { ReachableParty } from '../../parties/party-reach.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { LedgerSqlClient, PostOptions, PostedMovement, StockMovementRequest, StoredMovementRow } from '../../inventory/ledger/index.js';
import type { CardMethod, CardTransactionRow } from '../tef/index.js';
import type { PosPaymentMethod } from '../pos.types.js';
import type { SaleTaxesOnTop } from '../../sales/sale-price.port.js';
import type { PosSaleV2Line, PosSaleV2Payment, PosSaleV2Status, SaleV2Scope } from './sale-v2.types.js';

/**
 * F5-D3: o que a venda v2 lê e grava no Postgres. TUDO roda na transação de quem chama (já no escopo da empresa e das unidades
 * da sessão: `withTenantScope`, dz23_app com RLS); nenhum método abre conexão própria (`f5-sem-segunda-conexao`).
 *
 * Travas (ADR-0007 §2.9 / ADR-0008 §2.3): a venda nova reivindica a chave (T1), trava a cobrança do cartão dela (`FOR UPDATE`),
 * passa pelo razão (T2–T5, `StockLedgerService.post`) e só então trava o turno com `FOR SHARE` (T6, o ÚLTIMO); o resto é
 * inserção (T7). O cancelamento trava a venda (`FOR UPDATE`, T1), o espelho e as cobranças dela, o razão, e o turno ATUAL com
 * `FOR UPDATE` (T6) quando devolve dinheiro. Nenhuma venda faz `UPDATE` na linha do turno.
 */

export interface SaleV2CatalogProduct {
  id: string;
  type: 'produto' | 'servico' | 'kit';
  name: string;
  priceCents: number;
}

export interface SaleV2Terminal { id: string; businessUnitId: string | null; defaultLocationId: string | null; active: boolean }

export interface SaleV2ShiftRow {
  id: string;
  terminalId: string | null;
  businessUnitId: string | null;
  status: 'aberto' | 'fechando' | 'fechado' | 'divergente';
  createdBy: string | null;
  operator: string;
}

export interface StoredSaleV2 {
  id: string;
  terminalId: string | null;
  shiftId: string;
  businessUnitId: string | null;
  ownerId: string | null;
  clientId: string | null;
  vendor: string | null;
  observations: string | null;
  items: PosSaleV2Line[];
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  changeCents: number;
  payments: PosSaleV2Payment[];
  status: PosSaleV2Status;
  createdAt: string;
  /** Dia da venda gravado no banco (AAAA-MM-DD). Ausente só em memória. */
  businessDate?: string;
  /** R-F6-57: a hora em que a venda sem internet foi feita; `null` = venda com internet. Ausente só em memória. */
  soldOfflineAt?: string | null;
  createdBy: string | null;
  cancelReason: string | null;
  canceledAt: string | null;
  canceledBy: string | null;
  /**
   * FIX-F5-O4 (B2): o instante da venda com os MICROSSEGUNDOS do banco (o `createdAt` em ISO só leva milissegundos) — a marca
   * da paginação por cursor, para nenhuma venda do mesmo milissegundo ser pulada. Interno: não sai na API.
   */
  cursorAt?: string;
}

export interface NewSaleV2 {
  id: string;
  shiftId: string;
  terminalId: string;
  businessUnitId: string | null;
  clientId: string | null;
  vendor: string | null;
  observations: string | null;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  changeCents: number;
  items: Array<Omit<PosSaleV2Line, 'totalCents'> & { kitComponents: KitComposition }>;
  payments: PosSaleV2Payment[];
  actorId: string;
}

/** A composição do kit na hora da venda (`null` no que não é kit): a margem do mês não muda quando o cadastro do kit muda. */
export type KitComposition = ReadonlyArray<{ productId: string; factor4: number }> | null;

export type ClaimResult = { kind: 'claimed'; claimId: string } | { kind: 'existing'; fingerprint: string | null; saleId: string | null } | { kind: 'invisible' };

export interface SaleV2ListQuery { ownerId: string | null; shiftId?: string; limit: number; cursor?: { createdAt: string; id: string } | null }

export interface SaleV2Effects<Tx> {
  /** Razão de estoque (ADR-0007): trava T2–T5 e grava; nunca abre conexão. */
  postStock(tx: Tx, scope: SaleV2Scope, actorId: string, requests: StockMovementRequest[], options: PostOptions<Tx>): Promise<PostedMovement[]>;
  defaultLocation(tx: Tx, scope: SaleV2Scope, actorId: string, businessUnitId: string | null): Promise<{ id: string }>;
  available(tx: Tx, scope: SaleV2Scope, items: Array<{ productId: string; locationId: string; lotId: string | null }>): Promise<Map<string, number>>;
  /** Movimentos `pos_sale` da venda (chave exata ou `<chave>:…`), em ordem de chave e id. */
  saleMovements(tx: Tx, scope: SaleV2Scope, effectKey: string): Promise<StoredMovementRow[]>;
  /** Trilha do razão (componente de kit que arredondou para 0,000) na MESMA transação. */
  stockAudit(context: { scope: SaleV2Scope; actorId: string }): NonNullable<PostOptions<Tx>['audit']>;
  /** Financeiro da F3 (`pos_finance_ledger_entries` → títulos e baixas), na transação da venda. Valores em reais exatos (centavos/100). */
  recordFinance(tx: Tx, input: FinanceInput): Promise<void>;
  reverseFinance(tx: Tx, input: FinanceInput & { originalEffectKey: string; reason: string }): Promise<void>;
  /** Devolução em dinheiro no turno ATUAL do terminal (`FOR UPDATE`, T6): F5-D2 `refundCashForCancellationIn`. */
  refundCash(tx: Tx, input: { scope: SaleV2Scope; actorId: string; foreignShift: 'not_found' | 'forbidden'; originalShiftId: string; saleId: string; amountCents: number; reason: string; operator: string }): Promise<void>;
  /** Trava o espelho em Vendas e confere nota fiscal viva (F4-H1): 409 SALE_LOCKED_BY_FISCAL_DOCUMENT. */
  assertNoLiveFiscalDocument(tx: Tx, scope: SaleV2Scope, saleId: string): Promise<void>;
  /** Cobrança aprovada da D4 travada (`FOR UPDATE`) e conferida; diferença → 422 POS_TEF_TRANSACTION_REQUIRED. */
  lockApprovedTef(tx: Tx, scope: SaleV2Scope, input: { transactionId: string; shiftId: string; method: CardMethod; installments: number; amountCents: number }): Promise<CardTransactionRow>;
  linkTef(tx: Tx, scope: SaleV2Scope, row: CardTransactionRow, saleId: string, actorId: string): Promise<void>;
  /** Cobranças ligadas à venda, travadas (`FOR UPDATE`), em ordem de id. */
  lockSaleTef(tx: Tx, scope: SaleV2Scope, saleId: string): Promise<CardTransactionRow[]>;
  /** Pede o desfazimento da cobrança da venda cancelada (fica `cancelamento` em andamento; a maquininha é chamada depois do COMMIT). */
  markTefCancellation(tx: Tx, scope: SaleV2Scope, row: CardTransactionRow, actorId: string, nextCheckAt: string): Promise<void>;
}

export interface FinanceInput {
  scope: SaleV2Scope;
  businessUnitId: string | null;
  saleId: string;
  effectKey: string;
  payments: Array<{ method: PosPaymentMethod; amount: number; installments?: number | undefined }>;
  total: number;
  actorId: string;
  clientId: string | null;
  /** R27: tributo dentro do preço, para o título já nascer separado (`null` = nada a separar, ou a conta não ficou pronta a tempo). */
  taxes?: SaleTaxesOnTop | null;
}

export interface SaleV2Repository<Tx> {
  catalog(tx: Tx, scope: SaleV2Scope, productIds: readonly string[]): Promise<Map<string, SaleV2CatalogProduct>>;
  kitComponents(tx: Tx, scope: SaleV2Scope, kitIds: readonly string[]): Promise<Map<string, Array<{ productId: string; factor4: number }>>>;
  terminal(tx: Tx, scope: SaleV2Scope, terminalId: string): Promise<SaleV2Terminal | null>;
  /** SEG-13: limite de desconto da empresa em pontos-base (o mesmo das Vendas); sem configuração, 10 000 (sem limite). */
  maxDiscountBp(tx: Tx, scope: SaleV2Scope): Promise<number>;
  /** FIX-O13C (H-01): a pessoa (cadastro) existe nesta empresa e não foi excluída — o cliente da venda é o id dela, nunca texto livre. */
  findParty(tx: Tx, scope: SaleV2Scope, partyId: string): Promise<ReachableParty | null>;
  /** `update` só no cancelamento com dinheiro a devolver: o turno da venda é travado uma vez, sem subir de FOR SHARE para FOR UPDATE. */
  shift(tx: Tx, scope: SaleV2Scope, shiftId: string, lock: 'none' | 'share' | 'update'): Promise<SaleV2ShiftRow | null>;
  /** Reivindica a chave (`INSERT … ON CONFLICT` com o alvo do índice da unidade ou da empresa): a única espera é a de outra transação com a MESMA chave. */
  claim(tx: Tx, scope: SaleV2Scope, input: { businessUnitId: string | null; key: string; fingerprint: string; actorId: string }): Promise<ClaimResult>;
  /** Leitura sem trava da chave já gravada (preparo: a repetição da venda devolve a venda mesmo com o turno já fechado). */
  findClaim(tx: Tx, scope: SaleV2Scope, businessUnitId: string | null, key: string): Promise<{ fingerprint: string | null; saleId: string | null } | null>;
  finishClaim(tx: Tx, scope: SaleV2Scope, claimId: string, saleId: string): Promise<void>;
  insertSale(tx: Tx, scope: SaleV2Scope, sale: NewSaleV2): Promise<void>;
  insertCashSale(tx: Tx, scope: SaleV2Scope, input: { shiftId: string; businessUnitId: string | null; saleId: string; amountCents: number; operator: string; actorId: string }): Promise<void>;
  insertOutbox(tx: Tx, scope: SaleV2Scope, rows: Array<{ businessUnitId: string | null; saleId: string; integration: string; effectKey: string; payload: Record<string, unknown> }>): Promise<void>;
  registerSalesSync(tx: Tx, scope: SaleV2Scope, input: { saleId: string; action: 'espelhar' | 'cancelar'; actorId: string; businessUnitId: string | null }): Promise<void>;
  sale(tx: Tx, scope: SaleV2Scope, saleId: string, lock: 'none' | 'update'): Promise<StoredSaleV2 | null>;
  markCanceled(tx: Tx, scope: SaleV2Scope, saleId: string, input: { reason: string; operator: string; actorId: string }): Promise<boolean>;
  listSales(tx: Tx, scope: SaleV2Scope, query: SaleV2ListQuery): Promise<StoredSaleV2[]>;
}

export interface SaleV2Backend<Tx = unknown> {
  readonly repository: SaleV2Repository<Tx>;
  readonly effects: SaleV2Effects<Tx>;
  transaction<T>(scope: SaleV2Scope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const uuidArray = (ids: readonly string[]) => sql`ARRAY[${sql.join(ids.map((id) => sql`${id.toLowerCase()}`), sql`, `)}]::uuid[]`;

/** Unidades visíveis (mesma regra do RLS, explícita): sem unidade sempre; com unidade só as da sessão (lista vazia = nenhuma). */
function unitFilter(column: ReturnType<typeof sql.raw>, scope: SaleV2Scope) {
  const units = [...new Set(scope.businessUnitIds ?? [])].filter(isUuid).map((id) => id.toLowerCase());
  return units.length > 0 ? sql`(${column} IS NULL OR ${column} = ANY (${uuidArray(units)}))` : sql`${column} IS NULL`;
}

/** bigint do Postgres (texto) → centavos inteiros seguros; nunca `Number` de `numeric` de dinheiro. */
export function centsOf(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`POS_SALE_CENTS_OUT_OF_RANGE:${String(value)}`);
}

const nullableCents = (value: unknown): number | null => (value === null || value === undefined ? null : centsOf(value));
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** `numeric(14,2)` em texto → centavos, sem float (preço do catálogo). */
function numericCents(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/u.exec(text);
  if (!match) return 0;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? -cents : cents;
}

/** Id de linha que ordena pela posição na venda (os 8 primeiros dígitos = posição; o resto do UUID v4 aleatório). */
export function positionalId(position: number): string {
  return `${position.toString(16).padStart(8, '0')}${randomUUID().slice(8)}`;
}

const SALE_SELECT = sql`SELECT s.id::text AS id, s.terminal_id::text AS terminal_id, s.register_id::text AS register_id, s.business_unit_id::text AS business_unit_id,
    r.created_by AS owner_id, s.client_id, s.vendor, s.observations, s.subtotal_cents::text AS subtotal_cents, s.discount_cents::text AS discount_cents,
    s.total_cents::text AS total_cents, s.change_cents::text AS change_cents, s.status, s.created_at, s.business_date::text AS business_date, s.sold_at, s.created_by, s.cancel_reason, s.canceled_at, s.canceled_by,
    pg_catalog.to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_exact
  FROM public.pos_sales AS s
  LEFT JOIN public.pos_cash_registers AS r ON r.id = s.register_id AND r.tenant_id = s.tenant_id AND r.company_id = s.company_id`;

export class PostgresSaleV2Repository implements SaleV2Repository<DatabaseTransaction> {
  async catalog(tx: DatabaseTransaction, scope: SaleV2Scope, productIds: readonly string[]): Promise<Map<string, SaleV2CatalogProduct>> {
    const ids = [...new Set(productIds.filter(isUuid).map((id) => id.toLowerCase()))];
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT i.id::text AS id, i.type, i.name, i.sale_price::text AS price, NULL::jsonb AS attributes
        FROM public.catalog_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.deleted_at IS NULL AND i.active AND i.id = ANY (${uuidArray(ids)})
      UNION ALL
      SELECT v.id::text AS id, i.type, i.name, COALESCE(v.sale_price, i.sale_price)::text AS price, v.attributes::jsonb AS attributes
        FROM public.catalog_item_variants AS v
        JOIN public.catalog_items AS i ON i.id = v.item_id AND i.tenant_id = v.tenant_id AND i.company_id = v.company_id
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.deleted_at IS NULL AND v.active AND i.deleted_at IS NULL AND i.active
         AND v.id = ANY (${uuidArray(ids)})`);
    return new Map((result.rows as Array<Record<string, unknown>>).map((row) => {
      const type = row.type === 'servico' ? 'servico' : row.type === 'kit' ? 'kit' : 'produto';
      // Variação: o nome gravado é o da rota antiga (F2-F1, variantDisplayName): "Pomada (cor: azul)".
      const name = row.attributes ? variantDisplayName(String(row.name), row.attributes as Record<string, unknown>) : String(row.name);
      return [String(row.id), { id: String(row.id), type, name, priceCents: numericCents(row.price) }];
    }));
  }

  async kitComponents(tx: DatabaseTransaction, scope: SaleV2Scope, kitIds: readonly string[]): Promise<Map<string, Array<{ productId: string; factor4: number }>>> {
    const ids = [...new Set(kitIds.filter(isUuid).map((id) => id.toLowerCase()))];
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT kit_item_id::text AS kit_id, COALESCE(component_variant_id, component_item_id)::text AS product_id, quantity::text AS quantity
        FROM public.catalog_kit_components
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL AND kit_item_id = ANY (${uuidArray(ids)})
       ORDER BY kit_item_id, position, id`);
    const components = new Map<string, Array<{ productId: string; factor4: number }>>();
    for (const row of result.rows as Array<Record<string, unknown>>) {
      const factor4 = numericToFactor4(String(row.quantity));
      if (factor4 <= 0) continue;
      const kitId = String(row.kit_id);
      components.set(kitId, [...(components.get(kitId) ?? []), { productId: String(row.product_id), factor4 }]);
    }
    return components;
  }

  async terminal(tx: DatabaseTransaction, scope: SaleV2Scope, terminalId: string): Promise<SaleV2Terminal | null> {
    if (!isUuid(terminalId)) return null;
    const result = await tx.execute(sql`
      SELECT id::text AS id, business_unit_id::text AS business_unit_id, default_location_id::text AS default_location_id, active
        FROM public.pos_terminals AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.id = ${terminalId.toLowerCase()}::uuid
         AND ${unitFilter(sql.raw('t.business_unit_id'), scope)}`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? { id: String(row.id), businessUnitId: textOrNull(row.business_unit_id), defaultLocationId: textOrNull(row.default_location_id), active: row.active === true } : null;
  }

  async maxDiscountBp(tx: DatabaseTransaction, scope: SaleV2Scope): Promise<number> {
    const result = await tx.execute<{ max_discount_bp: number }>(sql`
      SELECT s.max_discount_bp FROM public.sales_settings AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}`);
    return Number(result.rows[0]?.max_discount_bp ?? 10_000);
  }

  async findParty(tx: DatabaseTransaction, scope: SaleV2Scope, partyId: string): Promise<ReachableParty | null> {
    if (!isUuid(partyId)) return null;
    const result = await tx.execute<{ id: string; ownerId: string; roles: PartyRole[] }>(sql`
      SELECT p.id::text AS id, p.owner_id AS "ownerId", p.roles FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${partyId.toLowerCase()}::uuid AND p.deleted_at IS NULL`);
    return result.rows[0] ?? null;
  }

  async shift(tx: DatabaseTransaction, scope: SaleV2Scope, shiftId: string, lock: 'none' | 'share' | 'update'): Promise<SaleV2ShiftRow | null> {
    if (!isUuid(shiftId)) return null;
    const suffix = lock === 'share' ? sql` FOR SHARE OF r` : lock === 'update' ? sql` FOR UPDATE OF r` : sql``;
    const result = await tx.execute(sql`
      SELECT r.id::text AS id, r.terminal_id::text AS terminal_id, r.business_unit_id::text AS business_unit_id, r.status, r.created_by, r.operator
        FROM public.pos_cash_registers AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${shiftId.toLowerCase()}::uuid AND r.deleted_at IS NULL
         AND ${unitFilter(sql.raw('r.business_unit_id'), scope)}${suffix}`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id), terminalId: textOrNull(row.terminal_id), businessUnitId: textOrNull(row.business_unit_id),
      status: row.status as SaleV2ShiftRow['status'], createdBy: textOrNull(row.created_by), operator: String(row.operator ?? ''),
    };
  }

  async claim(tx: DatabaseTransaction, scope: SaleV2Scope, input: { businessUnitId: string | null; key: string; fingerprint: string; actorId: string }): Promise<ClaimResult> {
    const id = randomUUID();
    const inserted = input.businessUnitId
      ? await tx.execute(sql`
          INSERT INTO public.pos_finalize_idempotency (id, tenant_id, company_id, business_unit_id, idempotency_key, fingerprint, created_by, created_at)
          VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.businessUnitId}::uuid, ${input.key}, ${input.fingerprint}, ${input.actorId}, now())
          ON CONFLICT (tenant_id, company_id, business_unit_id, idempotency_key) WHERE business_unit_id IS NOT NULL DO NOTHING
          RETURNING id::text AS id`)
      : await tx.execute(sql`
          INSERT INTO public.pos_finalize_idempotency (id, tenant_id, company_id, business_unit_id, idempotency_key, fingerprint, created_by, created_at)
          VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, NULL, ${input.key}, ${input.fingerprint}, ${input.actorId}, now())
          ON CONFLICT (tenant_id, company_id, idempotency_key) WHERE business_unit_id IS NULL DO NOTHING
          RETURNING id::text AS id`);
    if (inserted.rows[0]) return { kind: 'claimed', claimId: String((inserted.rows[0] as { id: string }).id) };
    const existing = await this.findClaim(tx, scope, input.businessUnitId, input.key);
    return existing ? { kind: 'existing', ...existing } : { kind: 'invisible' };
  }

  async findClaim(tx: DatabaseTransaction, scope: SaleV2Scope, businessUnitId: string | null, key: string): Promise<{ fingerprint: string | null; saleId: string | null } | null> {
    const existing = await tx.execute(sql`
      SELECT fingerprint, sale_id::text AS sale_id FROM public.pos_finalize_idempotency
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND idempotency_key = ${key}
         AND business_unit_id IS NOT DISTINCT FROM ${businessUnitId}::uuid`);
    const row = existing.rows[0] as { fingerprint: string | null; sale_id: string | null } | undefined;
    return row ? { fingerprint: row.fingerprint, saleId: row.sale_id } : null;
  }

  async finishClaim(tx: DatabaseTransaction, scope: SaleV2Scope, claimId: string, saleId: string): Promise<void> {
    await tx.execute(sql`UPDATE public.pos_finalize_idempotency SET sale_id = ${saleId}::uuid
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${claimId}::uuid AND sale_id IS NULL`);
  }

  async insertSale(tx: DatabaseTransaction, scope: SaleV2Scope, sale: NewSaleV2): Promise<void> {
    // F5-D3: só as colunas *_cents (o gatilho da 20261213000300 calcula as colunas antigas em reais, exatas).
    await tx.execute(sql`
      INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, client_id, vendor, observations,
        discount_cents, subtotal_cents, total_cents, change_cents, status, synced, created_by, updated_by, created_at, updated_at)
      VALUES (${sale.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${sale.businessUnitId}::uuid, ${sale.shiftId}::uuid, ${sale.terminalId}::uuid,
        ${sale.clientId}, ${sale.vendor}, ${sale.observations}, ${sale.discountCents}, ${sale.subtotalCents}, ${sale.totalCents}, ${sale.changeCents},
        'concluida', true, ${sale.actorId}, ${sale.actorId}, now(), now())`);
    for (const [index, item] of sale.items.entries()) {
      await tx.execute(sql`
        INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, unit_price_cents, quantity, discount_cents,
          lot_id, price_divergence_cents, stock_pending, kit_components, created_at)
        VALUES (${positionalId(index)}::uuid, ${scope.tenantId}, ${scope.companyId}, ${sale.id}::uuid, ${item.productId}, ${item.name}, ${item.unitPriceCents},
          ${quantityToDecimalString(item.qtyMilli)}::numeric, ${item.discountCents}, ${item.lotId}::uuid, ${item.priceDivergenceCents}, ${item.stockPending},
          ${item.kitComponents === null ? null : JSON.stringify(item.kitComponents)}::jsonb, now())`);
    }
    for (const [index, payment] of sale.payments.entries()) {
      await tx.execute(sql`
        INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount_cents, installments, created_at)
        VALUES (${positionalId(index)}::uuid, ${scope.tenantId}, ${scope.companyId}, ${sale.id}::uuid, ${payment.method}, ${payment.amountCents},
          ${payment.installments === null ? null : String(payment.installments)}::numeric, now())`);
    }
  }

  async insertCashSale(tx: DatabaseTransaction, scope: SaleV2Scope, input: { shiftId: string; businessUnitId: string | null; saleId: string; amountCents: number; operator: string; actorId: string }): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, business_unit_id, register_id, sale_id, type, amount_cents, reason, operator, created_by, created_at)
      VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${input.businessUnitId}::uuid, ${input.shiftId}::uuid, ${input.saleId}::uuid, 'venda',
        ${input.amountCents}, ${`Venda PDV ${input.saleId}`}, ${input.operator}, ${input.actorId}, now())`);
  }

  async insertOutbox(tx: DatabaseTransaction, scope: SaleV2Scope, rows: Array<{ businessUnitId: string | null; saleId: string; integration: string; effectKey: string; payload: Record<string, unknown> }>): Promise<void> {
    for (const row of rows) {
      await tx.execute(sql`
        INSERT INTO public.pos_sale_integration_outbox (id, tenant_id, company_id, business_unit_id, sale_id, integration, effect_key, status, payload, created_at, processed_at)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.businessUnitId}::uuid, ${row.saleId}::uuid, ${row.integration}, ${row.effectKey},
          'processed', ${JSON.stringify(row.payload)}::jsonb, now(), now())`);
    }
  }

  async registerSalesSync(tx: DatabaseTransaction, scope: SaleV2Scope, input: { saleId: string; action: 'espelhar' | 'cancelar'; actorId: string; businessUnitId: string | null }): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.pos_sale_sales_sync (tenant_id, company_id, business_unit_id, sale_id, action, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.businessUnitId}::uuid, ${input.saleId}::uuid, ${input.action}, ${input.actorId}, ${input.actorId})
      ON CONFLICT (tenant_id, company_id, sale_id, action) DO NOTHING`);
  }

  async sale(tx: DatabaseTransaction, scope: SaleV2Scope, saleId: string, lock: 'none' | 'update'): Promise<StoredSaleV2 | null> {
    if (!isUuid(saleId)) return null;
    const suffix = lock === 'update' ? sql` FOR UPDATE OF s` : sql``;
    const result = await tx.execute(sql`${SALE_SELECT}
      WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ${saleId.toLowerCase()}::uuid AND s.deleted_at IS NULL
        AND ${unitFilter(sql.raw('s.business_unit_id'), scope)}${suffix}`);
    const rows = await this.hydrate(tx, scope, result.rows as Array<Record<string, unknown>>);
    return rows[0] ?? null;
  }

  async markCanceled(tx: DatabaseTransaction, scope: SaleV2Scope, saleId: string, input: { reason: string; operator: string; actorId: string }): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.pos_sales SET status = 'cancelada', cancel_reason = ${input.reason}, canceled_at = now(), canceled_by = ${input.operator},
             updated_at = now(), updated_by = ${input.actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid AND status = 'concluida' AND deleted_at IS NULL
      RETURNING id::text AS id`);
    return result.rows.length > 0;
  }

  async listSales(tx: DatabaseTransaction, scope: SaleV2Scope, query: SaleV2ListQuery): Promise<StoredSaleV2[]> {
    const owner = query.ownerId === null ? sql`` : sql` AND r.created_by = ${query.ownerId}`;
    const shift = query.shiftId && isUuid(query.shiftId) ? sql` AND s.register_id = ${query.shiftId.toLowerCase()}::uuid` : sql``;
    const cursor = query.cursor && isUuid(query.cursor.id)
      ? sql` AND (s.created_at, s.id) < (${query.cursor.createdAt}::timestamptz, ${query.cursor.id.toLowerCase()}::uuid)` : sql``;
    const result = await tx.execute(sql`${SALE_SELECT}
      WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.deleted_at IS NULL
        AND ${unitFilter(sql.raw('s.business_unit_id'), scope)}${owner}${shift}${cursor}
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ${query.limit}`);
    return this.hydrate(tx, scope, result.rows as Array<Record<string, unknown>>);
  }

  private async hydrate(tx: DatabaseTransaction, scope: SaleV2Scope, rows: Array<Record<string, unknown>>): Promise<StoredSaleV2[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => String(row.id));
    const items = await tx.execute(sql`
      SELECT sale_id::text AS sale_id, product_id, name, quantity::text AS quantity, unit_price_cents::text AS unit_price_cents, discount_cents::text AS discount_cents,
             lot_id::text AS lot_id, price_divergence_cents::text AS price_divergence_cents, stock_pending
        FROM public.pos_sale_items
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sale_id = ANY (${uuidArray(ids)})
       ORDER BY sale_id, created_at, id`);
    const payments = await tx.execute(sql`
      SELECT sale_id::text AS sale_id, method, amount_cents::text AS amount_cents, installments::text AS installments
        FROM public.pos_sale_payments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sale_id = ANY (${uuidArray(ids)})
       ORDER BY sale_id, created_at, id`);
    const itemsBy = new Map<string, PosSaleV2Line[]>();
    for (const row of items.rows as Array<Record<string, unknown>>) {
      const qtyMilli = numericToQtyMilli(String(row.quantity));
      const unitPriceCents = centsOf(row.unit_price_cents);
      const discountCents = centsOf(row.discount_cents);
      const line: PosSaleV2Line = {
        productId: String(row.product_id), name: String(row.name), qtyMilli, unitPriceCents, discountCents,
        totalCents: lineTotal(qtyMilli, unitPriceCents, discountCents), lotId: textOrNull(row.lot_id),
        priceDivergenceCents: nullableCents(row.price_divergence_cents), stockPending: row.stock_pending === true,
      };
      itemsBy.set(String(row.sale_id), [...(itemsBy.get(String(row.sale_id)) ?? []), line]);
    }
    const paymentsBy = new Map<string, PosSaleV2Payment[]>();
    for (const row of payments.rows as Array<Record<string, unknown>>) {
      const installments = row.installments === null || row.installments === undefined ? null : Number.parseInt(String(row.installments), 10);
      paymentsBy.set(String(row.sale_id), [...(paymentsBy.get(String(row.sale_id)) ?? []), {
        method: row.method as PosPaymentMethod, amountCents: centsOf(row.amount_cents), installments: Number.isSafeInteger(installments) ? installments : null,
      }]);
    }
    return rows.map((row) => ({
      id: String(row.id), terminalId: textOrNull(row.terminal_id), shiftId: String(row.register_id), businessUnitId: textOrNull(row.business_unit_id),
      ownerId: textOrNull(row.owner_id), clientId: textOrNull(row.client_id), vendor: textOrNull(row.vendor), observations: textOrNull(row.observations),
      items: itemsBy.get(String(row.id)) ?? [], subtotalCents: centsOf(row.subtotal_cents), discountCents: centsOf(row.discount_cents),
      totalCents: centsOf(row.total_cents), changeCents: centsOf(row.change_cents), payments: paymentsBy.get(String(row.id)) ?? [],
      status: row.status === 'cancelada' ? 'cancelada' : 'concluida', createdAt: iso(row.created_at), businessDate: String(row.business_date), soldOfflineAt: isoOrNull(row.sold_at), createdBy: textOrNull(row.created_by),
      cancelReason: textOrNull(row.cancel_reason), canceledAt: isoOrNull(row.canceled_at), canceledBy: textOrNull(row.canceled_by),
      ...(typeof row.created_at_exact === 'string' ? { cursorAt: row.created_at_exact } : {}),
    }));
  }
}

/** Linha gravada: bruto pela NBR 5891 (meio-par, `divideRoundHalfEven`), menos o desconto da linha. */
function lineTotal(qtyMilli: number, unitPriceCents: number, discountCents: number): number {
  return Number(divideRoundHalfEven(BigInt(qtyMilli) * BigInt(unitPriceCents), 1000n)) - discountCents;
}

/* ------------------------------------------------------------------------------------------------
 * Efeitos de outros domínios no Postgres (todos na transação recebida)
 * ---------------------------------------------------------------------------------------------- */

export function postgresSaleV2Effects(database: DatabaseService): SaleV2Effects<DatabaseTransaction> {
  const ledgerRepository = new PostgresStockLedgerRepository();
  const ledger = new StockLedgerService<LedgerSqlClient>(ledgerRepository);
  const finance = new PosFinanceLedgerService<DatabaseTransaction>();
  const shifts = new ShiftService(postgresShiftBackend(database));
  const tef = new PostgresTefRepository();
  return {
    postStock: (tx, scope, actorId, requests, options) => ledger.post(tx, scope, actorId, requests, options),
    defaultLocation: (tx, scope, actorId, businessUnitId) => ledger.resolveDefaultSalesLocation(tx, scope, actorId, businessUnitId),
    available: (tx, scope, items) => ledger.available(tx, scope, items),
    saleMovements: (tx, scope, effectKey) => ledgerRepository.movementsByEffectPrefix(tx, scope, 'pos_sale', effectKey),
    stockAudit: ({ scope, actorId }) => (event, tx) => recordPosInventoryAudit(event, tx, { scope, actorId }),
    recordFinance: (tx, input) => finance.recordSale({
      db: tx, tenantId: input.scope.tenantId, companyId: input.scope.companyId, ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
      saleId: input.saleId, effectKey: input.effectKey, payments: input.payments, total: input.total, actorId: input.actorId, clientId: input.clientId ?? undefined,
      taxes: input.taxes ?? null,
    }),
    reverseFinance: (tx, input) => finance.reverseSale({
      db: tx, tenantId: input.scope.tenantId, companyId: input.scope.companyId, ...(input.businessUnitId ? { businessUnitId: input.businessUnitId } : {}),
      saleId: input.saleId, effectKey: input.effectKey, originalEffectKey: input.originalEffectKey, payments: input.payments, total: input.total,
      actorId: input.actorId, clientId: input.clientId ?? undefined, reason: input.reason,
    }),
    refundCash: async (tx, input) => {
      await shifts.refundCashForCancellationIn(tx, {
        scope: { tenantId: input.scope.tenantId, companyId: input.scope.companyId, businessUnitIds: [...(input.scope.businessUnitIds ?? [])] },
        actorId: input.actorId, ownerOnly: false, foreignShift: input.foreignShift,
      }, { originalShiftId: input.originalShiftId, saleId: input.saleId, amountCents: input.amountCents, reason: input.reason, operator: input.operator });
    },
    assertNoLiveFiscalDocument: (tx, scope, saleId) => assertPosSaleWithoutLiveFiscalDocument(tx, scope, saleId),
    lockApprovedTef: (tx, scope, input) => lockApprovedTefForSale(tef, tx, scope, input),
    linkTef: async (tx, scope, row, saleId, actorId) => { await linkTefToSale(tef, tx, scope, row, saleId, actorId); },
    lockSaleTef: async (tx, scope, saleId) => {
      const ids = await tx.execute(sql`SELECT id::text AS id FROM public.pos_card_transactions
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sale_id = ${saleId}::uuid ORDER BY id`);
      const rows: CardTransactionRow[] = [];
      for (const { id } of ids.rows as Array<{ id: string }>) {
        const row = await tef.lock(tx, scope, id);
        if (row) rows.push(row);
      }
      return rows;
    },
    markTefCancellation: async (tx, scope, row, actorId, nextCheckAt) => {
      if (row.status !== 'aprovada' || row.pendingOperation !== null) return;
      const updated = await tef.update(tx, scope, row.id, row.version, {
        pendingOperation: 'cancelamento', cancelIdempotencyKey: `pos-v2-venda-cancelada:${row.id}`,
        cancelFingerprint: saleTefCancelFingerprint(row.id), cancelReason: 'Venda do PDV cancelada no caixa: desfazer a cobrança na maquininha.',
        nextCheckAt,
      }, actorId);
      if (!updated) throw new SaleV2Error('POS_SALE_CONCURRENT_UPDATE');
    },
  };
}

/** Impressão do desfazimento pedido pelo cancelamento da venda (a mesma regra da D4: SHA-256 hexadecimal). */
export function saleTefCancelFingerprint(transactionId: string): string {
  return createHash('sha256').update(`pos-tef-cancel-sale:${transactionId.toLowerCase()}`, 'utf8').digest('hex');
}

export function postgresSaleV2Backend(database: DatabaseService): SaleV2Backend<DatabaseTransaction> {
  return {
    repository: new PostgresSaleV2Repository(),
    effects: postgresSaleV2Effects(database),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

