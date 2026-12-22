import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { ShiftError } from './shift.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type {
  CashMovement,
  ClosingFacts,
  ClosingLine,
  ClosingLineRow,
  NewShiftEvent,
  ShiftCashMovementType,
  ShiftClosingMethod,
  ShiftEventRow,
  ShiftRow,
  ShiftScope,
  ShiftStatus,
  ShiftTerminalRow,
} from './shift.types.js';

/**
 * F5-D2: gravação do turno do PDV (tabelas da F5-D1: `pos_cash_registers` = turno, `pos_shift_events`,
 * `pos_shift_closing_lines`, `pos_cash_movements`, `pos_settings`). Tudo roda na transação de quem chama, já no escopo da
 * empresa (`withTenantScope`: dz23_app com RLS da empresa e das unidades da sessão). Nenhum método abre conexão própria.
 *
 * Travas (ADR-0007 §2.9 / ADR-0008 §2.3): o turno é T6 e o ÚNICO registro travado pelas operações de turno
 * (`findShift(..., 'update')` = `SELECT … FOR UPDATE`); o resto é leitura e inserção (T7). Nada de estoque.
 */
export interface ShiftRepository<Tx> {
  findShift(tx: Tx, scope: ShiftScope, id: string, lock: 'none' | 'update'): Promise<ShiftRow | null>;
  findTerminal(tx: Tx, scope: ShiftScope, terminalId: string): Promise<ShiftTerminalRow | null>;
  /** "Caixa 1" do caminho antigo da unidade (ou sem unidade). */
  legacyTerminal(tx: Tx, scope: ShiftScope, businessUnitId: string | null): Promise<ShiftTerminalRow | null>;
  /** Turno aberto ou em fechamento do terminal. */
  openShiftOfTerminal(tx: Tx, scope: ShiftScope, terminalId: string): Promise<ShiftRow | null>;
  /** Último turno do terminal (ordem `opened_at DESC, id DESC`). */
  latestShiftIdOfTerminal(tx: Tx, scope: ShiftScope, terminalId: string): Promise<string | null>;
  /** `terminalId` nulo = caminho antigo: o gatilho da D1 preenche com o "Caixa 1" da unidade. */
  insertShift(tx: Tx, scope: ShiftScope, values: NewShiftRow): Promise<ShiftRow>;
  /** Grava o estado e sobe a versão; `expectedVersion` diferente do gravado → 409 POS_SHIFT_CONCURRENT_UPDATE. */
  updateShift(tx: Tx, scope: ShiftScope, id: string, expectedVersion: number, patch: ShiftPatch): Promise<ShiftRow>;
  /** Agregados do turno (centavos) para o esperado por forma e o `previewHash`. Sem o inicial (vem do turno). */
  closingFacts(tx: Tx, scope: ShiftScope, shiftId: string): Promise<Omit<ClosingFacts, 'initialCents'>>;
  /** Correção O8 (P-D7-a): contagem e total (centavos) das vendas do turno, agregados no banco; o ticket médio é do serviço. */
  salesTotals(tx: Tx, scope: ShiftScope, shiftId: string): Promise<{ salesCount: number; canceledCount: number; totalSoldCents: number }>;
  insertCashMovement(tx: Tx, scope: ShiftScope, values: NewCashMovement): Promise<CashMovement>;
  findCashMovement(tx: Tx, scope: ShiftScope, id: string): Promise<CashMovement | null>;
  insertEvent(tx: Tx, scope: ShiftScope, event: NewShiftEvent): Promise<ShiftEventRow>;
  findEventByKey(tx: Tx, scope: ShiftScope, idempotencyKey: string): Promise<ShiftEventRow | null>;
  /** Ordem total: `created_at, id`. */
  events(tx: Tx, scope: ShiftScope, shiftId: string): Promise<ShiftEventRow[]>;
  /** Maior `closing_seq` gravado (0 = nunca fechado). */
  closingSeq(tx: Tx, scope: ShiftScope, shiftId: string): Promise<number>;
  insertClosingLines(tx: Tx, scope: ShiftScope, shiftId: string, closingSeq: number, lines: readonly ClosingLine[], actorId: string): Promise<void>;
  /** Ordem total: `closing_seq, method, id`. */
  closingLines(tx: Tx, scope: ShiftScope, shiftId: string): Promise<ClosingLineRow[]>;
  divergenceAccepted(tx: Tx, scope: ShiftScope, shiftId: string, closingSeq: number): Promise<boolean>;
  settings(tx: Tx, scope: ShiftScope): Promise<{ blindClosing: boolean }>;
}

