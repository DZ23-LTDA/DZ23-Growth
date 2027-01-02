import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { versionAfter, versionOf } from '../../database/row-version.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ApprovalPolicy } from './approval-policy.js';
import type { BatchPaymentMethod } from './payment-target.js';

/**
 * F3-E8: repositório do pagamento em lote (migração 20261203001400): lotes, itens, aprovações (só
 * inserção) e alçadas. Roda na transação de quem chama (já no escopo da empresa: `withTenantScope`); toda
 * leitura filtra pela empresa e o RLS confere de novo. O banco repete as regras do serviço (gatilhos): a
 * parcela num item ativo só, quem montou não aprova, aprovação só da revisão e do hash atuais, lote só
 * aprovado/enviado com a alçada, item só vai ao parceiro com o lote enviado.
 *
 * TRAVA POR PAGAMENTO (obrigação 1 do ledger): `claimItem` é um compare-and-set num comando só — o item
 * passa a 'enviando' (com `attempted_at`) se estiver 'pendente', ou se estiver 'enviando' parado há mais
 * de 2 min e ainda SEM id do parceiro. Quem não pega a trava não chama o parceiro. O id do parceiro é
 * gravado (uma vez) assim que ele responde, antes de qualquer nova tentativa.
 */
export const BATCH_STATUSES = ['rascunho', 'aguardando_aprovacao', 'aprovado', 'enviado', 'concluido', 'parcial', 'recusado', 'cancelado', 'interrompido'] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];
export const BATCH_ITEM_STATUSES = ['pendente', 'enviando', 'agendado', 'pago', 'falhou', 'cancelado', 'verificar'] as const;
export type BatchItemStatus = (typeof BATCH_ITEM_STATUSES)[number];

