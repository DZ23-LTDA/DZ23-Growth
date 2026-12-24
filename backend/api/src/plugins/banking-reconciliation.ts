import { sql } from 'drizzle-orm';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import {
  DrizzleReconciliationRepository,
  InMemoryReconciliationRepository,
  isReconciliationUuid,
} from '../banking/reconciliation/index.js';
import { LedgerCashFlowRepository, PostgresCashFlowRepository } from '../finance/cash-flow/cash-flow.repository.js';
import { postgresFinanceTitlesBackend } from '../finance/ledger/titles.service.js';
import { reconciliationHandlers } from '../routes/finance/reconciliation.handlers.js';
import { reconciliationSchemas, listQuery, summaryQuery, rulesQuery } from '../routes/finance/reconciliation.schemas.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { AuditActorNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import type { BankTransactionStatus, InMemoryBankTransaction, ReconciliationRecord, ReconciliationRepository } from '../banking/reconciliation/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceTitlesBackend } from '../finance/ledger/titles.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type {
  ReconciliationApiBackend,
  ReconciliationApiContext,
  ReconciliationLine,
  ReconciliationLineFilter,
  ReconciliationReader,
} from '../routes/finance/reconciliation.handlers.js';

export type { ReconciliationApiBackend, ReconciliationReader };

/**
 * F3-D5: API de conciliação bancária e das regras (o motor é da D4).
 *
 *   GET   /api/finance/reconciliation                     ver      linhas + sugestões (pendentes) + trilha
 *   GET   /api/finance/reconciliation/summary             ver      pendências, saldo do extrato × razão
 *   POST  /api/finance/reconciliation/confirm             criar    baixa que já existe (liga) ou baixa nova
 *   POST  /api/finance/reconciliation/create-title        criar    título novo + baixa (tarifa etc.)
 *   POST  /api/finance/reconciliation/transfer            criar    transferência entre contas (duas linhas)
 *   POST  /api/finance/reconciliation/ignore              editar   ignora a linha (com motivo)
 *   POST  /api/finance/reconciliation/batch               criar    lote (cada item na sua transação)
 *   POST  /api/finance/reconciliations/:id/undo           aprovar  desfaz (motivo 5–500)
 *   GET   /api/finance/reconciliation-rules               ver
 *   POST  /api/finance/reconciliation-rules               editar   (idempotente pela chave)
 *   PATCH /api/finance/reconciliation-rules/:id           editar
 *   POST  /api/finance/reconciliation-rules/:id/deactivate editar
 *
 * Ordem (padrão F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil `reconciliation.<ação>`
 * (403 ACCESS_*) — no preValidation, antes do corpo — → zod (400) → serviço numa transação da empresa. Ações
 * (A1): create concilia, edit ignora e mantém regras, approve desfaz. Escopo de CONTA em tudo (fora → 404).
 *
 * Inventário de acesso: fragmento `f3-conciliacao`. Junção: `app.ts` chama
 * `registerBankingReconciliationRoutes(app, bankingReconciliation)` (usa `app.access`, `app.auditTrail` e
 * `app.database`); o app de teste passa `inMemoryReconciliationApiBackend({ titles })` sobre o MESMO razão da B5.
 */
export type BankingReconciliationPluginDependencies = {
  /** Razão + conciliação + leituras. Padrão: Postgres (`app.database`). App de teste: `inMemoryReconciliationApiBackend(...)`. */
  backend?: ReconciliationApiBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
  /** F3-FIX10: nome de exibição de quem conciliou/desfez (trilha). Padrão: perfil do usuário (`app.users`), nunca o e-mail. */
  actorNames?: AuditActorNameResolver;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): FinanceScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

