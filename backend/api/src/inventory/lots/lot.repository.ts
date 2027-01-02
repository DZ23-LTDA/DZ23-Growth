/**
 * F5-B3: armazenamento dos lotes (leitura e correção) e dos alertas de vencimento. A interface `LotRepository<Tx>` é o que o
 * serviço e a rotina usam; aqui também fica a implementação Postgres (`PostgresLotRepository`), que SÓ usa a transação
 * recebida (nunca abre conexão; `f5-sem-segunda-conexao.test.ts`). O RLS do `dz23_app` limita tudo à empresa da transação.
 *
 * Toda leitura tem `ORDER BY` total (último critério = id). Lote nasce só pelo razão (B2); aqui não há INSERT de lote.
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { pageTotal, uuidList } from '../ledger/sql-lists.js';
import { databaseErrorCode } from '../ledger/stock-ledger.repository.js';
import { DEFAULT_EXPIRY_ALERT_DAYS, InventoryLotError } from './lot.types.js';

import type { BusinessTimeZoneSource } from '../../companies/business-time-zone.js';
import type { LedgerSqlClient } from '../ledger/stock-ledger.repository.js';
import type { ExpiringLotRow, InventoryLot, InventoryScope, LotExpiryAlertRow } from './lot.types.js';
import type { PartyReach } from '../../parties/party-reach.js';
import type { PartyRole } from '../../parties/parties.types.js';

/** Lote × depósito com saldo, como o banco devolve (o serviço calcula disponível e vencido). */
export interface LotBalanceRow extends InventoryLot {
  productName: string;
  locationId: string;
  locationCode: string;
  businessUnitId: string | null;
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
}

export interface LotBalanceFilter {
  /** Depósitos que a pessoa enxerga (vazio = nada). */
  locationIds: readonly string[];
  productId?: string;
  expiringBefore?: string;
  limit: number;
  offset: number;
}

/** Valores finais do lote depois da correção (o serviço resolve o patch). */
export interface LotUpdate {
  manufacturedOn: string | null;
  supplierPartyId: string | null;
  expiresOn: string | null;
}

export interface ExpiringLotFilter {
  /** Hoje (data de negócio). */
  today: string;
  /** Antecedência da empresa (1–365). */
  alertDays: number;
  /** Teto da rodada (a rotina pede teto + 1 para saber se passou). */
  limit: number;
}

/** Candidato a alerta com o alerta mais urgente já gravado (nulo = nenhum). */
export type ExpiringLotCandidate = ExpiringLotRow & { alertedMinThreshold: number | null };

export interface ExpiryAlertBellRow extends LotExpiryAlertRow {
  lotCode: string;
  productName: string;
  /** Σ em mãos do lote nos depósitos que a pessoa enxerga, agora. */
  visibleOnHandMilli: number;
}