export interface NewShiftRow {
  terminalId: string | null;
  businessUnitId: string | null;
  operator: string;
  initialAmountCents: number;
  actorId: string;
}

export interface ShiftPatch {
  status: ShiftStatus;
  expectedAmountCents?: number | null;
  informedAmountCents?: number | null;
  differenceCents?: number | null;
  closedAt?: string | null;
  notes?: string | null;
  actorId: string;
}

export interface NewCashMovement {
  shiftId: string;
  businessUnitId: string | null;
  /** `cancelamento` = dinheiro devolvido ao cancelar venda (no turno ATUAL do terminal, ADR-0008 §2.2/§2.3). */
  type: ShiftCashMovementType | 'cancelamento';
  saleId?: string | null;
  amountCents: number;
  reason: string;
  operator: string;
  actorId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isShiftId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** bigint do Postgres (texto) → centavos inteiros seguros; nunca `Number` de `numeric`. */
export function centsFromDb(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint') {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`POS_SHIFT_CENTS_OUT_OF_RANGE:${String(value)}`);
}

const nullableCents = (value: unknown): number | null => (value === null || value === undefined ? null : centsFromDb(value));
const iso = (value: unknown): string => (value instanceof Date ? value : new Date(String(value))).toISOString();
const isoOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : iso(value));

const SHIFT_SELECT = sql`SELECT r.id::text AS id, r.tenant_id, r.company_id, r.business_unit_id::text AS business_unit_id, r.terminal_id::text AS terminal_id,
  r.operator, r.status, r.initial_amount_cents::text AS initial_amount_cents, r.expected_amount_cents::text AS expected_amount_cents,
  r.informed_amount_cents::text AS informed_amount_cents, r.difference_cents::text AS difference_cents, r.version, r.notes, r.opened_at, r.closed_at,
  r.created_by FROM public.pos_cash_registers AS r`;

type ShiftDbRow = Record<string, unknown> & { id: string };

function toShiftRow(row: ShiftDbRow): ShiftRow {
  return {
    id: row.id,
    tenantId: String(row.tenant_id),
    companyId: String(row.company_id),
    businessUnitId: (row.business_unit_id as string | null) ?? null,
    terminalId: (row.terminal_id as string | null) ?? null,
    operator: String(row.operator),
    status: row.status as ShiftStatus,
    initialAmountCents: centsFromDb(row.initial_amount_cents),
    expectedAmountCents: nullableCents(row.expected_amount_cents),
    informedAmountCents: nullableCents(row.informed_amount_cents),
    differenceCents: nullableCents(row.difference_cents),
    version: Number(row.version),
    notes: (row.notes as string | null) ?? null,
    openedAt: iso(row.opened_at),
    closedAt: isoOrNull(row.closed_at),
    createdBy: (row.created_by as string | null) ?? null,
  };
}

const TERMINAL_SELECT = sql`SELECT id::text AS id, business_unit_id::text AS business_unit_id, active, is_legacy_default FROM public.pos_terminals`;

function toTerminal(row: Record<string, unknown>): ShiftTerminalRow {
  return { id: String(row.id), businessUnitId: (row.business_unit_id as string | null) ?? null, active: row.active === true, isLegacyDefault: row.is_legacy_default === true };
}

const EVENT_SELECT = sql`SELECT id::text AS id, register_id::text AS register_id, event_type, closing_seq, amount_cents::text AS amount_cents,
  cash_movement_id::text AS cash_movement_id, reason, approved_by, payload, idempotency_key, request_fingerprint, created_at, created_by
  FROM public.pos_shift_events`;

