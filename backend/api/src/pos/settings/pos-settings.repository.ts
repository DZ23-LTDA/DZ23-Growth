import { sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PosSettingsRow, PosSettingsScope, PosSettingsValues } from './pos-settings.types.js';

/**
 * Correção O8 (P-D7-c): leitura e gravação de `public.pos_settings` (F5-D1) na transação de quem chama, já no escopo da empresa
 * (`withTenantScope`: dz23_app com a RLS da empresa). O `GRANT UPDATE` do banco cobre só as colunas que a aplicação muda
 * (`offline_sales_enabled`, `blind_closing`, `scale_label_format`, `card_fee_ppm`, `updated_by`); `updated_at` é do gatilho.
 * Trava: a linha da empresa é o documento desta operação (T1, `FOR UPDATE`); nenhuma outra trava.
 */
export interface PosSettingsRepository<Tx> {
  /** Linha da empresa com `FOR UPDATE` (ou `null` se ainda não existe). */
  lock(tx: Tx, scope: PosSettingsScope): Promise<PosSettingsRow | null>;
  read(tx: Tx, scope: PosSettingsScope): Promise<PosSettingsRow | null>;
  /** `INSERT … ON CONFLICT (tenant_id, company_id) DO NOTHING`: `null` = outra transação criou a linha antes. */
  insert(tx: Tx, scope: PosSettingsScope, values: PosSettingsValues, actorId: string): Promise<PosSettingsRow | null>;
  /** Só se `updated_at` ainda é o esperado; `null` = mudou (409 para quem chama). */
  update(tx: Tx, scope: PosSettingsScope, values: PosSettingsValues, expectedUpdatedAt: string, actorId: string): Promise<PosSettingsRow | null>;
}

/** `updated_at` com os microssegundos do banco (a versão comparada por igualdade exata). */
const COLUMNS = sql`offline_sales_enabled, blind_closing, scale_label_format,
  pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_exact`;

function toRow(row: Record<string, unknown> | undefined): PosSettingsRow | null {
  if (!row) return null;
  return {
    offlineSalesEnabled: row.offline_sales_enabled === true,
    blindClosing: row.blind_closing === true,
    scaleLabelFormat: typeof row.scale_label_format === 'string' ? row.scale_label_format : null,
    updatedAt: String(row.updated_at_exact),
  };
}

export class PostgresPosSettingsRepository implements PosSettingsRepository<DatabaseTransaction> {
  async lock(tx: DatabaseTransaction, scope: PosSettingsScope): Promise<PosSettingsRow | null> {
    const result = await tx.execute(sql`SELECT ${COLUMNS} FROM public.pos_settings
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} FOR UPDATE`);
    return toRow(result.rows[0] as Record<string, unknown> | undefined);
  }

  async read(tx: DatabaseTransaction, scope: PosSettingsScope): Promise<PosSettingsRow | null> {
    const result = await tx.execute(sql`SELECT ${COLUMNS} FROM public.pos_settings
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`);
    return toRow(result.rows[0] as Record<string, unknown> | undefined);
  }

  async insert(tx: DatabaseTransaction, scope: PosSettingsScope, values: PosSettingsValues, actorId: string): Promise<PosSettingsRow | null> {
    const result = await tx.execute(sql`
      INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, blind_closing, scale_label_format, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${values.offlineSalesEnabled}, ${values.blindClosing}, ${values.scaleLabelFormat}, ${actorId}, ${actorId})
      ON CONFLICT (tenant_id, company_id) DO NOTHING
      RETURNING ${COLUMNS}`);
    return toRow(result.rows[0] as Record<string, unknown> | undefined);
  }

  async update(tx: DatabaseTransaction, scope: PosSettingsScope, values: PosSettingsValues, expectedUpdatedAt: string, actorId: string): Promise<PosSettingsRow | null> {
    const result = await tx.execute(sql`
      UPDATE public.pos_settings
         SET offline_sales_enabled = ${values.offlineSalesEnabled}, blind_closing = ${values.blindClosing},
             scale_label_format = ${values.scaleLabelFormat}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND updated_at = ${expectedUpdatedAt}::timestamptz
      RETURNING ${COLUMNS}`);
    return toRow(result.rows[0] as Record<string, unknown> | undefined);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste): mesma regra da versão por `updated_at` e uma linha por empresa.
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryPosSettingsOptions = { now?: () => Date };

const companyKey = (scope: PosSettingsScope) => `${scope.tenantId}\u0000${scope.companyId}`;

export class InMemoryPosSettingsRepository implements PosSettingsRepository<unknown> {
  private readonly rows = new Map<string, PosSettingsRow & { createdBy: string; updatedBy: string }>();
  private readonly now: () => Date;
  private last = 0;

  constructor(options: InMemoryPosSettingsOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Instante estritamente crescente, com microssegundos como o banco. */
  private stamp(): string {
    this.last = Math.max(this.last + 1, this.now().getTime());
    return new Date(this.last).toISOString().replace('Z', '000Z');
  }

  async lock(tx: unknown, scope: PosSettingsScope): Promise<PosSettingsRow | null> {
    return this.read(tx, scope);
  }

  async read(_tx: unknown, scope: PosSettingsScope): Promise<PosSettingsRow | null> {
    const row = this.rows.get(companyKey(scope));
    return row ? { offlineSalesEnabled: row.offlineSalesEnabled, blindClosing: row.blindClosing, scaleLabelFormat: row.scaleLabelFormat, updatedAt: row.updatedAt } : null;
  }

  async insert(tx: unknown, scope: PosSettingsScope, values: PosSettingsValues, actorId: string): Promise<PosSettingsRow | null> {
    if (this.rows.has(companyKey(scope))) return null;
    this.rows.set(companyKey(scope), { ...values, updatedAt: this.stamp(), createdBy: actorId, updatedBy: actorId });
    return this.read(tx, scope);
  }

  async update(tx: unknown, scope: PosSettingsScope, values: PosSettingsValues, expectedUpdatedAt: string, actorId: string): Promise<PosSettingsRow | null> {
    const row = this.rows.get(companyKey(scope));
    if (!row || row.updatedAt !== expectedUpdatedAt) return null;
    this.rows.set(companyKey(scope), { ...row, ...values, updatedAt: this.stamp(), updatedBy: actorId });
    return this.read(tx, scope);
  }
}