/** `businessTimeZone` (FUSO-EMPRESA): o fuso da empresa na transação recebida; sem ele (memória), o padrão. */
export interface LotRepository<Tx> extends BusinessTimeZoneSource<Tx> {
  listLotBalances(tx: Tx, scope: InventoryScope, filter: LotBalanceFilter): Promise<{ rows: LotBalanceRow[]; total: number }>;
  findLot(tx: Tx, scope: InventoryScope, lotId: string, lock: boolean): Promise<InventoryLot | null>;
  /** FIX-F5-O3 (M4): depósitos onde o lote tem saldo (em mãos, reservado ou bloqueado), em ordem de id. */
  lotStockLocationIds(tx: Tx, scope: InventoryScope, lotId: string): Promise<string[]>;
  /** O lote já tem movimento no razão? */
  hasMovements(tx: Tx, scope: InventoryScope, lotId: string): Promise<boolean>;
  /** O produto do lote exige validade (`catalog_items.tracks_expiry`, do item ou do item da variação)? */
  productTracksExpiry(tx: Tx, scope: InventoryScope, productId: string): Promise<boolean>;
  /** `reaches`: alcance de quem escolhe; fora dele é como se a pessoa não existisse. */
  supplierExists(tx: Tx, scope: InventoryScope, partyId: string, reaches?: PartyReach): Promise<boolean>;
  updateLot(tx: Tx, scope: InventoryScope, actorId: string, lotId: string, update: LotUpdate): Promise<void>;
  /** `inventory_settings.expiry_alert_days` da empresa (sem linha: o padrão). */
  expiryAlertDays(tx: Tx, scope: InventoryScope): Promise<number>;
  /** Lotes com saldo e validade até hoje + antecedência que ainda NÃO têm alerta na faixa de hoje (ou numa mais urgente). */
  expiringLots(tx: Tx, scope: InventoryScope, filter: ExpiringLotFilter): Promise<ExpiringLotCandidate[]>;
  /** Grava o alerta (id idempotente; `ON CONFLICT (id) DO NOTHING`, alvo explícito). `true` = gravou agora. */
  insertExpiryAlert(tx: Tx, scope: InventoryScope, actorId: string, alert: Omit<LotExpiryAlertRow, 'createdAt'>): Promise<boolean>;
  /** Sino: o alerta mais urgente de cada lote ainda com saldo nos depósitos visíveis; total + primeiros `limit`. */
  listExpiryAlerts(tx: Tx, scope: InventoryScope, filter: { locationIds: readonly string[]; limit: number }): Promise<{ rows: ExpiryAlertBellRow[]; total: number }>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | null | undefined): value is string => typeof value === 'string' && UUID.test(value);
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const qty = (value: unknown): number => numericToQtyMilli(String(value));

function toLot(row: Record<string, unknown>): InventoryLot {
  return {
    id: String(row.id), productId: String(row.product_id), code: String(row.code), manufacturedOn: text(row.manufactured_on),
    expiresOn: text(row.expires_on), supplierPartyId: text(row.supplier_party_id),
  };
}

/** Nome do produto: o item, ou o item da variação (o mesmo jeito do razão, `listBalances`). */
const PRODUCT_NAME_JOINS = sql`
  LEFT JOIN public.catalog_items AS item ON item.tenant_id = l.tenant_id AND item.company_id = l.company_id AND item.id = l.product_id
  LEFT JOIN public.catalog_item_variants AS variant ON variant.tenant_id = l.tenant_id AND variant.company_id = l.company_id AND variant.id = l.product_id
  LEFT JOIN public.catalog_items AS variant_item ON variant_item.tenant_id = variant.tenant_id AND variant_item.company_id = variant.company_id AND variant_item.id = variant.item_id`;

/** Erros do banco na correção do lote → código do domínio (o resto sobe como veio). */
export function translateLotDatabaseError(error: unknown): unknown {
  if (error instanceof InventoryLotError) return error;
  const code = databaseErrorCode(error);
  const detail = [(error as Error | null)?.message, (error as { cause?: Error } | null)?.cause?.message, (error as { cause?: { hint?: string } } | null)?.cause?.hint,
    (error as { cause?: { constraint?: string } } | null)?.cause?.constraint].filter((part): part is string => typeof part === 'string').join(' ');
  if (code === '40P01' || code === '40001' || code === '55P03') return new InventoryLotError('INVENTORY_LOT_CONCURRENT_UPDATE', undefined, { databaseCode: code });
  if (/INVENTORY_LOT_EXPIRY_REQUIRED/u.test(detail)) return new InventoryLotError('INVENTORY_LOT_EXPIRY_REQUIRED');
  if (/inventory_lots_dates_check/u.test(detail)) return new InventoryLotError('INVENTORY_LOT_DATES_INVALID');
  if (code === '23503' && /inventory_lots_supplier_fkey/u.test(detail)) return new InventoryLotError('INVENTORY_LOT_SUPPLIER_NOT_FOUND');
  return error;
}

