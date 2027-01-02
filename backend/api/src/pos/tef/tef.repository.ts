import { sql } from 'drizzle-orm';

import { TefError } from './tef.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { CardMethod } from './card-terminal.port.js';
import type {
  CardTransactionNewRow,
  CardTransactionPatch,
  CardTransactionRow,
  ListQuery,
  PendingOperation,
  ShiftCardSummary,
  TefScope,
  TefShift,
  TefTerminal,
} from './tef.types.js';

/**
 * F5-D4: gravação das transações de cartão (`public.pos_card_transactions`, migração 20261213000450). Tudo roda na transação
 * de quem chama, já no escopo da empresa (`withTenantScope`, dz23_app com RLS da empresa e das unidades). O banco confere de
 * novo o formato (nada de número de cartão), as transições de estado, a unidade e o terminal do turno, e o índice único
 * parcial "uma cobrança em andamento ou incerta por carrinho".
 */
export interface TefRepository<Tx> {
  find(tx: Tx, scope: TefScope, id: string): Promise<CardTransactionRow | null>;
  /** `FOR UPDATE`: quem muda a transação trava a linha dela. */
  lock(tx: Tx, scope: TefScope, id: string): Promise<CardTransactionRow | null>;
  /** `INSERT … ON CONFLICT (id) DO NOTHING`: `false` = a mesma chave já criou esta transação (reenvio). */
  insertPending(tx: Tx, scope: TefScope, row: CardTransactionNewRow, actorId: string): Promise<boolean>;
  /** Turno com `FOR SHARE` (sempre a ÚLTIMA trava, ADR-0008 §2.3); `null` se não existe ou é de outra empresa/unidade. */
  shiftForShare(tx: Tx, scope: TefScope, shiftId: string): Promise<TefShift | null>;
  /** Dono do turno, sem trava (leitura). */
  shiftOwner(tx: Tx, scope: TefScope, shiftId: string): Promise<string | null>;
  terminal(tx: Tx, scope: TefScope, terminalId: string): Promise<TefTerminal | null>;
  /** Atualiza só se a versão ainda é a esperada; `null` = outra ação mudou antes (o chamador relê). */
  update(tx: Tx, scope: TefScope, id: string, expectedVersion: number, patch: CardTransactionPatch, actorId: string): Promise<CardTransactionRow | null>;
  /** Ordem total: mais recentes primeiro, desempate por id. `ownerId` = só dos turnos abertos pela pessoa. */
  list(tx: Tx, scope: TefScope, query: ListQuery): Promise<CardTransactionRow[]>;
  /** Pendentes/incertas cuja próxima consulta venceu, na ordem (próxima consulta, id). */
  due(tx: Tx, scope: TefScope, nowIso: string, limit: number): Promise<CardTransactionRow[]>;
  /** Cobranças ainda abertas (pendente, incerta ou desfazimento em curso) desde antes de `beforeIso`. */
  countOpenSince(tx: Tx, scope: TefScope, beforeIso: string): Promise<number>;
  /** `pos_settings.card_fee_ppm` da empresa (ou `null`). */
  feeConfig(tx: Tx, scope: TefScope): Promise<unknown>;
  /** Unidades de negócio da empresa (a rotina enxerga todas). */
  businessUnitIds(tx: Tx, scope: TefScope): Promise<string[]>;
  shiftSummary(tx: Tx, scope: TefScope, shiftId: string): Promise<ShiftCardSummary>;
  /**
   * JUNCAO-O11 (triagem O10, T8 a): ids (ordem de id) das cobranças do turno que o resumo conta como aprovada sem venda, pendente
   * ou incerta (o desfazimento em curso fica de fora, como no resumo).
   */
  openChargeIds(tx: Tx, scope: TefScope, shiftId: string): Promise<string[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isTefId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** Coluna de cada campo que a aplicação muda (o GRANT UPDATE do banco é o mesmo conjunto). */
const COLUMNS: Record<keyof CardTransactionPatch, { column: string; cast?: 'uuid' | 'timestamptz' }> = {
  status: { column: 'status' },
  pendingOperation: { column: 'pending_operation' },
  providerRef: { column: 'provider_ref' },
  brand: { column: 'brand' },
  nsu: { column: 'nsu' },
  authorizationCode: { column: 'authorization_code' },
  cardLast4: { column: 'card_last4' },
  acquirerCnpj: { column: 'acquirer_cnpj' },
  declineReason: { column: 'decline_reason' },
  feePpm: { column: 'fee_ppm' },
  feeCents: { column: 'fee_cents' },
  saleId: { column: 'sale_id', cast: 'uuid' },
  confirmedAt: { column: 'confirmed_at', cast: 'timestamptz' },
  cancelIdempotencyKey: { column: 'cancel_idempotency_key' },
  cancelFingerprint: { column: 'cancel_fingerprint' },
  cancelReason: { column: 'cancel_reason' },
  uncertainSince: { column: 'uncertain_since', cast: 'timestamptz' },
  nextCheckAt: { column: 'next_check_at', cast: 'timestamptz' },
  checkAttempts: { column: 'check_attempts' },
  alertedAt: { column: 'alerted_at', cast: 'timestamptz' },
  resolvedAt: { column: 'resolved_at', cast: 'timestamptz' },
};

const SELECT = sql`SELECT t.id::text AS id, t.tenant_id, t.company_id, t.business_unit_id::text AS business_unit_id, t.terminal_id::text AS terminal_id,
  t.register_id::text AS register_id, t.cart_ref, t.provider, t.provider_ref, t.method, t.installments, t.amount_cents::text AS amount_cents, t.status,
  t.pending_operation, t.brand, t.nsu, t.authorization_code, t.card_last4, t.acquirer_cnpj, t.decline_reason, t.fee_ppm, t.fee_cents::text AS fee_cents,
  t.sale_id::text AS sale_id, t.confirmed_at, t.idempotency_key, t.request_fingerprint, t.cancel_idempotency_key, t.cancel_fingerprint, t.cancel_reason,
  t.uncertain_since, t.next_check_at, t.check_attempts, t.alerted_at, t.resolved_at, t.version, t.created_at, t.updated_at, t.created_by, t.updated_by
  FROM public.pos_card_transactions AS t`;

type DbRow = {
  id: string; tenant_id: string; company_id: string; business_unit_id: string | null; terminal_id: string; register_id: string; cart_ref: string;
  provider: string; provider_ref: string | null; method: CardMethod; installments: number; amount_cents: string; status: CardTransactionRow['status'];
  pending_operation: PendingOperation | null; brand: string | null; nsu: string | null; authorization_code: string | null; card_last4: string | null; acquirer_cnpj: string | null;
  decline_reason: string | null; fee_ppm: number | null; fee_cents: string | null; sale_id: string | null; confirmed_at: Date | string | null;
  idempotency_key: string; request_fingerprint: string; cancel_idempotency_key: string | null; cancel_fingerprint: string | null; cancel_reason: string | null;
  uncertain_since: Date | string | null; next_check_at: Date | string | null; check_attempts: number; alerted_at: Date | string | null;
  resolved_at: Date | string | null; version: number; created_at: Date | string; updated_at: Date | string; created_by: string; updated_by: string | null;
};

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));