/** Barreira antes do corpo: sessão → empresa → RBAC → `reconciliation.<ação>`. */
function accessFirst(action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'reconciliation', action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

export async function registerBankingReconciliationRoutes(app: FastifyInstance, dependencies: BankingReconciliationPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresReconciliationApiBackend(app.database) as ReconciliationApiBackend<unknown>);
  const sink = dependencies.audit ?? auditSinkOf(app);

  /** Contexto da requisição: o gravador da trilha fica PRESO a ela (quem, IP, id da requisição). */
  const contextOf = async (request: FastifyRequest, permission: DataPermission): Promise<ReconciliationApiContext> => {
    const scope = sessionScope(request, permission);
    const actorId = requireAuthentication(request).id;
    const access = await effectiveAccess(request);
    const hook = auditHook(request, sink);
    return {
      scope,
      actorId,
      access,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event as Parameters<typeof hook>[0][number]], transaction);
      },
    };
  };

  const actorNames: AuditActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  const h = reconciliationHandlers({ backend, contextOf, actorNames, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const s = reconciliationSchemas;

  app.get('/api/finance/reconciliation', { schema: { ...s.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, h.list);
  app.get('/api/finance/reconciliation/summary', { schema: { ...s.summary, ...documentQuery(summaryQuery) }, preValidation: accessFirst('view') }, h.summary);
  app.post('/api/finance/reconciliation/confirm', { schema: s.confirm, preValidation: accessFirst('create') }, h.confirm);
  app.post('/api/finance/reconciliation/create-title', { schema: s.createTitle, preValidation: accessFirst('create') }, h.createTitle);
  app.post('/api/finance/reconciliation/transfer', { schema: s.transfer, preValidation: accessFirst('create') }, h.transfer);
  app.post('/api/finance/reconciliation/ignore', { schema: s.ignore, preValidation: accessFirst('edit') }, h.ignore);
  // Lote: até 200 linhas, cada uma com as consultas do motor; no máximo 20 lotes por minuto por sessão/endereço.
  app.post('/api/finance/reconciliation/batch', { schema: s.batch, preValidation: accessFirst('create'), config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, h.batch);
  app.post('/api/finance/reconciliations/:id/undo', { schema: s.undo, preValidation: accessFirst('approve') }, h.undo);

  app.get('/api/finance/reconciliation-rules', { schema: { ...s.listRules, ...documentQuery(rulesQuery) }, preValidation: accessFirst('view') }, h.listRules);
  app.post('/api/finance/reconciliation-rules', { schema: s.createRule, preValidation: accessFirst('edit') }, h.createRule);
  app.patch('/api/finance/reconciliation-rules/:id', { schema: s.patchRule, preValidation: accessFirst('edit') }, h.patchRule);
  app.post('/api/finance/reconciliation-rules/:id/deactivate', { schema: s.deactivateRule, preValidation: accessFirst('edit') }, h.deactivateRule);
}

/* =================================================================================================
 * Postgres
 * =============================================================================================== */

const lower = (value: string) => value.toLowerCase();
const uuidArray = (ids: readonly string[]) => `{${ids.map(lower).join(',')}}`;
const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

function safeCents(value: string | number | null | undefined): number {
  const cents = Number(value ?? 0);
  if (!Number.isSafeInteger(cents)) throw new Error('RECONCILIATION_CENTS_OUT_OF_RANGE');
  return cents;
}

type LineRow = {
  id: string; bank_account_id: string; posted_on: string; amount_cents: string; description: string; counterparty_name: string | null;
  counterparty_document: string | null; status: BankTransactionStatus; duplicate_of: string | null; referenced_by: string | null; from_provider: boolean;
};

type TrailRow = {
  id: string; bank_transaction_id: string; group_id: string; kind: ReconciliationRecord['kind']; auto: boolean; rule_id: string | null; confidence: number;
  note: string | null; idempotency_key: string | null; created_by: string; created_at: Date | string; undo_reason: string | null; undone_at: Date | string | null;
  undone_by: string | null;
};

type ItemRow = { reconciliation_id: string; line: number; settlement_id: string | null; transfer_id: string | null; document_id: string | null };

/** Leituras da tela no Postgres (RLS da empresa já ligado pela transação de `withTenantScope`). */
export class PostgresReconciliationReader implements ReconciliationReader<DatabaseTransaction> {
  async listLines(tx: DatabaseTransaction, scope: FinanceScope, filter: ReconciliationLineFilter): Promise<{ items: ReconciliationLine[]; total: number }> {
    const conditions = [sql`t.tenant_id = ${scope.tenantId}`, sql`t.company_id = ${scope.companyId}`];
    if (filter.bankAccountIds !== 'all') {
      const ids = filter.bankAccountIds.filter(isReconciliationUuid);
      if (ids.length === 0) return { items: [], total: 0 };
      conditions.push(sql`t.bank_account_id = ANY(${uuidArray(ids)}::uuid[])`);
    }
    if (filter.status) conditions.push(sql`t.status = ${filter.status}`);
    if (filter.from) conditions.push(sql`t.posted_on >= ${filter.from}::date`);
    if (filter.to) conditions.push(sql`t.posted_on <= ${filter.to}::date`);
    const where = sql.join(conditions, sql` AND `);
    // Sequencial: duas consultas ao mesmo tempo na mesma transação não ganham nada.
    const rows = (await tx.execute(sql`
      SELECT t.id::text AS id, t.bank_account_id::text AS bank_account_id, t.posted_on::text AS posted_on, t.amount_cents::text AS amount_cents, t.description,
             t.counterparty_name, t.counterparty_document, t.status, t.duplicate_of::text AS duplicate_of, (t.connection_id IS NOT NULL) AS from_provider,
             (SELECT s.id::text FROM public.fin_bank_transactions AS s
               WHERE s.tenant_id = t.tenant_id AND s.company_id = t.company_id AND s.duplicate_of = t.id LIMIT 1) AS referenced_by
        FROM public.fin_bank_transactions AS t
       WHERE ${where}
       ORDER BY t.posted_on DESC, t.created_at DESC, t.id DESC
       LIMIT ${filter.pageSize} OFFSET ${(filter.page - 1) * filter.pageSize}
    `)).rows as LineRow[];
    const totals = (await tx.execute(sql`SELECT pg_catalog.count(*)::int AS total FROM public.fin_bank_transactions AS t WHERE ${where}`)).rows as Array<{ total: number }>;
    return {
      items: rows.map((row) => ({
        id: row.id, bankAccountId: row.bank_account_id, postedOn: row.posted_on, amountCents: safeCents(row.amount_cents), description: row.description,
        counterpartyName: row.counterparty_name, counterpartyDocument: row.counterparty_document, status: row.status, duplicateOf: row.duplicate_of,
        twinId: row.duplicate_of ?? row.referenced_by, source: row.from_provider ? 'open_finance' : 'arquivo',
      })),
      total: Number(totals[0]?.total ?? 0),
    };
  }

  async trails(tx: DatabaseTransaction, scope: FinanceScope, transactionIds: readonly string[]): Promise<Map<string, ReconciliationRecord[]>> {
    const ids = [...new Set(transactionIds.filter(isReconciliationUuid).map(lower))];
    const result = new Map<string, ReconciliationRecord[]>();
    if (ids.length === 0) return result;
    const rows = (await tx.execute(sql`
      SELECT r.id::text AS id, r.bank_transaction_id::text AS bank_transaction_id, r.group_id::text AS group_id, r.kind, r.auto, r.rule_id::text AS rule_id,
             r.confidence, r.note, r.idempotency_key, r.created_by, r.created_at, u.reason AS undo_reason, u.undone_at, u.undone_by
        FROM (SELECT x.*, pg_catalog.row_number() OVER (PARTITION BY x.bank_transaction_id ORDER BY x.created_at DESC, x.id DESC) AS position
                FROM public.fin_reconciliations AS x
               WHERE x.tenant_id = ${scope.tenantId} AND x.company_id = ${scope.companyId} AND x.bank_transaction_id = ANY(${uuidArray(ids)}::uuid[])) AS r
        LEFT JOIN public.fin_reconciliation_undos AS u
          ON u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.reconciliation_id = r.id
       WHERE r.position <= 10
       ORDER BY r.bank_transaction_id, r.created_at DESC, r.id DESC
    `)).rows as TrailRow[];
    if (rows.length === 0) return result;
    const items = (await tx.execute(sql`
      SELECT i.reconciliation_id::text AS reconciliation_id, i.line, i.settlement_id::text AS settlement_id, i.transfer_id::text AS transfer_id,
             i.document_id::text AS document_id
        FROM public.fin_reconciliation_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.reconciliation_id = ANY(${uuidArray(rows.map((row) => row.id))}::uuid[])
       ORDER BY i.reconciliation_id, i.line
    `)).rows as ItemRow[];
    for (const row of rows) {
      const record: ReconciliationRecord = {
        id: row.id, bankTransactionId: row.bank_transaction_id, groupId: row.group_id, kind: row.kind, auto: row.auto, ruleId: row.rule_id,
        confidence: Number(row.confidence), note: row.note, idempotencyKey: row.idempotency_key, createdBy: row.created_by, createdAt: iso(row.created_at),
        items: items.filter((item) => item.reconciliation_id === row.id)
          .map((item) => ({ line: Number(item.line), settlementId: item.settlement_id, transferId: item.transfer_id, documentId: item.document_id })),
        undone: row.undone_at === null ? null : { reason: row.undo_reason ?? '', undoneAt: iso(row.undone_at), undoneBy: row.undone_by ?? '' },
      };
      const list = result.get(row.bank_transaction_id) ?? [];
      list.push(record);
      result.set(row.bank_transaction_id, list);
    }
    return result;
  }

  async pendingTotals(tx: DatabaseTransaction, scope: FinanceScope, bankAccountId: string): Promise<{ count: number; inCents: number; outCents: number }> {
    const [row] = (await tx.execute(sql`
      SELECT pg_catalog.count(*)::int AS total,
             COALESCE(pg_catalog.sum(t.amount_cents) FILTER (WHERE t.amount_cents > 0), 0)::text AS in_cents,
             COALESCE(-pg_catalog.sum(t.amount_cents) FILTER (WHERE t.amount_cents < 0), 0)::text AS out_cents
        FROM public.fin_bank_transactions AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.bank_account_id = ${bankAccountId}::uuid AND t.status = 'pendente'
    `)).rows as Array<{ total: number; in_cents: string; out_cents: string }>;
    return { count: Number(row?.total ?? 0), inCents: safeCents(row?.in_cents), outCents: safeCents(row?.out_cents) };
  }

  async latestStatementBalance(tx: DatabaseTransaction, scope: FinanceScope, bankAccountId: string): Promise<{ cents: number; on: string } | null> {
    const [row] = (await tx.execute(sql`
      SELECT b.cents::text AS cents, b.on_date::text AS on_date
        FROM (
          SELECT i.statement_balance_cents AS cents, i.statement_balance_on AS on_date, i.created_at AS at
            FROM public.fin_statement_imports AS i
           WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.bank_account_id = ${bankAccountId}::uuid
             AND i.statement_balance_cents IS NOT NULL AND i.statement_balance_on IS NOT NULL
          UNION ALL
          SELECT t.balance_after_cents, t.posted_on, t.created_at
            FROM public.fin_bank_transactions AS t
           WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.bank_account_id = ${bankAccountId}::uuid
             AND t.balance_after_cents IS NOT NULL
        ) AS b
       ORDER BY b.on_date DESC, b.at DESC
       LIMIT 1
    `)).rows as Array<{ cents: string; on_date: string }>;
    return row ? { cents: safeCents(row.cents), on: row.on_date } : null;
  }
}

/** Padrão no Postgres: razão e cadastros da B5, conciliação da D4, saldo do razão da B6. */
export function postgresReconciliationApiBackend(database: DatabaseService): ReconciliationApiBackend<DatabaseTransaction> {
  return {
    titles: postgresFinanceTitlesBackend(database),
    store: new DrizzleReconciliationRepository(),
    reader: new PostgresReconciliationReader(),
    cashFlow: new PostgresCashFlowRepository(),
  };
}

/* =================================================================================================
 * Memória (app de teste)
 * =============================================================================================== */

const scopeKey = (scope: FinanceScope) => `${scope.tenantId}\u0000${scope.companyId}`;

type TrackedLine = { id: string; order: number; source: 'arquivo' | 'open_finance'; balanceAfterCents: number | null };

/**
 * Leituras em memória. As linhas do extrato vivem no `InMemoryReconciliationRepository` (D4); este leitor
 * lembra a ordem de chegada, a origem e o saldo informado, e as conciliações gravadas por linha (o
 * repositório é embrulhado para avisar cada `insertReconciliation`).
 */
export class InMemoryReconciliationReader implements ReconciliationReader<unknown> {
  private readonly lines = new Map<string, TrackedLine[]>();
  private readonly reconciliations = new Map<string, string[]>();
  private readonly balances = new Map<string, Array<{ bankAccountId: string; cents: number; on: string; order: number }>>();
  private sequence = 0;

  constructor(private readonly store: ReconciliationRepository<unknown>) {}

  trackLine(scope: FinanceScope, line: Omit<TrackedLine, 'order'>): void {
    this.sequence += 1;
    const list = this.lines.get(scopeKey(scope)) ?? [];
    list.push({ ...line, id: lower(line.id), order: this.sequence });
    this.lines.set(scopeKey(scope), list);
  }

  trackReconciliation(scope: FinanceScope, transactionId: string, reconciliationId: string): void {
    const key = `${scopeKey(scope)}\u0000${lower(transactionId)}`;
    this.reconciliations.set(key, [...(this.reconciliations.get(key) ?? []), lower(reconciliationId)]);
  }

  putStatementBalance(scope: FinanceScope, bankAccountId: string, balance: { cents: number; on: string }): void {
    this.sequence += 1;
    const list = this.balances.get(scopeKey(scope)) ?? [];
    list.push({ bankAccountId: lower(bankAccountId), cents: balance.cents, on: balance.on, order: this.sequence });
    this.balances.set(scopeKey(scope), list);
  }

  private async views(tx: unknown, scope: FinanceScope): Promise<Array<ReconciliationLine & { order: number; balanceAfterCents: number | null }>> {
    const tracked = this.lines.get(scopeKey(scope)) ?? [];
    const byId = new Map(tracked.map((line) => [line.id, line]));
    const views = await this.store.lockTransactions(tx, scope, tracked.map((line) => line.id), { lock: false });
    return views.map((view) => {
      const line = byId.get(lower(view.id))!;
      return { ...view, source: line.source, order: line.order, balanceAfterCents: line.balanceAfterCents };
    });
  }

  async listLines(tx: unknown, scope: FinanceScope, filter: ReconciliationLineFilter): Promise<{ items: ReconciliationLine[]; total: number }> {
    const allowed = filter.bankAccountIds === 'all' ? 'all' : new Set(filter.bankAccountIds.map(lower));
    const all = (await this.views(tx, scope))
      .filter((line) => (allowed === 'all' || allowed.has(lower(line.bankAccountId)))
        && (!filter.status || line.status === filter.status)
        && (!filter.from || line.postedOn >= filter.from)
        && (!filter.to || line.postedOn <= filter.to))
      .sort((left, right) => (left.postedOn === right.postedOn ? right.order - left.order : left.postedOn < right.postedOn ? 1 : -1));
    return {
      items: all.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize).map(({ order: _order, balanceAfterCents: _balance, ...line }) => line),
      total: all.length,
    };
  }

  async trails(tx: unknown, scope: FinanceScope, transactionIds: readonly string[]): Promise<Map<string, ReconciliationRecord[]>> {
    const result = new Map<string, ReconciliationRecord[]>();
    for (const id of transactionIds) {
      const ids = [...(this.reconciliations.get(`${scopeKey(scope)}\u0000${lower(id)}`) ?? [])].reverse().slice(0, 10);
      const records: ReconciliationRecord[] = [];
      for (const reconciliationId of ids) {
        const record = await this.store.findReconciliation(tx, scope, reconciliationId);
        if (record) records.push(record);
      }
      if (records.length > 0) result.set(lower(id), records);
    }
    return result;
  }

  async pendingTotals(tx: unknown, scope: FinanceScope, bankAccountId: string): Promise<{ count: number; inCents: number; outCents: number }> {
    const pending = (await this.views(tx, scope)).filter((line) => lower(line.bankAccountId) === lower(bankAccountId) && line.status === 'pendente');
    return {
      count: pending.length,
      inCents: pending.filter((line) => line.amountCents > 0).reduce((sum, line) => sum + line.amountCents, 0),
      outCents: pending.filter((line) => line.amountCents < 0).reduce((sum, line) => sum - line.amountCents, 0),
    };
  }

  async latestStatementBalance(tx: unknown, scope: FinanceScope, bankAccountId: string): Promise<{ cents: number; on: string } | null> {
    const account = lower(bankAccountId);
    const candidates = [
      ...(this.balances.get(scopeKey(scope)) ?? []).filter((row) => row.bankAccountId === account),
      ...(await this.views(tx, scope)).filter((line) => lower(line.bankAccountId) === account && line.balanceAfterCents !== null)
        .map((line) => ({ cents: line.balanceAfterCents!, on: line.postedOn, order: line.order })),
    ].sort((left, right) => (left.on === right.on ? right.order - left.order : left.on < right.on ? 1 : -1));
    const latest = candidates[0];
    return latest ? { cents: latest.cents, on: latest.on } : null;
  }
}

export type InMemoryReconciliationApiBackend = ReconciliationApiBackend<unknown> & {
  readonly store: InMemoryReconciliationRepository;
  readonly reader: InMemoryReconciliationReader;
  /** Põe uma linha do extrato (pendente, salvo `status`); `balanceAfterCents` = saldo informado depois dela. */
  putTransaction(scope: FinanceScope, row: InMemoryBankTransaction, extra?: { balanceAfterCents?: number | null; source?: 'arquivo' | 'open_finance' }): string;
  /** Saldo do extrato informado na importação (como o LEDGERBAL do OFX). */
  putStatementBalance(scope: FinanceScope, bankAccountId: string, balance: { cents: number; on: string }): void;
};

/** App de teste: conciliação e leituras em memória sobre o MESMO razão e cadastros dos títulos (B5). */
export function inMemoryReconciliationApiBackend(options: { titles: FinanceTitlesBackend<unknown>; now?: () => Date }): InMemoryReconciliationApiBackend {
  const raw = new InMemoryReconciliationRepository({ ledger: options.titles.ledger, ...(options.now ? { now: options.now } : {}) });
  const reader = new InMemoryReconciliationReader(raw);
  // O repositório avisa o leitor de cada conciliação gravada (para a trilha por linha).
  const store = new Proxy(raw, {
    get(target, property, receiver) {
      if (property === 'insertReconciliation') {
        return async (...args: Parameters<InMemoryReconciliationRepository['insertReconciliation']>) => {
          await target.insertReconciliation(...args);
          const [, scope, row] = args;
          reader.trackReconciliation(scope, row.bankTransactionId, row.id);
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return {
    titles: options.titles,
    store,
    reader,
    cashFlow: new LedgerCashFlowRepository({ ledger: options.titles.ledger, setup: options.titles.setup }),
    putTransaction: (scope, row, extra = {}) => {
      const id = store.putTransaction(scope, row);
      reader.trackLine(scope, { id, source: extra.source ?? 'arquivo', balanceAfterCents: extra.balanceAfterCents ?? null });
      return id;
    },
    putStatementBalance: (scope, bankAccountId, balance) => reader.putStatementBalance(scope, bankAccountId, balance),
  };
}
