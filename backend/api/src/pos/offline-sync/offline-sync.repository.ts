import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { readPosSaleDay } from '../pos-sale-day.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { KitComposition } from '../sales-v2/sale-v2.repository.js';
import type { SaleV2Scope } from '../sales-v2/sale-v2.types.js';
import type { PendingPosSale, PosSaleDay } from '../pos-sale-day.js';
import type { OfflineSaleHabits } from './offline-sale-unusual.js';
import type {
  NewOfflineSale,
  OfflineApprovalState,
  OfflineConflict,
  OfflineResolution,
  OfflineSaleListQuery,
  OfflineSaleRow,
  OfflineSaleState,
  OfflineSyncRepository,
  PosDeviceRow,
} from './offline-sync.types.js';

/**
 * F5-D6: o que a sincronização offline lê e grava no Postgres (tabelas da migração 20261213001000: `pos_devices`,
 * `pos_offline_sales`, `pos_sales.sold_at`; e `pos_settings`, `pos_cash_registers`, `pos_shift_events`, `pos_shift_closing_lines`,
 * `pos_sale_items`). TUDO roda na transação de quem chama (já no escopo da empresa e das unidades da sessão: `withTenantScope`,
 * dz23_app com RLS forçado); nenhum método abre conexão própria (`f5-sem-segunda-conexao`).
 *
 * Travas: a linha da venda offline é documento de origem (T1, `FOR UPDATE` só no "resolver pendência"); o aparelho é travado
 * (`FOR UPDATE`) só no registro, no sinal de vida e na desativação, sem nenhuma outra trava junto. O resto é leitura ou inserção (T7).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const uuidArray = (ids: readonly string[]) => sql`ARRAY[${sql.join(ids.map((id) => sql`${id.toLowerCase()}`), sql`, `)}]::uuid[]`;

/** Unidades visíveis (mesma regra do RLS, explícita): sem unidade sempre; com unidade só as da sessão (lista vazia = nenhuma). */
function unitFilter(column: ReturnType<typeof sql.raw>, scope: SaleV2Scope) {
  const units = [...new Set(scope.businessUnitIds ?? [])].filter(isUuid).map((id) => id.toLowerCase());
  return units.length > 0 ? sql`(${column} IS NULL OR ${column} = ANY (${uuidArray(units)}))` : sql`${column} IS NULL`;
}

/** integer/bigint do Postgres → inteiro seguro (contadores e centavos); nunca `Number` de `numeric`. */
function safeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`POS_OFFLINE_INTEGER_OUT_OF_RANGE:${String(value)}`);
}

const DEVICE_SELECT = sql`SELECT d.id::text AS id, d.device_id::text AS device_id, d.terminal_id::text AS terminal_id, d.business_unit_id::text AS business_unit_id,
    d.active, d.last_heartbeat_at, d.pending_count, d.oldest_sold_at, d.created_at, d.created_by, d.deactivated_at, d.deactivated_by
  FROM public.pos_devices AS d`;

function toDevice(row: Record<string, unknown>): PosDeviceRow {
  return {
    id: String(row.id), deviceId: String(row.device_id), terminalId: String(row.terminal_id), businessUnitId: textOrNull(row.business_unit_id),
    active: row.active === true, lastHeartbeatAt: isoOrNull(row.last_heartbeat_at), pendingCount: safeInt(row.pending_count),
    oldestSoldAt: isoOrNull(row.oldest_sold_at), createdAt: iso(row.created_at), createdBy: String(row.created_by),
    deactivatedAt: isoOrNull(row.deactivated_at), deactivatedBy: textOrNull(row.deactivated_by),
  };
}

const OFFLINE_SELECT = sql`SELECT o.id::text AS id, o.device_id::text AS device_id, o.client_sale_id::text AS client_sale_id, o.terminal_id::text AS terminal_id,
    o.register_id::text AS register_id, o.sale_id::text AS sale_id, o.fingerprint, o.sold_at, o.received_at, o.state, o.reason_code, o.reason_message,
    o.conflicts, o.late_sync, o.payload, o.resolved_at, o.resolved_by, o.resolution, o.created_by, r.created_by AS shift_owner_id,
    r.operator AS operator_name, o.approval_state, o.approval_diff_cents::text AS approval_diff_cents, o.approval_decided_at, o.approval_decided_by, o.approval_note,
    pg_catalog.to_char(o.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_exact
  FROM public.pos_offline_sales AS o
  LEFT JOIN public.pos_cash_registers AS r ON r.id = o.register_id AND r.tenant_id = o.tenant_id AND r.company_id = o.company_id`;

