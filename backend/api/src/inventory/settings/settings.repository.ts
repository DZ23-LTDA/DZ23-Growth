import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { InventorySettings, InventorySettingsScope } from './settings.types.js';

/**
 * FIX-O7 (P-e): leitura e gravação de `public.inventory_settings` na transação da operação (escopo da empresa, RLS do
 * dz23_app: SELECT, INSERT e UPDATE são os únicos privilégios). Nenhum método abre conexão (`f5-sem-segunda-conexao`).
 * Uma linha por empresa (`inventory_settings_company_key`); a versão sai de `updated_at` (ver `settings.types.ts`).
 */
export type InventorySettingsValues = Pick<InventorySettings, 'reserveOnSalesOrder' | 'expiryAlertDays'>;

export interface InventorySettingsRepository<Tx> {
  /** A linha da empresa (`lock`: FOR UPDATE, a trava T1 desta configuração), ou null sem linha. */
  find(tx: Tx, scope: InventorySettingsScope, options?: { lock?: boolean }): Promise<InventorySettings | null>;
  /** Cria a linha da empresa; null se outra gravação criou antes (a unicidade decide). */
  insert(tx: Tx, scope: InventorySettingsScope, values: InventorySettingsValues, actorId: string): Promise<InventorySettings | null>;
  update(tx: Tx, scope: InventorySettingsScope, values: InventorySettingsValues, actorId: string): Promise<InventorySettings>;
}

type Row = { reserve_on_sales_order: boolean; expiry_alert_days: number | string; version: string | number };

const COLUMNS = sql`s.reserve_on_sales_order, s.expiry_alert_days,
  (EXTRACT(EPOCH FROM s.updated_at) * 1000000)::bigint::text AS version`;

function fromRow(row: Row): InventorySettings {
  const version = Number(row.version);
  const days = Number(row.expiry_alert_days);
  if (!Number.isSafeInteger(version) || version <= 0 || !Number.isSafeInteger(days)) throw new RangeError('INVENTORY_SETTINGS_ROW_INVALID');
  return { reserveOnSalesOrder: row.reserve_on_sales_order === true, expiryAlertDays: days, version };
}

async function rows(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)).rows as Row[];
}

export class PostgresInventorySettingsRepository implements InventorySettingsRepository<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: InventorySettingsScope, options: { lock?: boolean } = {}): Promise<InventorySettings | null> {
    const [row] = await rows(tx, sql`SELECT ${COLUMNS} FROM public.inventory_settings AS s
      WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}${options.lock ? sql` FOR UPDATE` : sql``}`);
    return row ? fromRow(row) : null;
  }

  async insert(tx: DatabaseTransaction, scope: InventorySettingsScope, values: InventorySettingsValues, actorId: string): Promise<InventorySettings | null> {
    const [row] = await rows(tx, sql`INSERT INTO public.inventory_settings AS s (tenant_id, company_id, reserve_on_sales_order, expiry_alert_days, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${values.reserveOnSalesOrder}, ${values.expiryAlertDays}, ${actorId}, ${actorId})
      ON CONFLICT (tenant_id, company_id) DO NOTHING
      RETURNING ${COLUMNS}`);
    return row ? fromRow(row) : null;
  }

  async update(tx: DatabaseTransaction, scope: InventorySettingsScope, values: InventorySettingsValues, actorId: string): Promise<InventorySettings> {
    // O gatilho `inventory_settings_guard` grava `updated_at = now()` (a versão nova) e recusa trocar a empresa.
    const [row] = await rows(tx, sql`UPDATE public.inventory_settings AS s
      SET reserve_on_sales_order = ${values.reserveOnSalesOrder}, expiry_alert_days = ${values.expiryAlertDays}, updated_by = ${actorId}
      WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}
      RETURNING ${COLUMNS}`);
    if (!row) throw new RangeError('INVENTORY_SETTINGS_ROW_MISSING');
    return fromRow(row);
  }
}

/** Memória (testes sem banco): uma linha por empresa; cada gravação ganha uma versão nova, sempre crescente. */
export class InMemoryInventorySettingsRepository implements InventorySettingsRepository<unknown> {
  readonly rows = new Map<string, InventorySettings & { updatedBy: string }>();
  private clock = 1_000_000;

  private key(scope: InventorySettingsScope): string {
    return `${scope.tenantId}\u0000${scope.companyId}`;
  }

  private nextVersion(): number {
    this.clock += 1;
    return this.clock;
  }

  async find(_tx: unknown, scope: InventorySettingsScope): Promise<InventorySettings | null> {
    const row = this.rows.get(this.key(scope));
    return row ? { reserveOnSalesOrder: row.reserveOnSalesOrder, expiryAlertDays: row.expiryAlertDays, version: row.version } : null;
  }

  async insert(_tx: unknown, scope: InventorySettingsScope, values: InventorySettingsValues, actorId: string): Promise<InventorySettings | null> {
    if (this.rows.has(this.key(scope))) return null;
    const row = { ...values, version: this.nextVersion(), updatedBy: actorId };
    this.rows.set(this.key(scope), row);
    return { reserveOnSalesOrder: row.reserveOnSalesOrder, expiryAlertDays: row.expiryAlertDays, version: row.version };
  }

  async update(_tx: unknown, scope: InventorySettingsScope, values: InventorySettingsValues, actorId: string): Promise<InventorySettings> {
    if (!this.rows.has(this.key(scope))) throw new RangeError('INVENTORY_SETTINGS_ROW_MISSING');
    const row = { ...values, version: this.nextVersion(), updatedBy: actorId };
    this.rows.set(this.key(scope), row);
    return { reserveOnSalesOrder: row.reserveOnSalesOrder, expiryAlertDays: row.expiryAlertDays, version: row.version };
  }
}