/** bigint do Postgres (texto) → centavos, sem perder precisão em silêncio. */
function cents(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== value) throw new Error('POS_TEF_CENTS_NOT_SAFE');
  return parsed;
}

function toRow(row: DbRow): CardTransactionRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, businessUnitId: row.business_unit_id, terminalId: row.terminal_id,
    shiftId: row.register_id, cartRef: row.cart_ref, provider: row.provider, providerRef: row.provider_ref, method: row.method,
    installments: Number(row.installments), amountCents: cents(row.amount_cents), status: row.status, pendingOperation: row.pending_operation,
    brand: row.brand, nsu: row.nsu, authorizationCode: row.authorization_code, cardLast4: row.card_last4, acquirerCnpj: row.acquirer_cnpj, declineReason: row.decline_reason,
    feePpm: row.fee_ppm === null ? null : Number(row.fee_ppm), feeCents: row.fee_cents === null ? null : cents(row.fee_cents), saleId: row.sale_id,
    confirmedAt: isoOrNull(row.confirmed_at), idempotencyKey: row.idempotency_key, requestFingerprint: row.request_fingerprint,
    cancelIdempotencyKey: row.cancel_idempotency_key, cancelFingerprint: row.cancel_fingerprint, cancelReason: row.cancel_reason,
    uncertainSince: isoOrNull(row.uncertain_since), nextCheckAt: isoOrNull(row.next_check_at), checkAttempts: Number(row.check_attempts),
    alertedAt: isoOrNull(row.alerted_at), resolvedAt: isoOrNull(row.resolved_at), version: Number(row.version), createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at), createdBy: row.created_by, updatedBy: row.updated_by,
  };
}