function toOffline(row: Record<string, unknown>): OfflineSaleRow {
  return {
    id: String(row.id), deviceId: String(row.device_id), clientSaleId: String(row.client_sale_id), terminalId: textOrNull(row.terminal_id),
    shiftId: textOrNull(row.register_id), saleId: textOrNull(row.sale_id), fingerprint: String(row.fingerprint), soldAt: iso(row.sold_at),
    receivedAt: iso(row.received_at), state: row.state as OfflineSaleState, reasonCode: textOrNull(row.reason_code), reasonMessage: textOrNull(row.reason_message),
    conflicts: (Array.isArray(row.conflicts) ? row.conflicts : []) as OfflineConflict[], lateSync: row.late_sync === true,
    payload: (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>,
    resolvedAt: isoOrNull(row.resolved_at), resolvedBy: textOrNull(row.resolved_by), resolution: textOrNull(row.resolution) as OfflineResolution | null,
    approval: row.approval_state === null || row.approval_state === undefined ? null : {
      state: row.approval_state as OfflineApprovalState, diffCents: safeInt(row.approval_diff_cents), decidedAt: isoOrNull(row.approval_decided_at),
      decidedBy: textOrNull(row.approval_decided_by), reason: textOrNull(row.approval_note),
    },
    operatorName: textOrNull(row.operator_name), createdBy: String(row.created_by), shiftOwnerId: textOrNull(row.shift_owner_id),
  };
}

export class PostgresOfflineSyncRepository implements OfflineSyncRepository<DatabaseTransaction> {
  async settings(tx: DatabaseTransaction, scope: SaleV2Scope): Promise<{ offlineSalesEnabled: boolean }> {
    const result = await tx.execute(sql`SELECT offline_sales_enabled FROM public.pos_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`);
    return { offlineSalesEnabled: (result.rows[0] as { offline_sales_enabled?: boolean } | undefined)?.offline_sales_enabled === true };
  }

  async device(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string, lock: 'none' | 'update'): Promise<PosDeviceRow | null> {
    if (!isUuid(deviceId)) return null;
    const suffix = lock === 'update' ? sql` FOR UPDATE OF d` : sql``;
    const result = await tx.execute(sql`${DEVICE_SELECT}
      WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.device_id = ${deviceId.toLowerCase()}::uuid
        AND ${unitFilter(sql.raw('d.business_unit_id'), scope)}${suffix}`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toDevice(row) : null;
  }

  async insertDevice(tx: DatabaseTransaction, scope: SaleV2Scope, input: { deviceId: string; terminalId: string; actorId: string }): Promise<PosDeviceRow | null> {
    // A unidade vem do terminal (gatilho trg_pos_devices_scope); a corrida de dois registros do mesmo aparelho cai no índice único.
    const inserted = await tx.execute(sql`
      INSERT INTO public.pos_devices (tenant_id, company_id, device_id, terminal_id, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.deviceId.toLowerCase()}::uuid, ${input.terminalId.toLowerCase()}::uuid, ${input.actorId}, ${input.actorId})
      ON CONFLICT (tenant_id, company_id, device_id) DO NOTHING
      RETURNING id::text AS id`);
    if (inserted.rows.length === 0) return null;
    const row = await this.device(tx, scope, input.deviceId, 'none');
    if (!row) throw new Error('POS_DEVICE_WRITE_FAILED');
    return row;
  }

  async updateDevice(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string,
    patch: Partial<Pick<PosDeviceRow, 'terminalId' | 'active' | 'deactivatedAt' | 'deactivatedBy'>> & { actorId: string }): Promise<PosDeviceRow | null> {
    const sets = [sql`updated_by = ${patch.actorId}`, sql`updated_at = pg_catalog.now()`];
    if (patch.terminalId !== undefined) sets.push(sql`terminal_id = ${patch.terminalId.toLowerCase()}::uuid`);
    if (patch.active !== undefined) sets.push(sql`active = ${patch.active}`);
    if (patch.deactivatedAt !== undefined) sets.push(sql`deactivated_at = ${patch.deactivatedAt}::timestamptz`);
    if (patch.deactivatedBy !== undefined) sets.push(sql`deactivated_by = ${patch.deactivatedBy}`);
    await tx.execute(sql`UPDATE public.pos_devices SET ${sql.join(sets, sql`, `)}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND device_id = ${deviceId.toLowerCase()}::uuid`);
    return this.device(tx, scope, deviceId, 'none');
  }

  async heartbeat(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string, input: { at: string; pendingCount: number; oldestSoldAt: string | null; actorId: string }): Promise<PosDeviceRow | null> {
    if (!isUuid(deviceId)) return null;
    await tx.execute(sql`UPDATE public.pos_devices
        SET last_heartbeat_at = ${input.at}::timestamptz, pending_count = ${input.pendingCount}, oldest_sold_at = ${input.oldestSoldAt}::timestamptz,
            updated_at = pg_catalog.now(), updated_by = ${input.actorId}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND device_id = ${deviceId.toLowerCase()}::uuid AND active
        AND ${unitFilter(sql.raw('business_unit_id'), scope)}`);
    return this.device(tx, scope, deviceId, 'none');
  }

  async devicesOfTerminal(tx: DatabaseTransaction, scope: SaleV2Scope, terminalId: string): Promise<PosDeviceRow[]> {
    if (!isUuid(terminalId)) return [];
    // A guarda lê TODOS os aparelhos do terminal visíveis na sessão do fechamento (o terminal do turno é da mesma unidade).
    const result = await tx.execute(sql`${DEVICE_SELECT}
      WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.terminal_id = ${terminalId.toLowerCase()}::uuid
      ORDER BY d.device_id, d.id`);
    return (result.rows as Array<Record<string, unknown>>).map(toDevice);
  }

  async offlineSale(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string, clientSaleId: string): Promise<OfflineSaleRow | null> {
    if (!isUuid(deviceId) || !isUuid(clientSaleId)) return null;
    const result = await tx.execute(sql`${OFFLINE_SELECT}
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.device_id = ${deviceId.toLowerCase()}::uuid
        AND o.client_sale_id = ${clientSaleId.toLowerCase()}::uuid`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toOffline(row) : null;
  }

  async offlineSaleById(tx: DatabaseTransaction, scope: SaleV2Scope, id: string, lock: 'none' | 'update'): Promise<OfflineSaleRow | null> {
    if (!isUuid(id)) return null;
    const suffix = lock === 'update' ? sql` FOR UPDATE OF o` : sql``;
    const result = await tx.execute(sql`${OFFLINE_SELECT}
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${id.toLowerCase()}::uuid
        AND ${unitFilter(sql.raw('o.business_unit_id'), scope)}${suffix}`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toOffline(row) : null;
  }

  async insertOfflineSale(tx: DatabaseTransaction, scope: SaleV2Scope, input: NewOfflineSale): Promise<{ inserted: boolean; row: OfflineSaleRow }> {
    const inserted = await tx.execute(sql`
      INSERT INTO public.pos_offline_sales (tenant_id, company_id, business_unit_id, device_id, client_sale_id, terminal_id, register_id, sale_id, fingerprint,
        sold_at, state, reason_code, reason_message, conflicts, late_sync, payload, approval_state, approval_diff_cents, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.businessUnitId}::uuid, ${input.deviceId.toLowerCase()}::uuid, ${input.clientSaleId.toLowerCase()}::uuid,
        ${input.terminalId}::uuid, ${input.shiftId}::uuid, ${input.saleId}::uuid, ${input.fingerprint}, ${input.soldAt}::timestamptz, ${input.state},
        ${input.reasonCode}, ${input.reasonMessage}, ${JSON.stringify(input.conflicts)}::jsonb, ${input.lateSync}, ${JSON.stringify(input.payload)}::jsonb,
        ${input.approval?.state ?? null}, ${input.approval?.diffCents ?? null}::bigint, ${input.actorId}, ${input.actorId})
      ON CONFLICT (tenant_id, company_id, device_id, client_sale_id) DO NOTHING
      RETURNING id::text AS id`);
    const row = await this.offlineSale(tx, scope, input.deviceId, input.clientSaleId);
    if (!row) throw new Error('POS_OFFLINE_SALE_WRITE_FAILED');
    return { inserted: inserted.rows.length > 0, row };
  }

  async resolveOfflineSale(tx: DatabaseTransaction, scope: SaleV2Scope, id: string, input: { state: OfflineSaleState; resolution: OfflineResolution; actorId: string }): Promise<boolean> {
    const result = await tx.execute(sql`UPDATE public.pos_offline_sales
        SET state = ${input.state}, resolution = ${input.resolution}, resolved_at = pg_catalog.now(), resolved_by = ${input.actorId},
            updated_at = pg_catalog.now(), updated_by = ${input.actorId}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid AND resolved_at IS NULL
      RETURNING id`);
    return result.rows.length > 0;
  }

  async decideApproval(tx: DatabaseTransaction, scope: SaleV2Scope, id: string, input: { state: Exclude<OfflineApprovalState, 'pendente'>; reason: string | null; actorId: string }): Promise<boolean> {
    const result = await tx.execute(sql`UPDATE public.pos_offline_sales
        SET approval_state = ${input.state}, approval_decided_at = pg_catalog.now(), approval_decided_by = ${input.actorId}, approval_note = ${input.reason},
            updated_at = pg_catalog.now(), updated_by = ${input.actorId}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid AND approval_state = 'pendente'
      RETURNING id`);
    return result.rows.length > 0;
  }

  async holdUnusualDay(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string, since: string, actorId: string): Promise<string[]> {
    const day = (alias: string) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId} AND ${sql.raw(alias)}.device_id = ${deviceId.toLowerCase()}::uuid
      AND ${sql.raw(alias)}.received_at > ${since}::timestamptz`;
    const result = await tx.execute(sql`UPDATE public.pos_offline_sales AS o SET approval_state = 'pendente', updated_at = pg_catalog.now(), updated_by = ${actorId}
      WHERE ${day('o')} AND o.sale_id IS NOT NULL AND o.approval_state IS NULL AND NOT (o.payload @> '{"vendidaPeloDono":true}'::jsonb)
        AND EXISTS (SELECT 1 FROM public.pos_offline_sales AS w WHERE ${day('w')}
          AND (w.conflicts @> '[{"kind":"fora_do_normal","reasons":["soma_do_dia"]}]'::jsonb OR w.conflicts @> '[{"kind":"fora_do_normal","reasons":["muitas_vendas"]}]'::jsonb))
      RETURNING o.id::text AS id`);
    return (result.rows as Array<{ id: string }>).map((row) => row.id);
  }

  async listOfflineSales(tx: DatabaseTransaction, scope: SaleV2Scope, query: OfflineSaleListQuery): Promise<OfflineSaleRow[]> {
    const conditions = [sql`o.tenant_id = ${scope.tenantId}`, sql`o.company_id = ${scope.companyId}`, unitFilter(sql.raw('o.business_unit_id'), scope)];
    if (query.state) conditions.push(sql`o.state = ${query.state}`);
    if (query.approval) conditions.push(sql`o.approval_state = ${query.approval}`);
    if (query.unusualSince) {
      conditions.push(sql`o.conflicts @> '[{"kind":"fora_do_normal"}]'::jsonb`, sql`o.received_at >= ${query.unusualSince}::timestamptz`);
    }
    if (query.ownerId !== null) conditions.push(sql`r.created_by = ${query.ownerId}`);
    if (query.cursor) conditions.push(sql`(o.received_at, o.id) < (${query.cursor.receivedAt}::timestamptz, ${query.cursor.id}::uuid)`);
    const result = await tx.execute(sql`${OFFLINE_SELECT} WHERE ${sql.join(conditions, sql` AND `)}
      ORDER BY o.received_at DESC, o.id DESC LIMIT ${query.limit}`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({ ...toOffline(row), receivedAt: String(row.received_at_exact ?? iso(row.received_at)) }));
  }

  async shiftWindow(tx: DatabaseTransaction, scope: SaleV2Scope, shiftId: string): Promise<{ openedAt: string; closedAt: string | null } | null> {
    if (!isUuid(shiftId)) return null;
    const result = await tx.execute(sql`SELECT r.opened_at, r.closed_at FROM public.pos_cash_registers AS r
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${shiftId.toLowerCase()}::uuid AND r.deleted_at IS NULL
        AND ${unitFilter(sql.raw('r.business_unit_id'), scope)}`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? { openedAt: iso(row.opened_at), closedAt: isoOrNull(row.closed_at) } : null;
  }

  async countReceivedSince(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string, since: string): Promise<number> {
    const result = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS total FROM public.pos_offline_sales AS o
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.device_id = ${deviceId.toLowerCase()}::uuid
        AND o.received_at > ${since}::timestamptz`);
    return Number((result.rows[0] as { total: number | string }).total);
  }

  async habits(tx: DatabaseTransaction, scope: SaleV2Scope, deviceId: string, since: string): Promise<OfflineSaleHabits> {
    const device = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS received,
        COALESCE(pg_catalog.sum((SELECT pg_catalog.sum((payment.value ->> 'amountCents')::numeric) FROM pg_catalog.jsonb_array_elements(o.payload -> 'payments') AS payment(value)) - (o.payload ->> 'changeCents')::numeric), 0)::bigint::text AS cents,
        COALESCE(pg_catalog.bool_or(o.conflicts @> '[{"kind":"fora_do_normal","reasons":["soma_do_dia"]}]'::jsonb), false) AS warned_total,
        COALESCE(pg_catalog.bool_or(o.conflicts @> '[{"kind":"fora_do_normal","reasons":["muitas_vendas"]}]'::jsonb), false) AS warned
      FROM public.pos_offline_sales AS o
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.device_id = ${deviceId.toLowerCase()}::uuid
        AND o.received_at > ${since}::timestamptz`);
    const recent = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS total, COALESCE(pg_catalog.trunc(pg_catalog.avg(s.total_cents)), 0)::bigint::text AS average
      FROM (SELECT p.total_cents FROM public.pos_sales AS p
             WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.status = 'concluida' AND p.created_at <= ${since}::timestamptz
             ORDER BY p.created_at DESC, p.id LIMIT 200) AS s`);
    const own = device.rows[0] as { received: number | string; warned: boolean; cents: string; warned_total: boolean };
    const company = recent.rows[0] as { total: number | string; average: string };
    return { receivedToday: Number(own.received), warnedToday: own.warned === true, receivedTodayCents: safeInt(own.cents), warnedTotalToday: own.warned_total === true,
      recentSales: Number(company.total), averageCents: safeInt(company.average) };
  }

  async saleDay(tx: DatabaseTransaction, scope: SaleV2Scope, sale: PendingPosSale): Promise<PosSaleDay> {
    return (await readPosSaleDay(tx, scope, randomUUID(), sale))!;
  }

  async setSoldAt(tx: DatabaseTransaction, scope: SaleV2Scope, saleId: string, soldAt: string): Promise<void> {
    await tx.execute(sql`UPDATE public.pos_sales SET sold_at = ${soldAt}::timestamptz
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid AND sold_at IS NULL`);
  }

  async insertLateSyncEvent(tx: DatabaseTransaction, scope: SaleV2Scope, input: { registerId: string; saleId: string; payload: Record<string, unknown>; actorId: string }): Promise<void> {
    // "Esperado recalculado por forma" = o esperado do fechamento vigente + o que a venda atrasada trouxe (o fechamento gravado não muda).
    const closing = await tx.execute(sql`
      SELECT l.method, l.expected_cents::text AS expected_cents FROM public.pos_shift_closing_lines AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.register_id = ${input.registerId}::uuid
         AND l.closing_seq = (SELECT pg_catalog.max(m.closing_seq) FROM public.pos_shift_closing_lines AS m
                               WHERE m.tenant_id = l.tenant_id AND m.company_id = l.company_id AND m.register_id = l.register_id)
       ORDER BY l.method`);
    const expected = new Map<string, number>((closing.rows as Array<{ method: string; expected_cents: string }>).map((row) => [row.method, safeInt(row.expected_cents)]));
    const forms = Array.isArray(input.payload.formas) ? (input.payload.formas as Array<{ forma: string; valorCents: number }>) : [];
    for (const form of forms) expected.set(form.forma, (expected.get(form.forma) ?? 0) + form.valorCents);
    const recalculated = [...expected.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([forma, esperadoCents]) => ({ forma, esperadoCents }));
    await tx.execute(sql`
      INSERT INTO public.pos_shift_events (tenant_id, company_id, register_id, event_type, payload, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.registerId}::uuid, 'venda_apos_fechamento',
        ${JSON.stringify({ ...input.payload, vendaId: input.saleId, esperadoRecalculado: recalculated })}::jsonb, ${input.actorId})`);
  }

  async markItemsStocked(tx: DatabaseTransaction, scope: SaleV2Scope, saleId: string, components: ReadonlyMap<string, NonNullable<KitComposition>>): Promise<void> {
    await tx.execute(sql`UPDATE public.pos_sale_items SET stock_pending = false, kit_components = COALESCE(${JSON.stringify(Object.fromEntries(components))}::jsonb -> pg_catalog.lower(product_id), kit_components)
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND sale_id = ${saleId}::uuid AND stock_pending`);
  }
}