function toEvent(row: Record<string, unknown>): ShiftEventRow {
  return {
    id: String(row.id),
    registerId: String(row.register_id),
    eventType: row.event_type as ShiftEventRow['eventType'],
    closingSeq: row.closing_seq === null || row.closing_seq === undefined ? null : Number(row.closing_seq),
    amountCents: nullableCents(row.amount_cents),
    cashMovementId: (row.cash_movement_id as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    approvedBy: (row.approved_by as string | null) ?? null,
    payload: (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>,
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
    requestFingerprint: (row.request_fingerprint as string | null) ?? null,
    createdAt: iso(row.created_at),
    createdBy: String(row.created_by),
  };
}

const MOVEMENT_SELECT = sql`SELECT id::text AS id, register_id::text AS register_id, type, amount_cents::text AS amount_cents, reason, created_at FROM public.pos_cash_movements`;

function toMovement(row: Record<string, unknown>): CashMovement {
  return {
    id: String(row.id),
    shiftId: String(row.register_id),
    type: row.type as ShiftCashMovementType,
    amountCents: centsFromDb(row.amount_cents),
    reason: (row.reason as string | null) ?? '',
    createdAt: iso(row.created_at),
  };
}

type PgErrorLike = { code?: string; constraint?: string; hint?: string; message?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

/** Recusa do banco → erro do domínio (código estável); impasse e falha de serialização → 409, nunca 500. */
export function translateShiftError(error: unknown): unknown {
  if (error instanceof ShiftError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint === 'uq_pos_cash_registers_one_open_per_terminal') return new ShiftError('POS_SHIFT_ALREADY_OPEN');
  // Junção F5 onda 2 (FIX-F5-O1 × D2): o gatilho da 000300 recusa turno em terminal desativado (inclusive o "Caixa 1" do
  // caminho antigo, e o terminal desativado entre a conferência do serviço e a gravação) → 409 do domínio, em português.
  if (failure.code === '23514' && (failure.hint === 'DZ23_POS_TERMINAL_INACTIVE' || failure.message === 'POS_TERMINAL_INACTIVE')) {
    return new ShiftError('POS_TERMINAL_INACTIVE');
  }
  if (failure.code === '40P01' || failure.code === '40001' || failure.code === '55P03') return new ShiftError('POS_SHIFT_CONCURRENT_UPDATE');
  return error;
}

/** O índice único da chave de idempotência do evento (corrida de duas requisições com a mesma chave). */
export function isEventKeyConflict(error: unknown): boolean {
  const failure = pgError(error);
  return failure?.code === '23505' && failure.constraint === 'pos_shift_events_idempotency_key';
}

export class PostgresShiftRepository implements ShiftRepository<DatabaseTransaction> {
  async findShift(tx: DatabaseTransaction, scope: ShiftScope, id: string, lock: 'none' | 'update'): Promise<ShiftRow | null> {
    if (!isShiftId(id)) return null;
    const suffix = lock === 'update' ? sql` FOR UPDATE OF r` : sql``;
    const result = await tx.execute(sql`${SHIFT_SELECT}
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id.toLowerCase()}::uuid AND r.deleted_at IS NULL${suffix}`);
    const row = result.rows[0] as ShiftDbRow | undefined;
    return row ? toShiftRow(row) : null;
  }

  async findTerminal(tx: DatabaseTransaction, scope: ShiftScope, terminalId: string): Promise<ShiftTerminalRow | null> {
    if (!isShiftId(terminalId)) return null;
    const result = await tx.execute(sql`${TERMINAL_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${terminalId.toLowerCase()}::uuid`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toTerminal(row) : null;
  }

  async legacyTerminal(tx: DatabaseTransaction, scope: ShiftScope, businessUnitId: string | null): Promise<ShiftTerminalRow | null> {
    const select = async () => {
      const result = await tx.execute(sql`${TERMINAL_SELECT}
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND is_legacy_default
          AND business_unit_id IS NOT DISTINCT FROM ${businessUnitId}::uuid`);
      const row = result.rows[0] as Record<string, unknown> | undefined;
      return row ? toTerminal(row) : null;
    };
    const found = await select();
    if (found) return found;
    // F5-L1: o banco não cria mais o "Caixa 1" sozinho (o gatilho de preenchimento saiu e terminal_id é NOT NULL). O serviço do
    // caminho antigo (sem rota desde a L1; usado pelo PosRepository e por testes) cria o MESMO "Caixa 1" que o gatilho criava —
    // id determinístico, código CAIXA-1[-<unidade>], estabelecimento matriz — e a corrida cai no ON CONFLICT do id.
    await tx.execute(sql`
      INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, establishment_id, name, code, is_legacy_default, created_by, updated_by)
      SELECT pg_catalog.md5('dz23:f5:pos-terminal-caixa-1:v1|' || ${scope.tenantId} || '|' || ${scope.companyId} || '|' || COALESCE(${businessUnitId}::text, ''))::uuid,
             ${scope.tenantId}, ${scope.companyId}, ${businessUnitId}::uuid,
             (SELECT e.id FROM public.company_establishments AS e WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.is_head_office LIMIT 1),
             'Caixa 1', CASE WHEN ${businessUnitId}::uuid IS NULL THEN 'CAIXA-1' ELSE 'CAIXA-1-' || unit.code END, true, 'system:pdv-caixa-1', 'system:pdv-caixa-1'
        FROM (SELECT 1) AS one
        LEFT JOIN public.business_units AS unit ON unit.tenant_id = ${scope.tenantId} AND unit.company_id = ${scope.companyId} AND unit.id = ${businessUnitId}::uuid
       WHERE ${businessUnitId}::uuid IS NULL OR unit.id IS NOT NULL
      ON CONFLICT (id) DO NOTHING`);
    return select();
  }

  async openShiftOfTerminal(tx: DatabaseTransaction, scope: ShiftScope, terminalId: string): Promise<ShiftRow | null> {
    const result = await tx.execute(sql`${SHIFT_SELECT}
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.terminal_id = ${terminalId}::uuid
        AND r.status IN ('aberto', 'fechando') AND r.deleted_at IS NULL
      ORDER BY r.opened_at DESC, r.id DESC LIMIT 1`);
    const row = result.rows[0] as ShiftDbRow | undefined;
    return row ? toShiftRow(row) : null;
  }

  async latestShiftIdOfTerminal(tx: DatabaseTransaction, scope: ShiftScope, terminalId: string): Promise<string | null> {
    const result = await tx.execute(sql`SELECT id::text AS id FROM public.pos_cash_registers
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND terminal_id = ${terminalId}::uuid AND deleted_at IS NULL
      ORDER BY opened_at DESC, id DESC LIMIT 1`);
    return (result.rows[0] as { id?: string } | undefined)?.id ?? null;
  }

  async insertShift(tx: DatabaseTransaction, scope: ShiftScope, values: NewShiftRow): Promise<ShiftRow> {
    const id = randomUUID();
    await tx.execute(sql`
      INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount_cents,
        opened_at, created_by, updated_by, created_at, updated_at)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.businessUnitId}::uuid, ${values.terminalId}::uuid, ${values.operator}, 'aberto',
        ${values.initialAmountCents}, now(), ${values.actorId}, ${values.actorId}, now(), now())`);
    const row = await this.findShift(tx, scope, id, 'none');
    if (!row) throw new ShiftError('POS_SHIFT_WRITE_FAILED', undefined, { step: 'turno' });
    return row;
  }

  async updateShift(tx: DatabaseTransaction, scope: ShiftScope, id: string, expectedVersion: number, patch: ShiftPatch): Promise<ShiftRow> {
    const assignments: SQL[] = [sql`status = ${patch.status}`, sql`version = version + 1`, sql`updated_at = now()`, sql`updated_by = ${patch.actorId}`];
    if (patch.expectedAmountCents !== undefined) assignments.push(sql`expected_amount_cents = ${patch.expectedAmountCents}`);
    if (patch.informedAmountCents !== undefined) assignments.push(sql`informed_amount_cents = ${patch.informedAmountCents}`);
    if (patch.differenceCents !== undefined) assignments.push(sql`difference_cents = ${patch.differenceCents}`);
    if (patch.closedAt !== undefined) assignments.push(patch.closedAt === null ? sql`closed_at = NULL` : sql`closed_at = ${patch.closedAt}::timestamptz`);
    if (patch.notes !== undefined) assignments.push(sql`notes = ${patch.notes}`);
    const result = await tx.execute(sql`
      UPDATE public.pos_cash_registers SET ${sql.join(assignments, sql`, `)}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND version = ${expectedVersion} AND deleted_at IS NULL
      RETURNING id::text AS id`);
    if (result.rows.length === 0) throw new ShiftError('POS_SHIFT_CONCURRENT_UPDATE');
    const row = await this.findShift(tx, scope, id, 'none');
    if (!row) throw new ShiftError('POS_SHIFT_NOT_FOUND');
    return row;
  }

  async closingFacts(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string): Promise<Omit<ClosingFacts, 'initialCents'>> {
    const payments = await tx.execute(sql`
      SELECT p.method, pg_catalog.sum(p.amount_cents)::text AS cents,
             pg_catalog.sum(CASE WHEN s.status = 'cancelada' THEN p.amount_cents ELSE 0 END)::text AS canceled_cents
        FROM public.pos_sale_payments AS p
        JOIN public.pos_sales AS s ON s.id = p.sale_id AND s.tenant_id = p.tenant_id AND s.company_id = p.company_id
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.register_id = ${shiftId}::uuid AND s.deleted_at IS NULL
       GROUP BY p.method ORDER BY p.method`);
    const sales = await tx.execute(sql`
      SELECT pg_catalog.count(*)::int AS sales, COALESCE(pg_catalog.sum(change_cents), 0)::text AS change_cents
        FROM public.pos_sales
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid AND deleted_at IS NULL`);
    const last = await tx.execute(sql`
      SELECT id::text AS id, created_at FROM public.pos_sales
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid AND deleted_at IS NULL
       ORDER BY created_at DESC, id DESC LIMIT 1`);
    const movements = await tx.execute(sql`
      SELECT type, COALESCE(pg_catalog.sum(amount_cents), 0)::text AS cents, pg_catalog.count(*)::int AS quantity
        FROM public.pos_cash_movements
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid AND deleted_at IS NULL
       GROUP BY type ORDER BY type`);

    const paymentsByMethod: Partial<Record<ShiftClosingMethod, number>> = {};
    const refundsByMethod: Partial<Record<ShiftClosingMethod, number>> = {};
    for (const row of payments.rows as Array<{ method: ShiftClosingMethod; cents: string; canceled_cents: string }>) {
      paymentsByMethod[row.method] = centsFromDb(row.cents);
      // Estornos por forma, EXCETO dinheiro (FIX-F5-O4, B8): o dinheiro devolvido é só o movimento `cancelamento` do turno
      // (abaixo); as outras formas são estornadas pelos pagamentos das vendas DESTE turno que estão canceladas.
      if (row.method !== 'dinheiro') refundsByMethod[row.method] = centsFromDb(row.canceled_cents);
    }
    const byType = new Map((movements.rows as Array<{ type: string; cents: string; quantity: number }>).map((row) => [row.type, row] as const));
    const salesRow = sales.rows[0] as { sales: number; change_cents: string } | undefined;
    const lastRow = last.rows[0] as { id: string; created_at: unknown } | undefined;
    return {
      paymentsByMethod,
      changeCents: centsFromDb(salesRow?.change_cents ?? '0'),
      suprimentoCents: centsFromDb(byType.get('suprimento')?.cents ?? '0'),
      sangriaCents: centsFromDb(byType.get('sangria')?.cents ?? '0'),
      cashRefundCents: centsFromDb(byType.get('cancelamento')?.cents ?? '0'),
      refundsByMethod,
      salesCount: Number(salesRow?.sales ?? 0),
      lastSale: lastRow ? { createdAt: iso(lastRow.created_at), id: lastRow.id } : null,
      movementsCount: [...byType.values()].reduce((total, row) => total + Number(row.quantity), 0),
    };
  }

  async salesTotals(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string): Promise<{ salesCount: number; canceledCount: number; totalSoldCents: number }> {
    const result = await tx.execute(sql`
      SELECT pg_catalog.count(*) FILTER (WHERE status <> 'cancelada')::int AS sales,
             pg_catalog.count(*) FILTER (WHERE status = 'cancelada')::int AS canceled,
             COALESCE(pg_catalog.sum(total_cents) FILTER (WHERE status <> 'cancelada'), 0)::text AS total_cents
        FROM public.pos_sales
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid AND deleted_at IS NULL`);
    const row = result.rows[0] as { sales?: number; canceled?: number; total_cents?: string } | undefined;
    return { salesCount: Number(row?.sales ?? 0), canceledCount: Number(row?.canceled ?? 0), totalSoldCents: centsFromDb(row?.total_cents ?? '0') };
  }

  async insertCashMovement(tx: DatabaseTransaction, scope: ShiftScope, values: NewCashMovement): Promise<CashMovement> {
    const id = randomUUID();
    await tx.execute(sql`
      INSERT INTO public.pos_cash_movements (id, tenant_id, company_id, business_unit_id, register_id, sale_id, type, amount_cents, reason, operator, created_by, created_at)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.businessUnitId}::uuid, ${values.shiftId}::uuid, ${values.saleId ?? null}::uuid, ${values.type}, ${values.amountCents},
        ${values.reason}, ${values.operator}, ${values.actorId}, now())`);
    const movement = await this.findCashMovement(tx, scope, id);
    if (!movement) throw new ShiftError('POS_SHIFT_WRITE_FAILED', undefined, { step: 'movimento' });
    return movement;
  }

  async findCashMovement(tx: DatabaseTransaction, scope: ShiftScope, id: string): Promise<CashMovement | null> {
    if (!isShiftId(id)) return null;
    const result = await tx.execute(sql`${MOVEMENT_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toMovement(row) : null;
  }

  async insertEvent(tx: DatabaseTransaction, scope: ShiftScope, event: NewShiftEvent): Promise<ShiftEventRow> {
    const id = randomUUID();
    await tx.execute(sql`
      INSERT INTO public.pos_shift_events (id, tenant_id, company_id, register_id, event_type, closing_seq, amount_cents, cash_movement_id, reason, approved_by,
        payload, idempotency_key, request_fingerprint, created_by)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${event.registerId}::uuid, ${event.eventType}, ${event.closingSeq ?? null},
        ${event.amountCents ?? null}, ${event.cashMovementId ?? null}::uuid, ${event.reason ?? null}, ${event.approvedBy ?? null},
        ${JSON.stringify(event.payload ?? {})}::jsonb, ${event.idempotencyKey ?? null}, ${event.requestFingerprint ?? null}, ${event.createdBy})`);
    const result = await tx.execute(sql`${EVENT_SELECT} WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ShiftError('POS_SHIFT_WRITE_FAILED', undefined, { step: 'evento' });
    return toEvent(row);
  }

  async findEventByKey(tx: DatabaseTransaction, scope: ShiftScope, idempotencyKey: string): Promise<ShiftEventRow | null> {
    const result = await tx.execute(sql`${EVENT_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND idempotency_key = ${idempotencyKey}`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? toEvent(row) : null;
  }

  async events(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string): Promise<ShiftEventRow[]> {
    const result = await tx.execute(sql`${EVENT_SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid
      ORDER BY created_at, id`);
    return (result.rows as Array<Record<string, unknown>>).map(toEvent);
  }

  async closingSeq(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string): Promise<number> {
    const result = await tx.execute(sql`SELECT COALESCE(pg_catalog.max(closing_seq), 0)::int AS seq FROM public.pos_shift_closing_lines
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid`);
    return Number((result.rows[0] as { seq?: number } | undefined)?.seq ?? 0);
  }

  async insertClosingLines(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string, closingSeq: number, lines: readonly ClosingLine[], actorId: string): Promise<void> {
    if (lines.length === 0) return;
    const values = lines.map((line) => sql`(${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${shiftId}::uuid, ${closingSeq}, ${line.method},
      ${line.expectedCents}, ${line.informedCents}, ${line.differenceCents}, ${line.justification}, ${actorId})`);
    await tx.execute(sql`
      INSERT INTO public.pos_shift_closing_lines (id, tenant_id, company_id, register_id, closing_seq, method, expected_cents, informed_cents,
        difference_cents, justification, created_by)
      VALUES ${sql.join(values, sql`, `)}`);
  }

  async closingLines(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string): Promise<ClosingLineRow[]> {
    const result = await tx.execute(sql`
      SELECT closing_seq, method, expected_cents::text AS expected_cents, informed_cents::text AS informed_cents, difference_cents::text AS difference_cents,
             justification, created_at, created_by
        FROM public.pos_shift_closing_lines
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid
       ORDER BY closing_seq, method, id`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      closingSeq: Number(row.closing_seq),
      method: row.method as ShiftClosingMethod,
      expectedCents: centsFromDb(row.expected_cents),
      informedCents: centsFromDb(row.informed_cents),
      differenceCents: centsFromDb(row.difference_cents),
      justification: (row.justification as string | null) ?? null,
      createdAt: iso(row.created_at),
      createdBy: String(row.created_by),
    }));
  }

  async divergenceAccepted(tx: DatabaseTransaction, scope: ShiftScope, shiftId: string, closingSeq: number): Promise<boolean> {
    const result = await tx.execute(sql`SELECT 1 AS found FROM public.pos_shift_events
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND register_id = ${shiftId}::uuid
        AND event_type = 'divergencia_aceita' AND closing_seq = ${closingSeq} LIMIT 1`);
    return result.rows.length > 0;
  }

  async settings(tx: DatabaseTransaction, scope: ShiftScope): Promise<{ blindClosing: boolean }> {
    const result = await tx.execute(sql`SELECT blind_closing FROM public.pos_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`);
    return { blindClosing: (result.rows[0] as { blind_closing?: boolean } | undefined)?.blind_closing === true };
  }
}