export class PostgresLotRepository implements LotRepository<LedgerSqlClient> {
  async businessTimeZone(tx: LedgerSqlClient, scope: InventoryScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async listLotBalances(tx: LedgerSqlClient, scope: InventoryScope, filter: LotBalanceFilter): Promise<{ rows: LotBalanceRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const product = filter.productId === undefined ? sql`` : isUuid(filter.productId) ? sql`AND l.product_id = ${filter.productId}::uuid` : sql`AND FALSE`;
    const expiring = filter.expiringBefore === undefined ? sql`` : sql`AND l.expires_on IS NOT NULL AND l.expires_on <= ${filter.expiringBefore}::date`;
    const fromWhere = sql`FROM public.inventory_location_balances AS b
        JOIN public.inventory_lots AS l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.lot_id
        JOIN public.inventory_locations AS loc ON loc.tenant_id = b.tenant_id AND loc.company_id = b.company_id AND loc.id = b.location_id
        ${PRODUCT_NAME_JOINS}
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.on_hand > 0
         AND b.location_id = ANY(${uuidList(locations)}) ${product} ${expiring}`;
    const result = await tx.execute(sql`
      SELECT l.id::text AS id, l.product_id::text AS product_id, l.code, l.manufactured_on::text AS manufactured_on, l.expires_on::text AS expires_on,
             l.supplier_party_id::text AS supplier_party_id, COALESCE(item.name, variant_item.name, '') AS product_name,
             b.location_id::text AS location_id, loc.code AS location_code, loc.business_unit_id::text AS business_unit_id,
             b.on_hand::text AS on_hand, b.reserved::text AS reserved, b.blocked::text AS blocked, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY l.expires_on NULLS LAST, l.code, l.id, loc.code, b.location_id
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    return {
      total: await pageTotal(tx, rows, filter.offset, fromWhere),
      rows: rows.map((row) => ({
        ...toLot(row), productName: String(row.product_name), locationId: String(row.location_id), locationCode: String(row.location_code),
        businessUnitId: text(row.business_unit_id), onHandMilli: qty(row.on_hand), reservedMilli: qty(row.reserved), blockedMilli: qty(row.blocked),
      })),
    };
  }

  async findLot(tx: LedgerSqlClient, scope: InventoryScope, lotId: string, lock: boolean): Promise<InventoryLot | null> {
    if (!isUuid(lotId)) return null;
    const result = await tx.execute(sql`
      SELECT id::text AS id, product_id::text AS product_id, code, manufactured_on::text AS manufactured_on, expires_on::text AS expires_on,
             supplier_party_id::text AS supplier_party_id
        FROM public.inventory_lots
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${lotId}::uuid
       ${lock ? sql`FOR UPDATE` : sql``}
    `);
    const row = rowsOf(result)[0];
    return row ? toLot(row) : null;
  }

  async lotStockLocationIds(tx: LedgerSqlClient, scope: InventoryScope, lotId: string): Promise<string[]> {
    if (!isUuid(lotId)) return [];
    const result = await tx.execute(sql`
      SELECT DISTINCT b.location_id::text AS location_id FROM public.inventory_location_balances AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.lot_id = ${lotId}::uuid
         AND (b.on_hand > 0 OR b.reserved > 0 OR b.blocked > 0)
       ORDER BY 1`);
    return rowsOf(result).map((row) => String(row.location_id));
  }

  async hasMovements(tx: LedgerSqlClient, scope: InventoryScope, lotId: string): Promise<boolean> {
    if (!isUuid(lotId)) return false;
    const result = await tx.execute(sql`
      SELECT EXISTS (SELECT 1 FROM public.inventory_stock_movements
                      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND lot_id = ${lotId}::uuid) AS moved
    `);
    return rowsOf(result)[0]?.moved === true;
  }

  async productTracksExpiry(tx: LedgerSqlClient, scope: InventoryScope, productId: string): Promise<boolean> {
    if (!isUuid(productId)) return false;
    const result = await tx.execute(sql`
      SELECT COALESCE(item.tracks_expiry, variant_item.tracks_expiry, false) AS tracks_expiry
        FROM (SELECT ${productId}::uuid AS product_id, ${scope.tenantId}::text AS tenant_id, ${scope.companyId}::text AS company_id) AS l
        ${PRODUCT_NAME_JOINS}
    `);
    return rowsOf(result)[0]?.tracks_expiry === true;
  }

  async supplierExists(tx: LedgerSqlClient, scope: InventoryScope, partyId: string, reaches?: PartyReach): Promise<boolean> {
    if (!isUuid(partyId)) return false;
    const result = await tx.execute(sql`
      SELECT id::text AS id, roles, owner_id FROM public.parties WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid
    `);
    const party = rowsOf(result)[0];
    return party !== undefined && reaches?.({ id: String(party.id), roles: party.roles as PartyRole[], ownerId: String(party.owner_id ?? '') }) !== false;
  }

  async updateLot(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, lotId: string, update: LotUpdate): Promise<void> {
    try {
      const result = await tx.execute(sql`
        UPDATE public.inventory_lots
           SET manufactured_on = ${update.manufacturedOn}::date, supplier_party_id = ${update.supplierPartyId}::uuid, expires_on = ${update.expiresOn}::date,
               updated_by = ${actorId}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${lotId}::uuid
         RETURNING id
      `);
      if (rowsOf(result).length !== 1) throw new InventoryLotError('INVENTORY_LOT_CONCURRENT_UPDATE');
    } catch (error) {
      throw translateLotDatabaseError(error);
    }
  }

  async expiryAlertDays(tx: LedgerSqlClient, scope: InventoryScope): Promise<number> {
    const result = await tx.execute(sql`
      SELECT expiry_alert_days FROM public.inventory_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
    `);
    const value = rowsOf(result)[0]?.expiry_alert_days;
    return value === undefined || value === null ? DEFAULT_EXPIRY_ALERT_DAYS : Number(value);
  }

  async expiringLots(tx: LedgerSqlClient, scope: InventoryScope, filter: ExpiringLotFilter): Promise<ExpiringLotCandidate[]> {
    // Faixa de hoje (a mesma de `thresholdFor`): 0 se vence hoje ou venceu; 7 se faltam até 7 dias e a antecedência passa
    // de 7; senão a antecedência. Fica de fora o lote que já tem alerta nessa faixa ou numa mais urgente.
    const result = await tx.execute(sql`
      WITH candidates AS (
        SELECT l.id, l.product_id, l.code, l.expires_on, SUM(b.on_hand) AS on_hand, (l.expires_on - ${filter.today}::date) AS days_left
          FROM public.inventory_lots AS l
          JOIN public.inventory_location_balances AS b ON b.tenant_id = l.tenant_id AND b.company_id = l.company_id AND b.lot_id = l.id
         WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId}
           AND l.expires_on IS NOT NULL AND l.expires_on <= (${filter.today}::date + ${filter.alertDays}::integer)
         GROUP BY l.id, l.product_id, l.code, l.expires_on
        HAVING SUM(b.on_hand) > 0
      ), banded AS (
        SELECT c.*, CASE WHEN c.days_left <= 0 THEN 0 WHEN ${filter.alertDays}::integer > 7 AND c.days_left <= 7 THEN 7 ELSE ${filter.alertDays}::integer END AS band
          FROM candidates AS c
      )
      SELECT banded.id::text AS id, banded.product_id::text AS product_id, banded.code, banded.expires_on::text AS expires_on, banded.on_hand::text AS on_hand,
             (SELECT MIN(alert.threshold_days) FROM public.inventory_lot_expiry_alerts AS alert
               WHERE alert.tenant_id = ${scope.tenantId} AND alert.company_id = ${scope.companyId} AND alert.lot_id = banded.id) AS alerted_min
        FROM banded
       WHERE NOT EXISTS (SELECT 1 FROM public.inventory_lot_expiry_alerts AS alert
                          WHERE alert.tenant_id = ${scope.tenantId} AND alert.company_id = ${scope.companyId} AND alert.lot_id = banded.id
                            AND alert.threshold_days <= banded.band)
       ORDER BY banded.expires_on, banded.code, banded.id
       LIMIT ${filter.limit}
    `);
    return rowsOf(result).map((row) => ({
      lotId: String(row.id), productId: String(row.product_id), code: String(row.code), expiresOn: String(row.expires_on), onHandMilli: qty(row.on_hand),
      alertedMinThreshold: row.alerted_min === null || row.alerted_min === undefined ? null : Number(row.alerted_min),
    }));
  }

  async insertExpiryAlert(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, alert: Omit<LotExpiryAlertRow, 'createdAt'>): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.inventory_lot_expiry_alerts (id, tenant_id, company_id, lot_id, product_id, threshold_days, expires_on, on_hand, business_date, created_by)
      VALUES (${alert.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${alert.lotId}::uuid, ${alert.productId}::uuid, ${alert.thresholdDays},
              ${alert.expiresOn}::date, ${quantityToDecimalString(alert.onHandMilli)}::numeric, ${alert.businessDate}::date, ${actorId})
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `);
    return rowsOf(result).length === 1;
  }