export interface BatchRow {
  id: string;
  number: number;
  bankAccountId: string;
  scheduledFor: string;
  status: BatchStatus;
  description: string | null;
  totalCents: number;
  itemsCount: number;
  itemsHash: string;
  revision: number;
  requiredApprovals: number;
  provider: string | null;
  itemsUpdatedBy: string;
  attentionReason: string | null;
  idempotencyKey: string;
  submittedAt: string | null;
  submittedBy: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  sentBy: string | null;
  finishedAt: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface BatchItemRow {
  id: string;
  batchId: string;
  line: number;
  installmentId: string;
  amountCents: number;
  method: BatchPaymentMethod;
  target: string;
  status: BatchItemStatus;
  active: boolean;
  provider: string | null;
  providerPaymentId: string | null;
  failureReason: string | null;
  attemptedAt: string | null;
  settlementId: string | null;
  /** F3-FIX16: trilha do cancelamento do item (quem, quando, motivo) — só no item cancelado pelo "Cancelar pagamento". */
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

/**
 * F3-FIX6: item travado para o envio. `firstAttempt` vem da linha LIDA SOB TRAVA na mesma transação do
 * compare-and-set: `true` só se ela estava 'pendente' sem `attempted_at` (item nunca tentado; 'pendente' nunca volta
 * depois de uma tentativa). O adaptador do parceiro pula a busca do pagamento só nesse caso.
 */
export type ClaimedBatchItem = BatchItemRow & { firstAttempt: boolean };

export interface ApprovalRow {
  batchId: string;
  revision: number;
  approverId: string;
  decision: 'aprovado' | 'recusado';
  reason: string | null;
  itemsHash: string;
  decidedAt: string;
}

export interface StoredApprovalPolicy extends ApprovalPolicy {
  id: string;
}

/** FIX-REV-E: a versão do conjunto de faixas (são trocadas todas juntas). `changedBy`: quem gravou as que valem. */
export interface ApprovalPoliciesVersion { version: string; changedBy: string | null }
/** Empresa que nunca gravou faixa (vale o padrão do DZ23). */
export const NO_POLICIES_VERSION = '1970-01-01T00:00:00.000000Z';

export interface NewBatch {
  id: string;
  bankAccountId: string;
  scheduledFor: string;
  description: string | null;
  totalCents: number;
  itemsCount: number;
  itemsHash: string;
  requiredApprovals: number;
  idempotencyKey: string;
  createdBy: string;
}

export interface NewBatchItem {
  id: string;
  batchId: string;
  line: number;
  installmentId: string;
  amountCents: number;
  method: BatchPaymentMethod;
  target: string;
  createdBy: string;
}

export type BatchPatch = Partial<Pick<BatchRow, 'status' | 'scheduledFor' | 'totalCents' | 'itemsCount' | 'itemsHash' | 'revision' | 'requiredApprovals'
  | 'provider' | 'itemsUpdatedBy' | 'attentionReason' | 'submittedAt' | 'submittedBy' | 'approvedAt' | 'sentAt' | 'sentBy' | 'finishedAt'
  | 'cancelledAt' | 'cancelledBy' | 'cancelReason'>> & { updatedBy: string };

export type ItemPatch = Partial<Pick<BatchItemRow, 'status' | 'active' | 'provider' | 'providerPaymentId' | 'failureReason' | 'attemptedAt' | 'settlementId'
  | 'cancelledAt' | 'cancelledBy' | 'cancelReason'>> & { updatedBy: string };

export interface BatchListFilter {
  status?: BatchStatus;
  /** Escopo de conta do perfil: só lotes destas contas. */
  bankAccountIds: 'all' | readonly string[];
  page: number;
  pageSize: number;
}

export type BatchRepositoryErrorCode = 'installment_conflict' | 'approval_duplicate' | 'batch_key_conflict';

export class BatchRepositoryError extends Error {
  constructor(readonly code: BatchRepositoryErrorCode, readonly installmentIds: string[] = []) {
    super(code);
    this.name = 'BatchRepositoryError';
  }
}

export interface PaymentBatchesRepository<Tx = unknown> {
  insertBatch(tx: Tx, scope: FinanceScope, batch: NewBatch): Promise<BatchRow>;
  /** Parcela já num item ativo → BatchRepositoryError('installment_conflict'). */
  insertItems(tx: Tx, scope: FinanceScope, items: NewBatchItem[]): Promise<void>;
  findBatch(tx: Tx, scope: FinanceScope, id: string, options?: { lock?: boolean }): Promise<BatchRow | null>;
  findBatchByKey(tx: Tx, scope: FinanceScope, createdBy: string, key: string): Promise<BatchRow | null>;
  listBatches(tx: Tx, scope: FinanceScope, filter: BatchListFilter): Promise<{ items: BatchRow[]; total: number }>;
  listItems(tx: Tx, scope: FinanceScope, batchId: string): Promise<BatchItemRow[]>;
  updateBatch(tx: Tx, scope: FinanceScope, id: string, patch: BatchPatch): Promise<BatchRow>;
  /** `guard.statuses`: só muda se o item estiver numa delas (senão `null`). */
  updateItem(tx: Tx, scope: FinanceScope, id: string, patch: ItemPatch, guard?: { statuses?: readonly BatchItemStatus[] }): Promise<BatchItemRow | null>;
  /** Trava do pagamento: 'pendente' (ou 'enviando' parado antes de `staleBefore`, sem id do parceiro) → 'enviando'. */
  claimItem(tx: Tx, scope: FinanceScope, id: string, input: { now: Date; staleBefore: Date; provider: string; actorId: string }): Promise<ClaimedBatchItem | null>;
  /** Itens ATIVOS destas parcelas (em qualquer lote da empresa). */
  activeItemsFor(tx: Tx, scope: FinanceScope, installmentIds: readonly string[]): Promise<BatchItemRow[]>;
  /** Sem trava: diz de que lote é o pagamento. Quem vai gravar trava o LOTE e relê o item com `lock` (ordem lote → item). */
  findItemByProviderPayment(tx: Tx, scope: FinanceScope, providerPaymentId: string, options?: { lock?: boolean }): Promise<BatchItemRow | null>;
  /**
   * F3-FIX3 (E8): itens 'agendado' com id do parceiro cujo lote tem data de pagamento até `dueBy` (o parceiro
   * já pode ter executado): os mais antigos primeiro (por `updated_at`), no máximo `limit`.
   */
  listScheduledItems(tx: Tx, scope: FinanceScope, input: { dueBy: string; limit: number }): Promise<BatchItemRow[]>;
  insertApproval(tx: Tx, scope: FinanceScope, row: Omit<ApprovalRow, 'decidedAt'>): Promise<void>;
  listApprovals(tx: Tx, scope: FinanceScope, batchId: string): Promise<ApprovalRow[]>;
  /** As aprovações e os itens de vários lotes numa consulta só (as listas não consultam lote a lote). */
  listApprovalsOf(tx: Tx, scope: FinanceScope, batchIds: readonly string[]): Promise<ApprovalRow[]>;
  listItemsOf(tx: Tx, scope: FinanceScope, batchIds: readonly string[]): Promise<BatchItemRow[]>;
  listPolicies(tx: Tx, scope: FinanceScope): Promise<StoredApprovalPolicy[]>;
  /** Uma troca de cada vez por empresa: não há linha para travar quando ainda não existe faixa. Vale até o fim da transação. */
  lockPolicies(tx: Tx, scope: FinanceScope): Promise<void>;
  policiesVersion(tx: Tx, scope: FinanceScope): Promise<ApprovalPoliciesVersion>;
  replacePolicies(tx: Tx, scope: FinanceScope, policies: readonly ApprovalPolicy[], actorId: string): Promise<StoredApprovalPolicy[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isBatchUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const lower = (value: string) => value.toLowerCase();
const uuidList = (ids: readonly string[]) => sql`pg_catalog.string_to_array(${[...new Set(ids.filter(isBatchUuid).map(lower))].join(',')}, ',')::uuid[]`;

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste)
 * ---------------------------------------------------------------------------------------------- */

const key = (scope: FinanceScope, id: string) => `${scope.tenantId}\u0000${scope.companyId}\u0000${lower(id)}`;

/** Mesmas regras do banco (as que o serviço não confere antes): ativo único, aprovação única, trava. */
export class InMemoryPaymentBatchesRepository implements PaymentBatchesRepository<unknown> {
  private readonly batches = new Map<string, BatchRow & { scope: FinanceScope }>();
  private readonly items = new Map<string, BatchItemRow & { scope: FinanceScope }>();
  private readonly approvals: Array<ApprovalRow & { scope: FinanceScope }> = [];
  private readonly policies = new Map<string, Array<StoredApprovalPolicy & { active: boolean }>>();
  private readonly policyVersions = new Map<string, ApprovalPoliciesVersion>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private same(scope: FinanceScope, row: { scope: FinanceScope }): boolean {
    return row.scope.tenantId === scope.tenantId && row.scope.companyId === scope.companyId;
  }

  async insertBatch(_tx: unknown, scope: FinanceScope, batch: NewBatch): Promise<BatchRow> {
    if ([...this.batches.values()].some((row) => this.same(scope, row) && row.createdBy === batch.createdBy && row.idempotencyKey === batch.idempotencyKey)) {
      throw new BatchRepositoryError('batch_key_conflict');
    }
    const number = Math.max(0, ...[...this.batches.values()].filter((row) => this.same(scope, row)).map((row) => row.number)) + 1;
    const at = this.now().toISOString();
    const row: BatchRow & { scope: FinanceScope } = {
      scope, id: lower(batch.id), number, bankAccountId: lower(batch.bankAccountId), scheduledFor: batch.scheduledFor, status: 'rascunho',
      description: batch.description, totalCents: batch.totalCents, itemsCount: batch.itemsCount, itemsHash: batch.itemsHash, revision: 1,
      requiredApprovals: batch.requiredApprovals, provider: null, itemsUpdatedBy: batch.createdBy, attentionReason: null, idempotencyKey: batch.idempotencyKey,
      submittedAt: null, submittedBy: null, approvedAt: null, sentAt: null, sentBy: null, finishedAt: null, cancelledAt: null, cancelledBy: null,
      cancelReason: null, createdAt: at, updatedAt: at, createdBy: batch.createdBy, updatedBy: null,
    };
    this.batches.set(key(scope, row.id), row);
    return strip(row);
  }

  async insertItems(_tx: unknown, scope: FinanceScope, items: NewBatchItem[]): Promise<void> {
    const conflicts = items.filter((item) => [...this.items.values()].some((row) => this.same(scope, row) && row.active && row.installmentId === lower(item.installmentId)));
    if (conflicts.length > 0) throw new BatchRepositoryError('installment_conflict', conflicts.map((item) => lower(item.installmentId)));
    const at = this.now().toISOString();
    for (const item of items) {
      this.items.set(key(scope, item.id), {
        scope, id: lower(item.id), batchId: lower(item.batchId), line: item.line, installmentId: lower(item.installmentId), amountCents: item.amountCents,
        method: item.method, target: item.target, status: 'pendente', active: true, provider: null, providerPaymentId: null, failureReason: null,
        attemptedAt: null, settlementId: null, cancelledAt: null, cancelledBy: null, cancelReason: null, createdAt: at, updatedAt: at, createdBy: item.createdBy,
      });
    }
  }

  async findBatch(_tx: unknown, scope: FinanceScope, id: string): Promise<BatchRow | null> {
    const row = isBatchUuid(id) ? this.batches.get(key(scope, id)) : undefined;
    return row ? strip(row) : null;
  }

  async findBatchByKey(_tx: unknown, scope: FinanceScope, createdBy: string, idempotencyKey: string): Promise<BatchRow | null> {
    const row = [...this.batches.values()].find((item) => this.same(scope, item) && item.createdBy === createdBy && item.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async listBatches(_tx: unknown, scope: FinanceScope, filter: BatchListFilter): Promise<{ items: BatchRow[]; total: number }> {
    const rows = [...this.batches.values()]
      .filter((row) => this.same(scope, row) && (!filter.status || row.status === filter.status)
        && (filter.bankAccountIds === 'all' || filter.bankAccountIds.map(lower).includes(row.bankAccountId)))
      .sort((left, right) => right.number - left.number);
    const start = (filter.page - 1) * filter.pageSize;
    return { items: rows.slice(start, start + filter.pageSize).map(strip), total: rows.length };
  }

  async listItems(_tx: unknown, scope: FinanceScope, batchId: string): Promise<BatchItemRow[]> {
    return [...this.items.values()].filter((row) => this.same(scope, row) && row.batchId === lower(batchId)).sort((left, right) => left.line - right.line).map(strip);
  }

  async updateBatch(_tx: unknown, scope: FinanceScope, id: string, patch: BatchPatch): Promise<BatchRow> {
    const row = this.batches.get(key(scope, id));
    if (!row) throw new Error('PAYMENT_BATCH_NOT_FOUND');
    Object.assign(row, definedOnly(patch), { updatedAt: this.now().toISOString() });
    return strip(row);
  }

  async updateItem(_tx: unknown, scope: FinanceScope, id: string, patch: ItemPatch, guard: { statuses?: readonly BatchItemStatus[] } = {}): Promise<BatchItemRow | null> {
    const row = this.items.get(key(scope, id));
    if (!row) return null;
    if (guard.statuses && !guard.statuses.includes(row.status)) return null;
    if (patch.providerPaymentId && [...this.items.values()].some((other) => other.id !== row.id && other.provider === (patch.provider ?? row.provider)
      && other.providerPaymentId === patch.providerPaymentId)) {
      throw new Error('fin_payment_batch_items_provider_payment_key');
    }
    const { updatedBy: _updatedBy, ...changes } = definedOnly(patch);
    Object.assign(row, changes, { updatedAt: this.now().toISOString() });
    return strip(row);
  }

  async claimItem(_tx: unknown, scope: FinanceScope, id: string, input: { now: Date; staleBefore: Date; provider: string; actorId: string }): Promise<ClaimedBatchItem | null> {
    const row = this.items.get(key(scope, id));
    if (!row || !row.active) return null;
    const free = row.status === 'pendente'
      || (row.status === 'enviando' && row.providerPaymentId === null && row.attemptedAt !== null && new Date(row.attemptedAt) < input.staleBefore);
    if (!free) return null;
    const firstAttempt = row.status === 'pendente' && row.attemptedAt === null;
    Object.assign(row, { status: 'enviando', attemptedAt: input.now.toISOString(), provider: row.provider ?? input.provider, updatedAt: this.now().toISOString() });
    return { ...strip(row), firstAttempt };
  }

  async activeItemsFor(_tx: unknown, scope: FinanceScope, installmentIds: readonly string[]): Promise<BatchItemRow[]> {
    const wanted = new Set(installmentIds.map(lower));
    return [...this.items.values()].filter((row) => this.same(scope, row) && row.active && wanted.has(row.installmentId)).map(strip);
  }

  async findItemByProviderPayment(_tx: unknown, scope: FinanceScope, providerPaymentId: string): Promise<BatchItemRow | null> {
    const row = [...this.items.values()].find((item) => this.same(scope, item) && item.providerPaymentId === providerPaymentId);
    return row ? strip(row) : null;
  }

  async listScheduledItems(_tx: unknown, scope: FinanceScope, input: { dueBy: string; limit: number }): Promise<BatchItemRow[]> {
    return [...this.items.values()]
      .filter((item) => this.same(scope, item) && item.status === 'agendado' && item.providerPaymentId !== null
        && (this.batches.get(key(scope, item.batchId))?.scheduledFor ?? '9999-12-31') <= input.dueBy)
      .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id))
      .slice(0, input.limit).map(strip);
  }

  async insertApproval(_tx: unknown, scope: FinanceScope, row: Omit<ApprovalRow, 'decidedAt'>): Promise<void> {
    if (this.approvals.some((item) => this.same(scope, item) && item.batchId === lower(row.batchId) && item.revision === row.revision && item.approverId === row.approverId)) {
      throw new BatchRepositoryError('approval_duplicate');
    }
    this.approvals.push({ ...row, batchId: lower(row.batchId), scope, decidedAt: this.now().toISOString() });
  }

  async listApprovals(_tx: unknown, scope: FinanceScope, batchId: string): Promise<ApprovalRow[]> {
    return this.approvals.filter((item) => this.same(scope, item) && item.batchId === lower(batchId)).map(strip);
  }

  async listApprovalsOf(tx: unknown, scope: FinanceScope, batchIds: readonly string[]): Promise<ApprovalRow[]> {
    return (await Promise.all([...new Set(batchIds)].map((id) => this.listApprovals(tx, scope, id)))).flat();
  }

  async listItemsOf(tx: unknown, scope: FinanceScope, batchIds: readonly string[]): Promise<BatchItemRow[]> {
    return (await Promise.all([...new Set(batchIds)].map((id) => this.listItems(tx, scope, id)))).flat();
  }

  async listPolicies(_tx: unknown, scope: FinanceScope): Promise<StoredApprovalPolicy[]> {
    return (this.policies.get(key(scope, '')) ?? []).filter((policy) => policy.active)
      .map(({ active: _active, ...policy }) => ({ ...policy })).sort((left, right) => left.minCents - right.minCents);
  }

  async lockPolicies(): Promise<void> {
    // A memória roda uma transação por vez.
  }

  async policiesVersion(_tx: unknown, scope: FinanceScope): Promise<ApprovalPoliciesVersion> {
    return this.policyVersions.get(key(scope, '')) ?? { version: NO_POLICIES_VERSION, changedBy: null };
  }

  async replacePolicies(_tx: unknown, scope: FinanceScope, policies: readonly ApprovalPolicy[], actorId: string): Promise<StoredApprovalPolicy[]> {
    const { version } = await this.policiesVersion(undefined, scope);
    this.policyVersions.set(key(scope, ''), { version: versionAfter(this.now().toISOString(), version), changedBy: actorId });
    const list = this.policies.get(key(scope, '')) ?? [];
    for (const policy of list) policy.active = false;
    list.push(...policies.map((policy) => ({ ...policy, id: randomUUID(), active: true })));
    this.policies.set(key(scope, ''), list);
    return this.listPolicies(undefined, scope);
  }

  /** Empresas com item (para achar o dono do pagamento sem sessão, como a função do banco). */
  scopes(): FinanceScope[] {
    const seen = new Map<string, FinanceScope>();
    for (const row of this.items.values()) seen.set(`${row.scope.tenantId}\u0000${row.scope.companyId}`, row.scope);
    return [...seen.values()];
  }

  /** Só para teste: estado cru de um item. */
  itemsOf(scope: FinanceScope): BatchItemRow[] {
    return [...this.items.values()].filter((row) => this.same(scope, row)).map(strip);
  }
}

function strip<T extends { scope?: FinanceScope }>(row: T): Omit<T, 'scope'> {
  const { scope: _scope, ...rest } = row;
  return structuredClone(rest);
}

function definedOnly<T extends object>(patch: T): T {
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as T;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };
export function pgErrorOf(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));

type BatchDbRow = {
  id: string; number: number; bank_account_id: string; scheduled_for: string; status: BatchStatus; description: string | null; total_cents: string;
  items_count: number; items_hash: string; revision: number; required_approvals: number; provider: string | null; items_updated_by: string;
  attention_reason: string | null; idempotency_key: string; submitted_at: Date | string | null; submitted_by: string | null; approved_at: Date | string | null;
  sent_at: Date | string | null; sent_by: string | null; finished_at: Date | string | null; cancelled_at: Date | string | null; cancelled_by: string | null;
  cancel_reason: string | null; created_at: Date | string; updated_at: Date | string; created_by: string; updated_by: string | null;
};

type ItemDbRow = {
  id: string; batch_id: string; line: number; installment_id: string; amount_cents: string; method: BatchPaymentMethod; target: string; status: BatchItemStatus;
  active: boolean; provider: string | null; provider_payment_id: string | null; failure_reason: string | null; attempted_at: Date | string | null;
  settlement_id: string | null; cancelled_at: Date | string | null; cancelled_by: string | null; cancel_reason: string | null;
  created_at: Date | string; updated_at: Date | string; created_by: string;
};

const BATCH_COLUMNS = sql.raw(`b.id::text AS id, b.number, b.bank_account_id::text AS bank_account_id, b.scheduled_for::text AS scheduled_for, b.status, b.description,
  b.total_cents::text AS total_cents, b.items_count, b.items_hash, b.revision, b.required_approvals, b.provider, b.items_updated_by, b.attention_reason,
  b.idempotency_key, b.submitted_at, b.submitted_by, b.approved_at, b.sent_at, b.sent_by, b.finished_at, b.cancelled_at, b.cancelled_by, b.cancel_reason,
  b.created_at, b.updated_at, b.created_by, b.updated_by`);
const ITEM_COLUMNS = sql.raw(`i.id::text AS id, i.batch_id::text AS batch_id, i.line, i.installment_id::text AS installment_id, i.amount_cents::text AS amount_cents,
  i.method, i.target, i.status, i.active, i.provider, i.provider_payment_id, i.failure_reason, i.attempted_at, i.settlement_id::text AS settlement_id,
  i.cancelled_at, i.cancelled_by, i.cancel_reason, i.created_at, i.updated_at, i.created_by`);

function toBatch(row: BatchDbRow): BatchRow {
  return {
    id: row.id, number: Number(row.number), bankAccountId: row.bank_account_id, scheduledFor: row.scheduled_for, status: row.status, description: row.description,
    totalCents: Number(row.total_cents), itemsCount: Number(row.items_count), itemsHash: row.items_hash, revision: Number(row.revision),
    requiredApprovals: Number(row.required_approvals), provider: row.provider, itemsUpdatedBy: row.items_updated_by, attentionReason: row.attention_reason,
    idempotencyKey: row.idempotency_key, submittedAt: isoOrNull(row.submitted_at), submittedBy: row.submitted_by, approvedAt: isoOrNull(row.approved_at),
    sentAt: isoOrNull(row.sent_at), sentBy: row.sent_by, finishedAt: isoOrNull(row.finished_at), cancelledAt: isoOrNull(row.cancelled_at),
    cancelledBy: row.cancelled_by, cancelReason: row.cancel_reason, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function toItem(row: ItemDbRow): BatchItemRow {
  return {
    id: row.id, batchId: row.batch_id, line: Number(row.line), installmentId: row.installment_id, amountCents: Number(row.amount_cents), method: row.method,
    target: row.target, status: row.status, active: row.active, provider: row.provider, providerPaymentId: row.provider_payment_id, failureReason: row.failure_reason,
    attemptedAt: isoOrNull(row.attempted_at), settlementId: row.settlement_id, cancelledAt: isoOrNull(row.cancelled_at), cancelledBy: row.cancelled_by,
    cancelReason: row.cancel_reason, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: row.created_by,
  };
}

const BATCH_PATCH_COLUMNS: Record<Exclude<keyof BatchPatch, 'updatedBy'>, string> = {
  status: 'status', scheduledFor: 'scheduled_for', totalCents: 'total_cents', itemsCount: 'items_count', itemsHash: 'items_hash', revision: 'revision',
  requiredApprovals: 'required_approvals', provider: 'provider', itemsUpdatedBy: 'items_updated_by', attentionReason: 'attention_reason',
  submittedAt: 'submitted_at', submittedBy: 'submitted_by', approvedAt: 'approved_at', sentAt: 'sent_at', sentBy: 'sent_by', finishedAt: 'finished_at',
  cancelledAt: 'cancelled_at', cancelledBy: 'cancelled_by', cancelReason: 'cancel_reason',
};
const ITEM_PATCH_COLUMNS: Record<Exclude<keyof ItemPatch, 'updatedBy'>, string> = {
  status: 'status', active: 'active', provider: 'provider', providerPaymentId: 'provider_payment_id', failureReason: 'failure_reason',
  attemptedAt: 'attempted_at', settlementId: 'settlement_id', cancelledAt: 'cancelled_at', cancelledBy: 'cancelled_by', cancelReason: 'cancel_reason',
};

/** Literal de array do Postgres só com valores simples (uuid, situação): nada que precise de aspas. */
function pgTextArray(values: readonly string[]): string {
  const safe = values.filter((value) => /^[A-Za-z0-9_-]{1,100}$/u.test(value));
  return `{${safe.join(',')}}`;
}

function setList(patch: Record<string, unknown>, columns: Record<string, string>): SQL {
  const parts: SQL[] = [];
  for (const [field, column] of Object.entries(columns)) {
    if (!(field in patch) || patch[field] === undefined) continue;
    parts.push(sql`${sql.raw(column)} = ${patch[field] as string | number | boolean | null}`);
  }
  parts.push(sql`updated_by = ${patch.updatedBy as string}`);
  return sql.join(parts, sql`, `);
}

export class DrizzlePaymentBatchesRepository implements PaymentBatchesRepository<DatabaseTransaction> {
  async insertBatch(tx: DatabaseTransaction, scope: FinanceScope, batch: NewBatch): Promise<BatchRow> {
    try {
      const rows = (await tx.transaction((inner) => inner.execute(sql`
        INSERT INTO public.fin_payment_batches AS b (id, tenant_id, company_id, number, bank_account_id, scheduled_for, description, total_cents, items_count,
                                                     items_hash, required_approvals, items_updated_by, idempotency_key, created_by)
        VALUES (${batch.id}::uuid, ${scope.tenantId}, ${scope.companyId}, 1, ${batch.bankAccountId}::uuid, ${batch.scheduledFor}::date, ${batch.description},
                ${batch.totalCents}, ${batch.itemsCount}, ${batch.itemsHash}, ${batch.requiredApprovals}, ${batch.createdBy}, ${batch.idempotencyKey}, ${batch.createdBy})
        RETURNING ${BATCH_COLUMNS}
      `))).rows as BatchDbRow[];
      return toBatch(rows[0]!);
    } catch (error) {
      const failure = pgErrorOf(error);
      if (failure?.code === '23505' && failure.constraint === 'fin_payment_batches_idempotency_key') throw new BatchRepositoryError('batch_key_conflict');
      throw error;
    }
  }

  async insertItems(tx: DatabaseTransaction, scope: FinanceScope, items: NewBatchItem[]): Promise<void> {
    if (items.length === 0) return;
    try {
      await tx.transaction(async (inner) => {
        for (const item of items) {
          await inner.execute(sql`
            INSERT INTO public.fin_payment_batch_items (id, tenant_id, company_id, batch_id, line, installment_id, amount_cents, method, target, created_by)
            VALUES (${item.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${item.batchId}::uuid, ${item.line}, ${item.installmentId}::uuid, ${item.amountCents},
                    ${item.method}, ${item.target}, ${item.createdBy})
          `);
        }
      });
    } catch (error) {
      const failure = pgErrorOf(error);
      if (failure?.code === '23505' && failure.constraint === 'fin_payment_batch_items_one_active_per_installment') {
        const conflicts = await this.activeItemsFor(tx, scope, items.map((item) => item.installmentId));
        throw new BatchRepositoryError('installment_conflict', conflicts.map((item) => item.installmentId));
      }
      throw error;
    }
  }

  async findBatch(tx: DatabaseTransaction, scope: FinanceScope, id: string, options: { lock?: boolean } = {}): Promise<BatchRow | null> {
    if (!isBatchUuid(id)) return null;
    const rows = (await tx.execute(sql`
      SELECT ${BATCH_COLUMNS} FROM public.fin_payment_batches AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.id = ${id}::uuid
       ${options.lock ? sql`FOR UPDATE` : sql``}
    `)).rows as BatchDbRow[];
    return rows[0] ? toBatch(rows[0]) : null;
  }

  async findBatchByKey(tx: DatabaseTransaction, scope: FinanceScope, createdBy: string, idempotencyKey: string): Promise<BatchRow | null> {
    const rows = (await tx.execute(sql`
      SELECT ${BATCH_COLUMNS} FROM public.fin_payment_batches AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.created_by = ${createdBy} AND b.idempotency_key = ${idempotencyKey}
    `)).rows as BatchDbRow[];
    return rows[0] ? toBatch(rows[0]) : null;
  }

  async listBatches(tx: DatabaseTransaction, scope: FinanceScope, filter: BatchListFilter): Promise<{ items: BatchRow[]; total: number }> {
    const where = sql.join([
      sql`b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId}`,
      ...(filter.status ? [sql`b.status = ${filter.status}`] : []),
      ...(filter.bankAccountIds === 'all' ? [] : [sql`b.bank_account_id::text = ANY (${pgTextArray(filter.bankAccountIds.map(lower))}::text[])`]),
    ], sql` AND `);
    const total = Number(((await tx.execute(sql`SELECT pg_catalog.count(*)::text AS total FROM public.fin_payment_batches AS b WHERE ${where}`)).rows[0] as { total: string }).total);
    const rows = (await tx.execute(sql`
      SELECT ${BATCH_COLUMNS} FROM public.fin_payment_batches AS b WHERE ${where}
       ORDER BY b.number DESC LIMIT ${filter.pageSize} OFFSET ${(filter.page - 1) * filter.pageSize}
    `)).rows as BatchDbRow[];
    return { items: rows.map(toBatch), total };
  }

  async listItems(tx: DatabaseTransaction, scope: FinanceScope, batchId: string): Promise<BatchItemRow[]> {
    return this.listItemsOf(tx, scope, [batchId]);
  }

  async listItemsOf(tx: DatabaseTransaction, scope: FinanceScope, batchIds: readonly string[]): Promise<BatchItemRow[]> {
    if (!batchIds.some(isBatchUuid)) return [];
    const rows = (await tx.execute(sql`
      SELECT ${ITEM_COLUMNS} FROM public.fin_payment_batch_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.batch_id = ANY (${uuidList(batchIds)}) ORDER BY i.batch_id, i.line
    `)).rows as ItemDbRow[];
    return rows.map(toItem);
  }

  async updateBatch(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: BatchPatch): Promise<BatchRow> {
    const rows = (await tx.execute(sql`
      UPDATE public.fin_payment_batches AS b SET ${setList(patch, BATCH_PATCH_COLUMNS)}
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.id = ${id}::uuid
       RETURNING ${BATCH_COLUMNS}
    `)).rows as BatchDbRow[];
    if (!rows[0]) throw new Error('PAYMENT_BATCH_NOT_FOUND');
    return toBatch(rows[0]);
  }

  async updateItem(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: ItemPatch, guard: { statuses?: readonly BatchItemStatus[] } = {}): Promise<BatchItemRow | null> {
    const statuses = guard.statuses ? sql` AND i.status = ANY (${pgTextArray(guard.statuses)}::text[])` : sql``;
    const rows = (await tx.execute(sql`
      UPDATE public.fin_payment_batch_items AS i SET ${setList(patch, ITEM_PATCH_COLUMNS)}
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ${id}::uuid${statuses}
       RETURNING ${ITEM_COLUMNS}
    `)).rows as ItemDbRow[];
    return rows[0] ? toItem(rows[0]) : null;
  }

  async claimItem(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { now: Date; staleBefore: Date; provider: string; actorId: string }): Promise<ClaimedBatchItem | null> {
    // F3-FIX6: a linha é lida SOB TRAVA antes do compare-and-set, na mesma transação, para saber se é a primeira
    // tentativa (o RETURNING do PostgreSQL 17 só vê os valores novos).
    const before = (await tx.execute(sql`
      SELECT i.status, i.attempted_at FROM public.fin_payment_batch_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ${id}::uuid
       FOR UPDATE
    `)).rows as Array<{ status: string; attempted_at: Date | string | null }>;
    if (!before[0]) return null;
    const firstAttempt = before[0].status === 'pendente' && before[0].attempted_at === null;
    // Compare-and-set num comando só: dois processos ao mesmo tempo → um pega, o outro recebe nada.
    const rows = (await tx.execute(sql`
      UPDATE public.fin_payment_batch_items AS i
         SET status = 'enviando', attempted_at = ${input.now.toISOString()}::timestamptz, provider = COALESCE(i.provider, ${input.provider}), updated_by = ${input.actorId}
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ${id}::uuid AND i.active
         AND (i.status = 'pendente'
              OR (i.status = 'enviando' AND i.provider_payment_id IS NULL AND i.attempted_at < ${input.staleBefore.toISOString()}::timestamptz))
       RETURNING ${ITEM_COLUMNS}
    `)).rows as ItemDbRow[];
    return rows[0] ? { ...toItem(rows[0]), firstAttempt } : null;
  }

  async activeItemsFor(tx: DatabaseTransaction, scope: FinanceScope, installmentIds: readonly string[]): Promise<BatchItemRow[]> {
    const ids = [...new Set(installmentIds.filter(isBatchUuid).map(lower))];
    if (ids.length === 0) return [];
    const rows = (await tx.execute(sql`
      SELECT ${ITEM_COLUMNS} FROM public.fin_payment_batch_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.active AND i.installment_id::text = ANY (${pgTextArray(ids)}::text[])
    `)).rows as ItemDbRow[];
    return rows.map(toItem);
  }

  async findItemByProviderPayment(tx: DatabaseTransaction, scope: FinanceScope, providerPaymentId: string, options: { lock?: boolean } = {}): Promise<BatchItemRow | null> {
    const rows = (await tx.execute(sql`
      SELECT ${ITEM_COLUMNS} FROM public.fin_payment_batch_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.provider_payment_id = ${providerPaymentId}
       LIMIT 1 ${options.lock ? sql`FOR UPDATE` : sql``}
    `)).rows as ItemDbRow[];
    return rows[0] ? toItem(rows[0]) : null;
  }

  async listScheduledItems(tx: DatabaseTransaction, scope: FinanceScope, input: { dueBy: string; limit: number }): Promise<BatchItemRow[]> {
    const rows = (await tx.execute(sql`
      SELECT ${ITEM_COLUMNS} FROM public.fin_payment_batch_items AS i
        JOIN public.fin_payment_batches AS b ON b.tenant_id = i.tenant_id AND b.company_id = i.company_id AND b.id = i.batch_id
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.status = 'agendado' AND i.provider_payment_id IS NOT NULL
         AND b.scheduled_for <= ${input.dueBy}::date
       ORDER BY i.updated_at, i.id
       LIMIT ${input.limit}
    `)).rows as ItemDbRow[];
    return rows.map(toItem);
  }

  async insertApproval(tx: DatabaseTransaction, scope: FinanceScope, row: Omit<ApprovalRow, 'decidedAt'>): Promise<void> {
    try {
      await tx.transaction((inner) => inner.execute(sql`
        INSERT INTO public.fin_payment_approvals (tenant_id, company_id, batch_id, revision, approver_id, decision, reason, items_hash)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${row.batchId}::uuid, ${row.revision}, ${row.approverId}, ${row.decision}, ${row.reason}, ${row.itemsHash})
      `));
    } catch (error) {
      const failure = pgErrorOf(error);
      if (failure?.code === '23505' && failure.constraint === 'fin_payment_approvals_pkey') throw new BatchRepositoryError('approval_duplicate');
      throw error;
    }
  }

  async listApprovals(tx: DatabaseTransaction, scope: FinanceScope, batchId: string): Promise<ApprovalRow[]> {
    return this.listApprovalsOf(tx, scope, [batchId]);
  }

  async listApprovalsOf(tx: DatabaseTransaction, scope: FinanceScope, batchIds: readonly string[]): Promise<ApprovalRow[]> {
    if (!batchIds.some(isBatchUuid)) return [];
    const rows = (await tx.execute(sql`
      SELECT a.batch_id::text AS batch_id, a.revision, a.approver_id, a.decision, a.reason, a.items_hash, a.decided_at
        FROM public.fin_payment_approvals AS a
       WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND a.batch_id = ANY (${uuidList(batchIds)})
       ORDER BY a.decided_at, a.approver_id
    `)).rows as Array<{ batch_id: string; revision: number; approver_id: string; decision: ApprovalRow['decision']; reason: string | null; items_hash: string; decided_at: Date | string }>;
    return rows.map((row) => ({ batchId: row.batch_id, revision: Number(row.revision), approverId: row.approver_id, decision: row.decision, reason: row.reason,
      itemsHash: row.items_hash, decidedAt: iso(row.decided_at) }));
  }

  async listPolicies(tx: DatabaseTransaction, scope: FinanceScope): Promise<StoredApprovalPolicy[]> {
    const rows = (await tx.execute(sql`
      SELECT p.id::text AS id, p.min_cents::text AS min_cents, p.max_cents::text AS max_cents, p.required_approvals
        FROM public.fin_approval_policies AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.active ORDER BY p.min_cents
    `)).rows as Array<{ id: string; min_cents: string; max_cents: string | null; required_approvals: number }>;
    return rows.map((row) => ({ id: row.id, minCents: Number(row.min_cents), maxCents: row.max_cents === null ? null : Number(row.max_cents),
      requiredApprovals: Number(row.required_approvals) }));
  }

  async lockPolicies(tx: DatabaseTransaction, scope: FinanceScope): Promise<void> {
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`fin_approval_policies|${scope.tenantId}|${scope.companyId}`}, 0))`);
  }

  async policiesVersion(tx: DatabaseTransaction, scope: FinanceScope): Promise<ApprovalPoliciesVersion> {
    const rows = (await tx.execute(sql`
      SELECT ${versionOf(sql.raw('p.updated_at'))} AS version, p.created_by
        FROM public.fin_approval_policies AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.active
       ORDER BY p.updated_at DESC, p.id LIMIT 1
    `)).rows as Array<{ version: string; created_by: string }>;
    return rows[0] ? { version: rows[0].version, changedBy: rows[0].created_by } : { version: NO_POLICIES_VERSION, changedBy: null };
  }

  async replacePolicies(tx: DatabaseTransaction, scope: FinanceScope, policies: readonly ApprovalPolicy[], actorId: string): Promise<StoredApprovalPolicy[]> {
    await tx.execute(sql`
      UPDATE public.fin_approval_policies AS p SET active = false, updated_by = ${actorId}
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.active
    `);
    for (const policy of policies) {
      await tx.execute(sql`
        INSERT INTO public.fin_approval_policies (id, tenant_id, company_id, min_cents, max_cents, required_approvals, created_by)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${policy.minCents}, ${policy.maxCents}, ${policy.requiredApprovals}, ${actorId})
      `);
    }
    return this.listPolicies(tx, scope);
  }
}

/** Empresa do pagamento pelo id do parceiro (rota do webhook, sem sessão): `find_batch_payment_owner` (SECURITY DEFINER). */
export async function findBatchPaymentOwner(database: DatabaseService, provider: string, providerPaymentId: string): Promise<FinanceScope | null> {
  const result = await database.withRlsContext({}, (tx) => tx.execute(sql`
    SELECT tenant_id, company_id FROM dz23_private.find_batch_payment_owner(${provider}, ${providerPaymentId})
  `));
  const row = result.rows[0] as { tenant_id: string; company_id: string } | undefined;
  return row ? { tenantId: row.tenant_id, companyId: row.company_id } : null;
}