const scopeWhere = (scope: TefScope) => sql`t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId}`;

export class PostgresTefRepository implements TefRepository<DatabaseTransaction> {
  find(tx: DatabaseTransaction, scope: TefScope, id: string): Promise<CardTransactionRow | null> {
    return this.read(tx, scope, id, sql``);
  }

  lock(tx: DatabaseTransaction, scope: TefScope, id: string): Promise<CardTransactionRow | null> {
    return this.read(tx, scope, id, sql` FOR UPDATE`);
  }

  async insertPending(tx: DatabaseTransaction, scope: TefScope, row: CardTransactionNewRow, actorId: string): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.pos_card_transactions (id, tenant_id, company_id, terminal_id, register_id, cart_ref, provider, method, installments,
        amount_cents, status, pending_operation, idempotency_key, request_fingerprint, next_check_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.terminalId}::uuid, ${row.shiftId}::uuid, ${row.cartRef}, ${row.provider},
        ${row.method}, ${row.installments}, ${row.amountCents}, 'pendente', 'autorizacao', ${row.idempotencyKey}, ${row.requestFingerprint},
        ${row.nextCheckAt}::timestamptz, ${actorId}, ${actorId})
      ON CONFLICT (id) DO NOTHING
      RETURNING id::text AS id`);
    return result.rows.length > 0;
  }

  async shiftForShare(tx: DatabaseTransaction, scope: TefScope, shiftId: string): Promise<TefShift | null> {
    if (!isTefId(shiftId)) return null;
    const result = await tx.execute(sql`
      SELECT id::text AS id, terminal_id::text AS terminal_id, status, created_by, business_unit_id::text AS business_unit_id
        FROM public.pos_cash_registers
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${shiftId.toLowerCase()}::uuid AND deleted_at IS NULL
       FOR SHARE`);
    const row = result.rows[0] as { id: string; terminal_id: string | null; status: string; created_by: string; business_unit_id: string | null } | undefined;
    return row ? { id: row.id, terminalId: row.terminal_id, status: row.status, createdBy: row.created_by, businessUnitId: row.business_unit_id } : null;
  }

  async shiftOwner(tx: DatabaseTransaction, scope: TefScope, shiftId: string): Promise<string | null> {
    if (!isTefId(shiftId)) return null;
    const result = await tx.execute(sql`
      SELECT created_by FROM public.pos_cash_registers
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${shiftId.toLowerCase()}::uuid`);
    return (result.rows[0] as { created_by: string } | undefined)?.created_by ?? null;
  }

  async terminal(tx: DatabaseTransaction, scope: TefScope, terminalId: string): Promise<TefTerminal | null> {
    if (!isTefId(terminalId)) return null;
    const result = await tx.execute(sql`
      SELECT id::text AS id, code, active FROM public.pos_terminals
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${terminalId.toLowerCase()}::uuid`);
    const row = result.rows[0] as { id: string; code: string; active: boolean } | undefined;
    return row ? { id: row.id, code: row.code, active: row.active } : null;
  }

  async update(tx: DatabaseTransaction, scope: TefScope, id: string, expectedVersion: number, patch: CardTransactionPatch,
    actorId: string): Promise<CardTransactionRow | null> {
    const assignments: SQL[] = [];
    for (const [field, spec] of Object.entries(COLUMNS) as Array<[keyof CardTransactionPatch, { column: string; cast?: 'uuid' | 'timestamptz' }]>) {
      if (patch[field] === undefined) continue;
      const value = patch[field];
      const column = sql.identifier(spec.column);
      assignments.push(spec.cast === 'uuid' ? sql`${column} = ${value}::uuid`
        : spec.cast === 'timestamptz' ? sql`${column} = ${value}::timestamptz`
          : sql`${column} = ${value}`);
    }
    assignments.push(sql`version = version + 1`, sql`updated_by = ${actorId}`);
    const result = await tx.execute(sql`
      UPDATE public.pos_card_transactions AS t SET ${sql.join(assignments, sql`, `)}
       WHERE ${scopeWhere(scope)} AND t.id = ${id}::uuid AND t.version = ${expectedVersion}
      RETURNING t.id::text AS id`);
    if (result.rows.length === 0) return null;
    return this.find(tx, scope, id);
  }

  async list(tx: DatabaseTransaction, scope: TefScope, query: ListQuery): Promise<CardTransactionRow[]> {
    const filters: SQL[] = [scopeWhere(scope)];
    if (query.shiftId) filters.push(sql`t.register_id = ${query.shiftId}::uuid`);
    if (query.status) filters.push(sql`t.status = ${query.status}`);
    if (query.ownerId) {
      filters.push(sql`EXISTS (SELECT 1 FROM public.pos_cash_registers AS r WHERE r.tenant_id = t.tenant_id AND r.company_id = t.company_id
        AND r.id = t.register_id AND r.created_by = ${query.ownerId})`);
    }
    const result = await tx.execute(sql`${SELECT} WHERE ${sql.join(filters, sql` AND `)} ORDER BY t.created_at DESC, t.id DESC LIMIT ${query.limit}`);
    return (result.rows as DbRow[]).map(toRow);
  }

  async due(tx: DatabaseTransaction, scope: TefScope, nowIso: string, limit: number): Promise<CardTransactionRow[]> {
    const result = await tx.execute(sql`${SELECT}
      WHERE ${scopeWhere(scope)} AND t.status IN ('pendente', 'incerta') AND t.next_check_at <= ${nowIso}::timestamptz
      ORDER BY t.next_check_at, t.id LIMIT ${limit}`);
    return (result.rows as DbRow[]).map(toRow);
  }

  async countOpenSince(tx: DatabaseTransaction, scope: TefScope, beforeIso: string): Promise<number> {
    const result = await tx.execute(sql`SELECT pg_catalog.count(*)::int AS n FROM public.pos_card_transactions AS t
      WHERE ${scopeWhere(scope)} AND (t.status IN ('pendente', 'incerta') OR (t.status = 'aprovada' AND t.pending_operation = 'cancelamento'))
        AND COALESCE(t.uncertain_since, t.created_at) <= ${beforeIso}::timestamptz`);
    return Number((result.rows[0] as { n: number } | undefined)?.n ?? 0);
  }

  async feeConfig(tx: DatabaseTransaction, scope: TefScope): Promise<unknown> {
    const result = await tx.execute(sql`
      SELECT card_fee_ppm FROM public.pos_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`);
    return (result.rows[0] as { card_fee_ppm: unknown } | undefined)?.card_fee_ppm ?? null;
  }

  async businessUnitIds(tx: DatabaseTransaction, scope: TefScope): Promise<string[]> {
    const result = await tx.execute(sql`
      SELECT id::text AS id FROM public.business_units WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} ORDER BY id`);
    return (result.rows as Array<{ id: string }>).map((row) => row.id);
  }

  async shiftSummary(tx: DatabaseTransaction, scope: TefScope, shiftId: string): Promise<ShiftCardSummary> {
    const summary = emptySummary();
    if (!isTefId(shiftId)) return summary;
    const result = await tx.execute(sql`
      SELECT t.status, t.method, (t.sale_id IS NOT NULL) AS linked, (t.pending_operation IS NOT DISTINCT FROM 'cancelamento') AS undoing,
             pg_catalog.count(*)::int AS n, COALESCE(pg_catalog.sum(t.amount_cents), 0)::text AS amount, COALESCE(pg_catalog.sum(t.fee_cents), 0)::text AS fee
        FROM public.pos_card_transactions AS t
       WHERE ${scopeWhere(scope)} AND t.register_id = ${shiftId.toLowerCase()}::uuid AND t.status IN ('aprovada', 'pendente', 'incerta')
       GROUP BY t.status, t.method, (t.sale_id IS NOT NULL), (t.pending_operation IS NOT DISTINCT FROM 'cancelamento')
       ORDER BY t.status, t.method, (t.sale_id IS NOT NULL), (t.pending_operation IS NOT DISTINCT FROM 'cancelamento')`);
    for (const row of result.rows as Array<{ status: string; method: CardMethod; linked: boolean; undoing: boolean; n: number; amount: string; fee: string }>) {
      addToSummary(summary, row.status, row.method, row.linked, row.undoing === true, Number(row.n), cents(row.amount), cents(row.fee));
    }
    return summary;
  }

  async openChargeIds(tx: DatabaseTransaction, scope: TefScope, shiftId: string): Promise<string[]> {
    if (!isTefId(shiftId)) return [];
    const result = await tx.execute(sql`SELECT t.id::text AS id FROM public.pos_card_transactions AS t
       WHERE ${scopeWhere(scope)} AND t.register_id = ${shiftId.toLowerCase()}::uuid
         AND (t.status = 'pendente'
              OR (t.status IN ('aprovada', 'incerta') AND t.pending_operation IS DISTINCT FROM 'cancelamento' AND (t.status = 'incerta' OR t.sale_id IS NULL)))
       ORDER BY t.id`);
    return (result.rows as Array<{ id: string }>).map((row) => row.id);
  }

  private async read(tx: DatabaseTransaction, scope: TefScope, id: string, suffix: SQL): Promise<CardTransactionRow | null> {
    if (!isTefId(id)) return null;
    const result = await tx.execute(sql`${SELECT} WHERE ${scopeWhere(scope)} AND t.id = ${id.toLowerCase()}::uuid${suffix}`);
    const row = result.rows[0] as DbRow | undefined;
    return row ? toRow(row) : null;
  }
}

export function emptySummary(): ShiftCardSummary {
  return {
    approved: { debito: { count: 0, amountCents: 0, feeCents: 0 }, credito: { count: 0, amountCents: 0, feeCents: 0 } },
    open: { pendente: 0, incerta: 0, desfazendo: 0 },
    approvedWithoutSale: 0,
  };
}

function addToSummary(summary: ShiftCardSummary, status: string, method: CardMethod, linked: boolean, undoing: boolean, count: number, amountCents: number, feeCents: number): void {
  // FIX-F5-O2: desfazimento em curso (o cancelamento já foi pedido à maquininha) não conta como aprovada.
  if (undoing && (status === 'aprovada' || status === 'incerta')) {
    summary.open.desfazendo += count;
  } else if (status === 'aprovada') {
    const bucket = summary.approved[method];
    bucket.count += count;
    bucket.amountCents += amountCents;
    bucket.feeCents += feeCents;
    if (!linked) summary.approvedWithoutSale += count;
  } else if (status === 'pendente' || status === 'incerta') {
    summary.open[status] += count;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app e testes sem banco): repete as recusas do banco com os mesmos códigos.
 * ---------------------------------------------------------------------------------------------- */

const key = (scope: Pick<TefScope, 'tenantId' | 'companyId'>) => `${scope.tenantId}\u0000${scope.companyId}`;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export type InMemoryTefOptions = { now?: () => Date };
export type InMemoryShiftSeed = { id: string; terminalId: string; status?: string; createdBy: string; businessUnitId?: string | null };

export class InMemoryTefRepository implements TefRepository<unknown> {
  private readonly rows = new Map<string, CardTransactionRow>();
  private readonly shifts = new Map<string, TefShift & { scopeKey: string }>();
  private readonly terminals = new Map<string, TefTerminal & { scopeKey: string }>();
  private readonly fees = new Map<string, unknown>();
  private readonly units = new Map<string, string[]>();
  private readonly now: () => Date;
  /** Prova de "uma conexão por operação": quantas leituras com trava de turno houve. */
  shiftLocks = 0;

  constructor(options: InMemoryTefOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async find(_tx: unknown, scope: TefScope, id: string): Promise<CardTransactionRow | null> {
    if (!isTefId(id)) return null;
    const row = this.rows.get(id.toLowerCase());
    return row && key(row) === key(scope) && this.visible(row.businessUnitId, scope) ? { ...row } : null;
  }

  lock(tx: unknown, scope: TefScope, id: string): Promise<CardTransactionRow | null> {
    return this.find(tx, scope, id);
  }

  async insertPending(_tx: unknown, scope: TefScope, row: CardTransactionNewRow, actorId: string): Promise<boolean> {
    if (this.rows.has(row.id)) return false;
    const shift = this.shifts.get(row.shiftId.toLowerCase());
    if (!shift || shift.scopeKey !== key(scope)) throw new TefError('POS_TEF_SHIFT_NOT_FOUND');
    if (shift.terminalId !== row.terminalId) throw new TefError('POS_TEF_TERMINAL_MISMATCH');
    for (const other of this.rows.values()) {
      if (key(other) !== key(scope)) continue;
      if (other.idempotencyKey === row.idempotencyKey) throw new TefError('POS_TEF_IDEMPOTENCY_CONFLICT');
      if (other.shiftId === row.shiftId && other.cartRef === row.cartRef && (other.status === 'pendente' || other.status === 'incerta')) {
        throw new TefError('POS_TEF_CART_HAS_OPEN_TRANSACTION');
      }
    }
    const at = this.now().toISOString();
    this.rows.set(row.id, {
      ...row, tenantId: scope.tenantId, companyId: scope.companyId, businessUnitId: shift.businessUnitId, providerRef: null, status: 'pendente',
      pendingOperation: 'autorizacao', brand: null, nsu: null, authorizationCode: null, cardLast4: null, acquirerCnpj: null, declineReason: null, feePpm: null, feeCents: null,
      saleId: null, confirmedAt: null, cancelIdempotencyKey: null, cancelFingerprint: null, cancelReason: null, uncertainSince: null, checkAttempts: 0,
      alertedAt: null, resolvedAt: null, version: 1, createdAt: at, updatedAt: at, createdBy: actorId, updatedBy: actorId,
    });
    return true;
  }

  async shiftForShare(_tx: unknown, scope: TefScope, shiftId: string): Promise<TefShift | null> {
    this.shiftLocks += 1;
    if (!isTefId(shiftId)) return null;
    const shift = this.shifts.get(shiftId.toLowerCase());
    if (!shift || shift.scopeKey !== key(scope) || !this.visible(shift.businessUnitId, scope)) return null;
    const { scopeKey: _scope, ...view } = shift;
    return view;
  }

  async shiftOwner(_tx: unknown, scope: TefScope, shiftId: string): Promise<string | null> {
    const shift = this.shifts.get(shiftId.toLowerCase());
    return shift && shift.scopeKey === key(scope) ? shift.createdBy : null;
  }

  async terminal(_tx: unknown, scope: TefScope, terminalId: string): Promise<TefTerminal | null> {
    const terminal = this.terminals.get(terminalId.toLowerCase());
    if (!terminal || terminal.scopeKey !== key(scope)) return null;
    const { scopeKey: _scope, ...view } = terminal;
    return view;
  }

  async update(_tx: unknown, scope: TefScope, id: string, expectedVersion: number, patch: CardTransactionPatch, actorId: string): Promise<CardTransactionRow | null> {
    const current = await this.find(undefined, scope, id);
    if (!current || current.version !== expectedVersion) return null;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as CardTransactionPatch;
    const next: CardTransactionRow = { ...current, ...defined, version: current.version + 1, updatedAt: this.now().toISOString(), updatedBy: actorId };
    this.rows.set(current.id, next);
    return { ...next };
  }

  async list(_tx: unknown, scope: TefScope, query: ListQuery): Promise<CardTransactionRow[]> {
    return [...this.rows.values()]
      .filter((row) => key(row) === key(scope) && this.visible(row.businessUnitId, scope))
      .filter((row) => (!query.shiftId || row.shiftId === query.shiftId) && (!query.status || row.status === query.status))
      .filter((row) => !query.ownerId || this.shifts.get(row.shiftId)?.createdBy === query.ownerId)
      .sort((a, b) => compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id))
      .slice(0, query.limit)
      .map((row) => ({ ...row }));
  }

  async due(_tx: unknown, scope: TefScope, nowIso: string, limit: number): Promise<CardTransactionRow[]> {
    return [...this.rows.values()]
      .filter((row) => key(row) === key(scope) && this.visible(row.businessUnitId, scope))
      .filter((row) => (row.status === 'pendente' || row.status === 'incerta') && row.nextCheckAt !== null && row.nextCheckAt <= nowIso)
      .sort((a, b) => compareText(a.nextCheckAt ?? '', b.nextCheckAt ?? '') || compareText(a.id, b.id))
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async countOpenSince(_tx: unknown, scope: TefScope, beforeIso: string): Promise<number> {
    return [...this.rows.values()].filter((row) => key(row) === key(scope) && this.visible(row.businessUnitId, scope)
      && (row.status === 'pendente' || row.status === 'incerta' || (row.status === 'aprovada' && row.pendingOperation === 'cancelamento'))
      && (row.uncertainSince ?? row.createdAt) <= beforeIso).length;
  }

  async feeConfig(_tx: unknown, scope: TefScope): Promise<unknown> {
    return this.fees.get(key(scope)) ?? null;
  }

  async businessUnitIds(_tx: unknown, scope: TefScope): Promise<string[]> {
    return [...(this.units.get(key(scope)) ?? [])].sort();
  }

  async shiftSummary(_tx: unknown, scope: TefScope, shiftId: string): Promise<ShiftCardSummary> {
    const summary = emptySummary();
    for (const row of this.rows.values()) {
      if (key(row) !== key(scope) || row.shiftId !== shiftId) continue;
      addToSummary(summary, row.status, row.method, row.saleId !== null, row.pendingOperation === 'cancelamento', 1, row.amountCents, row.feeCents ?? 0);
    }
    return summary;
  }

  async openChargeIds(_tx: unknown, scope: TefScope, shiftId: string): Promise<string[]> {
    return [...this.rows.values()]
      .filter((row) => key(row) === key(scope) && row.shiftId === shiftId)
      .filter((row) => row.status === 'pendente' || ((row.status === 'aprovada' || row.status === 'incerta') && row.pendingOperation !== 'cancelamento' && (row.status === 'incerta' || row.saleId === null)))
      .map((row) => row.id).sort();
  }

  /* ---------------------------------------- preparo de teste --------------------------------- */

  addShift(scope: TefScope, seed: InMemoryShiftSeed): void {
    this.shifts.set(seed.id.toLowerCase(), {
      id: seed.id.toLowerCase(), terminalId: seed.terminalId.toLowerCase(), status: seed.status ?? 'aberto', createdBy: seed.createdBy,
      businessUnitId: seed.businessUnitId ?? null, scopeKey: key(scope),
    });
  }

  setShiftStatus(shiftId: string, status: string): void {
    const shift = this.shifts.get(shiftId.toLowerCase());
    if (shift) shift.status = status;
  }

  addTerminal(scope: TefScope, terminal: TefTerminal): void {
    this.terminals.set(terminal.id.toLowerCase(), { ...terminal, id: terminal.id.toLowerCase(), scopeKey: key(scope) });
  }

  setFeeConfig(scope: TefScope, config: unknown): void {
    this.fees.set(key(scope), config);
  }

  setBusinessUnits(scope: TefScope, ids: string[]): void {
    this.units.set(key(scope), ids);
  }

  /** Fotografia das cobranças (a transação em memória desfaz com `restore`). */
  snapshot(): Map<string, CardTransactionRow> {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: Map<string, CardTransactionRow>): void {
    this.rows.clear();
    for (const [id, row] of snapshot) this.rows.set(id, row);
  }

  /** Linha crua (para o teste conferir o que foi "gravado"). */
  raw(id: string): CardTransactionRow | undefined {
    const row = this.rows.get(id.toLowerCase());
    return row ? { ...row } : undefined;
  }

  all(): CardTransactionRow[] {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  private visible(businessUnitId: string | null, scope: TefScope): boolean {
    return businessUnitId === null || scope.businessUnitIds === undefined || scope.businessUnitIds.includes(businessUnitId);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Recusa do banco → erro do domínio (código estável); o resto passa como veio.
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; hint?: string; message?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const CONSTRAINT_ERRORS: Record<string, TefError['code']> = {
  pos_card_transactions_idempotency_key: 'POS_TEF_IDEMPOTENCY_CONFLICT',
  pos_card_transactions_cancel_key: 'POS_TEF_IDEMPOTENCY_CONFLICT',
  pos_card_transactions_cart_open_key: 'POS_TEF_CART_HAS_OPEN_TRANSACTION',
  pos_card_transactions_register_fkey: 'POS_TEF_SHIFT_NOT_FOUND',
  pos_card_transactions_terminal_fkey: 'POS_TEF_SHIFT_NOT_FOUND',
};

const HINT_ERRORS: Record<string, TefError['code']> = {
  DZ23_POS_TEF_SHIFT_NOT_FOUND: 'POS_TEF_SHIFT_NOT_FOUND',
  DZ23_POS_TEF_TERMINAL_MISMATCH: 'POS_TEF_TERMINAL_MISMATCH',
  DZ23_POS_TEF_TRANSITION_INVALID: 'POS_TEF_CONCURRENT_UPDATE',
};

export function translateTefError(error: unknown): unknown {
  if (error instanceof TefError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) return new TefError(CONSTRAINT_ERRORS[failure.constraint]!);
  if (failure.hint && HINT_ERRORS[failure.hint]) return new TefError(HINT_ERRORS[failure.hint]!);
  // Impasse ou falha de serialização: nunca 500 (regra T1–T7).
  if (failure.code === '40P01' || failure.code === '40001' || failure.code === '55P03') return new TefError('POS_TEF_CONCURRENT_UPDATE');
  return error;
}