  async listExpiryAlerts(tx: LedgerSqlClient, scope: InventoryScope, filter: { locationIds: readonly string[]; limit: number }): Promise<{ rows: ExpiryAlertBellRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const result = await tx.execute(sql`
      WITH latest AS (
        SELECT DISTINCT ON (alert.lot_id) alert.id, alert.lot_id, alert.product_id, alert.threshold_days, alert.expires_on, alert.on_hand,
               alert.business_date, alert.created_at
          FROM public.inventory_lot_expiry_alerts AS alert
         WHERE alert.tenant_id = ${scope.tenantId} AND alert.company_id = ${scope.companyId}
         ORDER BY alert.lot_id, alert.threshold_days, alert.created_at DESC, alert.id
      ), visible AS (
        SELECT b.lot_id, SUM(b.on_hand) AS on_hand
          FROM public.inventory_location_balances AS b
         WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.lot_id IS NOT NULL AND b.location_id = ANY(${uuidList(locations)})
         GROUP BY b.lot_id
        HAVING SUM(b.on_hand) > 0
      )
      SELECT latest.id::text AS id, latest.lot_id::text AS lot_id, latest.product_id::text AS product_id, latest.threshold_days, latest.expires_on::text AS expires_on,
             latest.on_hand::text AS on_hand, latest.business_date::text AS business_date,
             to_char(latest.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
             l.code AS lot_code, COALESCE(item.name, variant_item.name, '') AS product_name, visible.on_hand::text AS visible_on_hand, count(*) OVER () AS total
        FROM latest
        JOIN visible ON visible.lot_id = latest.lot_id
        JOIN public.inventory_lots AS l ON l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.id = latest.lot_id
        ${PRODUCT_NAME_JOINS}
       ORDER BY latest.expires_on, latest.threshold_days, latest.created_at DESC, latest.id
       LIMIT ${filter.limit}
    `);
    const rows = rowsOf(result);
    return {
      total: rows[0] ? Number(rows[0].total) : 0,
      rows: rows.map((row) => ({
        id: String(row.id), lotId: String(row.lot_id), productId: String(row.product_id), thresholdDays: Number(row.threshold_days), expiresOn: String(row.expires_on),
        onHandMilli: qty(row.on_hand), businessDate: String(row.business_date), createdAt: String(row.created_at), lotCode: String(row.lot_code),
        productName: String(row.product_name), visibleOnHandMilli: qty(row.visible_on_hand),
      })),
    };
  }
}
