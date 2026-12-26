import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { NOTHING_SAVED, whoChanged } from '../../database/row-version.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { AutoAccountingEventSink } from '../../accounting-events/index.js';
import { FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { createPartnerPaymentProvider, PARTNER_ID } from '../partner/index.js';
import { ApprovalPolicyError, batchItemsHash, requiredApprovalsFor, validateApprovalPolicies } from './approval-policy.js';
import { BatchRepositoryError } from './batches.repository.js';
import { BATCH_PAYMENT_METHODS, checkPaymentTarget, isBoletoOverdue } from './payment-target.js';
import { leavingPort } from '../../security/leaving-port.js';

import type { AccountingEventSink } from '../../accounting-events/index.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { FinanceActor, FinancePartyReader } from '../../finance/ledger/ledger.service.js';
import type { DocumentAggregate, InstallmentRow } from '../../finance/ledger/ledger.types.js';
import type { FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { PaymentConnections } from '../payment-connections.js';
import type { PaymentWebhookEvent } from '../payment-provider.port.js';
import type { PartnerEnv, PartnerPaymentProvider, PartnerPaymentResult } from '../partner/index.js';
import type { ApprovalPolicy } from './approval-policy.js';
import type { ApprovalRow, BatchItemRow, BatchRow, BatchStatus, NewBatchItem, PaymentBatchesRepository, StoredApprovalPolicy } from './batches.repository.js';
import type { BatchPaymentMethod } from './payment-target.js';

/**
 * F3-E8: pagamento em lote com aprovação por alçada (regra 0.8: dinheiro nunca sai sem humano).
 *
 * CICLO: rascunho → (submit) aguardando_aprovacao → (approve × alçada) aprovado → (send) enviado →
 * concluido | parcial. Recusa → recusado; cancelar só antes do envio. `interrompido` = o parceiro deixou um
 * item num estado que PRECISA DE HUMANO (PAYMENT_CANCEL_UNCONFIRMED): o lote para e avisa.
 *
 * DUAS PESSOAS: quem montou o lote (ou mexeu nos itens da revisão atual) não aprova; a mesma pessoa não
 * aprova duas vezes; acima da alçada são 2 aprovações (padrão: até R$ 5.000,00 → 1). Toda mudança de item,
 * valor, alvo ou data sobe a REVISÃO e muda o hash: as aprovações anteriores deixam de valer. A aprovação
 * leva o hash que a pessoa viu — hash velho → 409. O banco repete essas regras (gatilhos da 001400).
 *
 * ENVIO (o parceiro fica FORA da transação, como na E1): tx1 confere aprovações, boleto vencido (exige nova
 * aprovação: 409 PAYMENT_BATCH_BOLETO_OVERDUE) e o título (aberto = valor aprovado); lote → 'enviado'.
 * Depois, item a item: TRAVA (compare-and-set 'pendente' → 'enviando' no banco: só um processo chama o
 * parceiro por item), `payBoleto`/`payPix` com `paymentId` = id do item (externalReference no Asaas), e o
 * id do parceiro gravado assim que ele responde — antes de qualquer nova tentativa. Resultado incerto
 * (prazo, fora do ar, resposta estranha) deixa o item 'enviando': depois de 2 min outro envio reconsulta o
 * parceiro pelo MESMO paymentId (que acha o pagamento já criado em vez de criar outro). Recusa clara do
 * parceiro → item 'falhou' e os outros seguem. PAYMENT_CANCEL_UNCONFIRMED → item 'verificar', lote
 * 'interrompido', envio para (os demais ficam pendentes) até alguém conferir no parceiro (`resolveItem`).
 * O parceiro nunca paga acima do aprovado (FIX1, no adaptador).
 *
 * EVENTOS `payment.*` (porta PaymentExecutionEventsPort da E5): `payment.executed` → baixa no razão com
 * `source: 'lote'`, `sourceRef` = id do parceiro (único: o mesmo evento não baixa duas vezes) e o valor
 * aprovado; `payment.failed` → item 'falhou' com o motivo. Item já pago que "falha" depois (estorno no
 * parceiro) só avisa: o estorno da baixa é humano.
 */

export type BatchAction = 'view' | 'create' | 'edit' | 'delete' | 'approve';

export interface BatchesContext {
  scope: FinanceScope;
  actorId: string;
  access: EffectiveAccess;
  /** Grava o evento na trilha da requisição, na transação de banco recebida (ou direto, em memória). */
  audit: (event: Omit<AuditEvent, 'scope'> & { scope?: AuditEvent['scope'] }, transaction: DatabaseTransaction | undefined) => Promise<void>;
}

export interface PaymentBatchesBackend<Tx = unknown> {
  readonly repository: PaymentBatchesRepository<Tx>;
  readonly ledger: FinanceLedgerRepository<Tx>;
  readonly setup: FinanceSetupRepository<Tx>;
  readonly parties: FinancePartyReader<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Empresa do pagamento pelo id do parceiro (webhook sem sessão). */
  ownerOfPayment(provider: string, providerPaymentId: string): Promise<FinanceScope | null>;
  /** F3-AE: log de eventos contábeis (padrão: Postgres na transação do banco, memória no app de teste). */
  events?: AccountingEventSink<Tx>;
}

/** Parceiro dos lotes (PAYMENT_BATCH_PROVIDER + conexão da empresa). Sem configuração → 503. */
export interface BatchPartnerResolver {
  resolve(scope: FinanceScope): Promise<{ key: `parceiro_${string}`; provider: PartnerPaymentProvider }>;
}

type AuditWriterFn = (event: Omit<AuditEvent, 'scope'>, transaction: DatabaseTransaction | undefined) => Promise<void>;

/** Trilha dos eventos que chegam sem pessoa (webhook): ator `sistema:lote`. */
export type SystemAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export const BATCH_SYSTEM_ACTOR = 'sistema:lote';
export const PARTNER_PROVIDER_KEY = `parceiro_${PARTNER_ID}` as const;
const STALE_SENDING_MS = 2 * 60_000;
const MAX_ITEMS = 500;
/** F3-FIX3: itens reconsultados por empresa e rodada (o resto fica para a próxima). */
const RECHECK_BATCH = 50;
/** F3-FIX5: lista com escopo de centro percorre os lotes em blocos (filtra antes de contar e paginar), até este teto. */
const SCOPED_SCAN_PAGE = 200;
const SCOPED_SCAN_MAX = 5_000;

/** F3-FIX3: resultado da reconsulta dos itens agendados (códigos de erro, nunca mensagens do parceiro). */
export type RecheckReport = { checked: number; paid: number; failed: number; errors: string[] };
const ID_INFO = { batch: 'dz23:fin-payment-batch:v1', item: 'dz23:fin-payment-batch-item:v1' } as const;

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  PAYMENT_BATCH_NOT_FOUND: { status: 404, message: 'Lote não encontrado nesta empresa.' },
  FINANCE_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela não encontrada nesta empresa (ou fora do escopo do seu perfil).' },
  PAYMENT_BATCH_ACCOUNT_INVALID: { status: 422, message: 'Conta de saída inválida, desativada ou fora do escopo do seu perfil. Escolha outra conta.' },
  PAYMENT_BATCH_INPUT_INVALID: { status: 422, message: 'Dados do lote inválidos.' },
  PAYMENT_BATCH_ITEMS_INVALID: { status: 422, message: 'Há itens com problema: confira a lista em details.items e corrija antes de seguir.' },
  PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE: { status: 409, message: 'Só parcela a pagar em aberto (ou paga em parte) de título ativo entra no lote.' },
  PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH: { status: 409, message: 'A parcela já está em outro lote vivo. Tire-a de lá (ou cancele aquele lote) antes.' },
  PAYMENT_BATCH_NOT_EDITABLE: { status: 409, message: 'Os itens só mudam antes do envio.' },
  PAYMENT_BATCH_NOT_SUBMITTABLE: { status: 409, message: 'Só lote em rascunho vai para aprovação.' },
  PAYMENT_BATCH_NOT_AWAITING_APPROVAL: { status: 409, message: 'Este lote não está aguardando aprovação.' },
  PAYMENT_APPROVER_IS_CREATOR: { status: 403, message: 'Quem montou ou alterou o lote não aprova. Peça a outra pessoa com permissão de aprovar.' },
  PAYMENT_APPROVAL_DUPLICATE: { status: 409, message: 'Você já decidiu sobre esta versão do lote. A próxima aprovação precisa ser de outra pessoa.' },
  PAYMENT_APPROVAL_STALE: { status: 409, message: 'O lote mudou depois que você o abriu. Recarregue, confira os itens e aprove de novo.' },
  PAYMENT_BATCH_NOT_APPROVED: { status: 409, message: 'O lote só é enviado depois de todas as aprovações da alçada.' },
  PAYMENT_BATCH_BOLETO_OVERDUE: { status: 409, message: 'Há boleto vencido no lote: o valor muda com juros e multa. Troque o boleto pelo atualizado (o lote volta para aprovação) antes de enviar.' },
  PAYMENT_BATCH_NEEDS_REVIEW: { status: 409, message: 'O lote está parado: há item que precisa ser conferido no parceiro. Resolva os itens "a conferir" antes de enviar de novo.' },
  PAYMENT_BATCH_NOT_CANCELLABLE: { status: 409, message: 'Lote já enviado não é cancelado aqui: cancele os pagamentos agendados no parceiro.' },
  PAYMENT_BATCH_ITEM_NOT_IN_REVIEW: { status: 409, message: 'Só item "a conferir" é resolvido à mão.' },
  PAYMENT_BATCH_ITEM_NOT_FOUND: { status: 404, message: 'Item não encontrado neste lote.' },
  // F3-FIX16 (A1): cancelar o pagamento agendado no parceiro.
  PAYMENT_BATCH_ITEM_NOT_CANCELLABLE: { status: 409, message: 'Só pagamento agendado no parceiro (ou item ainda não enviado de um lote já enviado) é cancelado aqui. Lote ainda não enviado: cancele o lote.' },
  PAYMENT_PARTNER_CANCEL_REFUSED: { status: 409, message: 'O parceiro não cancelou o pagamento. Nada mudou no DZ23.' },
  PAYMENT_PARTNER_CANCEL_UNCONFIRMED: { status: 502, message: 'O parceiro não confirmou o cancelamento. Nada mudou no DZ23: confira no painel do parceiro e tente de novo.' },
  PAYMENT_BATCH_ITEM_CHANGED: { status: 409, message: 'O item mudou enquanto o cancelamento era pedido (pago, falhou ou já cancelado). Recarregue o lote e confira.' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'Esta chave de idempotência já foi usada com outro lote. Gere uma chave nova.' },
  APPROVAL_POLICY_CHANGED: { status: 409, message: `As alçadas mudaram depois que você abriu a tela. ${NOTHING_SAVED}` },
  PAYMENT_BATCH_CONFLICT: { status: 409, message: 'O lote mudou ao mesmo tempo por outra pessoa. Recarregue e tente de novo.' },
} as const;

export type PaymentBatchErrorCode = keyof typeof ERRORS;

export class PaymentBatchError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: PaymentBatchErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'PaymentBatchError';
    this.statusCode = ERRORS[code].status;
  }
}

const fail = (code: PaymentBatchErrorCode, details?: Record<string, unknown>, message?: string) => new PaymentBatchError(code, message, details);

/* ------------------------------------------------------------------------------------------------
 * Vistas
 * ---------------------------------------------------------------------------------------------- */

export interface BatchItemView extends BatchItemRow {
  installmentNumber: number | null;
  dueDate: string | null;
  documentId: string | null;
  description: string | null;
  partyId: string | null;
  /** F3-FIX11: nome do fornecedor do título (null: título sem pessoa ou pessoa apagada). */
  partyName: string | null;
}

/** F3-FIX11: linha da lista com o andamento das aprovações da revisão atual. */
export type BatchListRow = BatchRow & { approvalsCount: number };

export interface BatchDetail {
  batch: BatchRow;
  items: BatchItemView[];
  /** Decisões da revisão atual (as antigas não contam mais). */
  approvals: ApprovalRow[];
  approvalsCount: number;
  /** Decisões de revisões anteriores (histórico: invalidadas por mudança no lote). */
  previousApprovals: ApprovalRow[];
}

export interface SendSummary {
  sent: number;
  scheduled: number;
  paid: number;
  failed: number;
  /** Itens que ficaram aguardando confirmação do parceiro (envie de novo depois de 2 min). */
  uncertain: number;
  /** Lote parado: precisa de humano. */
  attention: string | null;
}

export type ItemInput = { installmentId: string; method: BatchPaymentMethod; target: string };

/* ------------------------------------------------------------------------------------------------
 * Escopo do perfil (conta e centro de custo)
 * ---------------------------------------------------------------------------------------------- */

type ScopeList = 'all' | ReadonlySet<string>;
const lower = (value: string) => value.toLowerCase();

function scopesOf(access: EffectiveAccess | 'system'): { accounts: ScopeList; centers: ScopeList } {
  if (access === 'system' || access.isOwner === true) return { accounts: 'all', centers: 'all' };
  const list = (value: unknown): ScopeList => (value === 'all' ? 'all'
    : new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').map(lower) : []));
  return { accounts: list(access.scopes?.bankAccountIds), centers: list(access.scopes?.costCenterIds) };
}

const allows = (list: ScopeList, id: string | null) => list === 'all' || (id !== null && list.has(lower(id)));

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

type Payable = { installment: InstallmentRow; aggregate: DocumentAggregate };

export class PaymentBatchesService<Tx = unknown> {
  private readonly now: () => Date;
  /** F3-AE: onde a baixa do item e o `payment.batch.executed` gravam o evento contábil. */
  readonly accountingEvents: AccountingEventSink<Tx>;

  constructor(private readonly options: {
    backend: PaymentBatchesBackend<Tx>;
    partner: BatchPartnerResolver;
    systemAudit: SystemAuditWriter;
    now?: () => Date;
  }) {
    this.options = { ...options, partner: { resolve: async (scope) => { const { key, provider } = await options.partner.resolve(scope); return { key, provider: leavingPort('pagamento em lote', provider, ['verifyWebhook']) }; } } };
    this.now = options.now ?? (() => new Date());
    this.accountingEvents = options.backend.events ?? new AutoAccountingEventSink(this.now);
  }

  private get backend(): PaymentBatchesBackend<Tx> {
    return this.options.backend;
  }

  private get repo(): PaymentBatchesRepository<Tx> {
    return this.options.backend.repository;
  }

  /** F3-FUSO: fuso de negócio da empresa, na transação dada. */
  private zoneIn(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessTimeZoneOf(this.backend.setup, tx, scope);
  }

  /** F3-FUSO: "hoje" da empresa (fuso dela), numa transação própria. */
  private async today(scope: FinanceScope): Promise<string> {
    return businessToday(this.now(), await this.backend.transaction(scope, (tx) => this.zoneIn(tx, scope)));
  }

  /** F3-FUSO: "hoje" da empresa, na transação de quem chama. */
  private async todayIn(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessToday(this.now(), await this.zoneIn(tx, scope));
  }

  /* ------------------------------------------- leitura ---------------------------------------- */

  async list(context: BatchesContext, filter: { status?: BatchStatus; page: number; pageSize: number }): Promise<{
    items: BatchListRow[]; total: number; page: number; pageSize: number; partial: boolean; truncated: boolean;
  }> {
    const { accounts, centers } = scopesOf(context.access);
    return this.backend.transaction(context.scope, async (tx) => {
      const bankAccountIds = accounts === 'all' ? 'all' as const : [...accounts];
      // F3-FIX11: `approvalsCount` (aprovações válidas da revisão atual) em cada linha, como no detalhe.
      const counted = async (rows: readonly BatchRow[]): Promise<BatchListRow[]> => {
        const out: BatchListRow[] = [];
        for (const row of rows) out.push({ ...row, approvalsCount: await this.validApprovals(tx, context.scope, row) });
        return out;
      };
      if (centers === 'all') {
        const list = await this.repo.listBatches(tx, context.scope, { ...filter, bankAccountIds });
        return { ...list, items: await counted(list.items), page: filter.page, pageSize: filter.pageSize, partial: accounts !== 'all', truncated: false };
      }
      // F3-FIX5: com escopo de centro, filtra ANTES de contar e paginar (o total não revela lote fora do escopo e a
      // página vem cheia). As contas já são filtradas no banco.
      // F3-FIX7b (14): a varredura para em SCOPED_SCAN_MAX lotes; se parou com mais por ler, `truncated: true` (a tela
      // avisa "há mais lotes: filtre pela situação") em vez de cortar em silêncio — o `total` é só o que foi lido.
      const visible: BatchRow[] = [];
      let truncated = false;
      for (let page = 1; ; page += 1) {
        if ((page - 1) * SCOPED_SCAN_PAGE >= SCOPED_SCAN_MAX) {
          truncated = true;
          break;
        }
        const chunk = await this.repo.listBatches(tx, context.scope, { ...(filter.status ? { status: filter.status } : {}), page, pageSize: SCOPED_SCAN_PAGE, bankAccountIds });
        for (const batch of chunk.items) if (await this.centersVisible(tx, context, batch)) visible.push(batch);
        if (chunk.items.length < SCOPED_SCAN_PAGE || page * SCOPED_SCAN_PAGE >= chunk.total) break;
      }
      return { items: await counted(visible.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize)), total: visible.length, page: filter.page,
        pageSize: filter.pageSize, partial: true, truncated };
    });
  }

  async get(context: BatchesContext, id: string): Promise<BatchDetail> {
    return this.backend.transaction(context.scope, async (tx) => this.detail(tx, context.scope, await this.visibleBatch(tx, context, id)));
  }

  /* ------------------------------------------- montar ----------------------------------------- */

  async create(context: BatchesContext, input: { bankAccountId: string; scheduledFor: string; description?: string; items: ItemInput[]; idempotencyKey: string }): Promise<{ detail: BatchDetail; replayed: boolean }> {
    const key = requireKey(input.idempotencyKey);
    const today = await this.today(context.scope);
    const scheduledFor = this.requireDate(input.scheduledFor);
    const items = requireItems(input.items);
    const description = input.description === undefined || input.description === null ? null : requireText(input.description, 'Descrição', 250);
    return this.backend.transaction(context.scope, async (tx) => {
      // A chave primeiro: repetir o pedido devolve o lote já criado, mesmo no dia seguinte ou com a parcela já paga (FIX-REV-C 1B-7).
      const existing = await this.repo.findBatchByKey(tx, context.scope, context.actorId, key);
      if (existing) return this.replay(tx, context, existing, await this.requestHash(tx, context, existing, { bankAccountId: input.bankAccountId, scheduledFor, items }));
      this.requireScheduledFor(scheduledFor, today);
      const account = await this.usableAccount(tx, context, input.bankAccountId);
      const prepared = await this.prepareItems(tx, context, items, scheduledFor);
      const draft = prepared.map((item, index) => ({ ...item, line: index + 1 }));
      const totalCents = draft.reduce((sum, item) => sum + item.amountCents, 0);
      const itemsHash = batchItemsHash({ bankAccountId: account, scheduledFor, items: draft });
      const batchId = deterministicUuid(ID_INFO.batch, [context.scope.tenantId, context.scope.companyId, context.actorId, key]);
      const policies = await this.repo.listPolicies(tx, context.scope);
      let batch: BatchRow;
      try {
        batch = await this.repo.insertBatch(tx, context.scope, { id: batchId, bankAccountId: account, scheduledFor, description, totalCents,
          itemsCount: draft.length, itemsHash, requiredApprovals: requiredApprovalsFor(totalCents, policies), idempotencyKey: key, createdBy: context.actorId });
      } catch (error) {
        if (error instanceof BatchRepositoryError && error.code === 'batch_key_conflict') {
          const winner = await this.repo.findBatchByKey(tx, context.scope, context.actorId, key);
          if (winner) return this.replay(tx, context, winner, itemsHash);
        }
        throw error;
      }
      await this.insertItems(tx, context.scope, draft.map((item) => this.newItem(batch.id, item, context.actorId)));
      await this.audit(context, tx, { action: 'payment.batch.create', resource: 'fin_payment_batches', recordId: batch.id,
        summary: `Lote de pagamento nº ${batch.number} montado (${draft.length} itens)`,
        after: { number: batch.number, bankAccountId: account, scheduledFor, totalCents, itemsHash, requiredApprovals: batch.requiredApprovals,
          items: draft.map(auditItem) } });
      return { detail: await this.detail(tx, context.scope, batch), replayed: false };
    });
  }

  /** Troca a lista de itens (e, se vier, a data): nova revisão, novo hash, aprovações anteriores sem valor. */
  async editItems(context: BatchesContext, id: string, input: { items: ItemInput[]; scheduledFor?: string }): Promise<BatchDetail> {
    const items = requireItems(input.items);
    return this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      if (!['rascunho', 'aguardando_aprovacao', 'aprovado'].includes(batch.status)) throw fail('PAYMENT_BATCH_NOT_EDITABLE');
      const scheduledFor = input.scheduledFor === undefined ? batch.scheduledFor : this.requireScheduledFor(input.scheduledFor, await this.todayIn(tx, context.scope));
      const current = (await this.repo.listItems(tx, context.scope, batch.id)).filter((item) => item.active);
      const prepared = await this.prepareItems(tx, context, items, scheduledFor, batch.id);
      const sameAs = (row: BatchItemRow, item: (typeof prepared)[number]) => row.installmentId === item.installmentId && row.method === item.method
        && row.target === item.target && row.amountCents === item.amountCents;
      const kept = current.filter((row) => prepared.some((item) => sameAs(row, item)));
      const removed = current.filter((row) => !kept.includes(row));
      const added = prepared.filter((item) => !kept.some((row) => sameAs(row, item)));
      // Linhas novas continuam depois da maior já usada (as removidas ficam no histórico do lote).
      let nextLine = Math.max(0, ...(await this.repo.listItems(tx, context.scope, batch.id)).map((row) => row.line)) + 1;
      const addedWithLines = added.map((item) => ({ ...item, line: nextLine++ }));
      const draft = [...kept.map((row) => ({ line: row.line, installmentId: row.installmentId, amountCents: row.amountCents, method: row.method, target: row.target })),
        ...addedWithLines];
      const itemsHash = batchItemsHash({ bankAccountId: batch.bankAccountId, scheduledFor, items: draft });
      if (itemsHash === batch.itemsHash) return this.detail(tx, context.scope, batch);

      for (const row of removed) {
        await this.repo.updateItem(tx, context.scope, row.id, { status: 'cancelado', active: false, updatedBy: context.actorId });
      }
      await this.insertItems(tx, context.scope, addedWithLines.map((item) => this.newItem(batch.id, item, context.actorId)));
      const totalCents = draft.reduce((sum, item) => sum + item.amountCents, 0);
      const policies = await this.repo.listPolicies(tx, context.scope);
      const updated = await this.repo.updateBatch(tx, context.scope, batch.id, {
        scheduledFor, totalCents, itemsCount: draft.length, itemsHash, revision: batch.revision + 1, itemsUpdatedBy: context.actorId,
        requiredApprovals: requiredApprovalsFor(totalCents, policies),
        ...(batch.status === 'rascunho' ? {} : { status: 'aguardando_aprovacao' as const, approvedAt: null }),
        updatedBy: context.actorId,
      });
      await this.audit(context, tx, { action: 'payment.batch.edit', resource: 'fin_payment_batches', recordId: batch.id,
        summary: `Lote nº ${batch.number} alterado: as aprovações anteriores deixaram de valer`,
        before: { revision: batch.revision, itemsHash: batch.itemsHash, totalCents: batch.totalCents, status: batch.status },
        after: { revision: updated.revision, itemsHash, totalCents, status: updated.status, scheduledFor, removed: removed.map(auditItem), added: added.map(auditItem) } });
      return this.detail(tx, context.scope, updated);
    });
  }

  async submit(context: BatchesContext, id: string): Promise<BatchDetail> {
    return this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      if (batch.status !== 'rascunho') throw fail('PAYMENT_BATCH_NOT_SUBMITTABLE');
      const policies = await this.repo.listPolicies(tx, context.scope);
      const updated = await this.repo.updateBatch(tx, context.scope, batch.id, { status: 'aguardando_aprovacao', submittedAt: this.now().toISOString(),
        submittedBy: context.actorId, requiredApprovals: requiredApprovalsFor(batch.totalCents, policies), updatedBy: context.actorId });
      await this.audit(context, tx, { action: 'payment.batch.submit', resource: 'fin_payment_batches', recordId: batch.id,
        summary: `Lote nº ${batch.number} enviado para aprovação (${updated.requiredApprovals} aprovação(ões))`,
        after: { status: updated.status, requiredApprovals: updated.requiredApprovals, itemsHash: updated.itemsHash, revision: updated.revision } });
      return this.detail(tx, context.scope, updated);
    });
  }

  /* ------------------------------------------- decidir ---------------------------------------- */

  async approve(context: BatchesContext, id: string, input: { itemsHash: string; reason?: string }): Promise<BatchDetail> {
    return this.decide(context, id, 'aprovado', input);
  }

  async reject(context: BatchesContext, id: string, input: { reason: string; itemsHash?: string }): Promise<BatchDetail> {
    return this.decide(context, id, 'recusado', input);
  }

  private async decide(context: BatchesContext, id: string, decision: 'aprovado' | 'recusado', input: { itemsHash?: string; reason?: string }): Promise<BatchDetail> {
    const reason = decision === 'recusado' ? requireText(input.reason, 'Motivo da recusa', 500)
      : (input.reason === undefined ? null : requireText(input.reason, 'Observação', 500));
    return this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      if (batch.status !== 'aguardando_aprovacao') throw fail('PAYMENT_BATCH_NOT_AWAITING_APPROVAL');
      if (decision === 'aprovado' && input.itemsHash !== batch.itemsHash) throw fail('PAYMENT_APPROVAL_STALE');
      if (input.itemsHash !== undefined && input.itemsHash !== batch.itemsHash) throw fail('PAYMENT_APPROVAL_STALE');
      if (context.actorId === batch.createdBy || context.actorId === batch.itemsUpdatedBy) throw fail('PAYMENT_APPROVER_IS_CREATOR');
      const decided = (await this.repo.listApprovals(tx, context.scope, batch.id)).filter((row) => row.revision === batch.revision);
      if (decided.some((row) => row.approverId === context.actorId)) throw fail('PAYMENT_APPROVAL_DUPLICATE');
      try {
        await this.repo.insertApproval(tx, context.scope, { batchId: batch.id, revision: batch.revision, approverId: context.actorId, decision, reason, itemsHash: batch.itemsHash });
      } catch (error) {
        if (error instanceof BatchRepositoryError && error.code === 'approval_duplicate') throw fail('PAYMENT_APPROVAL_DUPLICATE');
        throw error;
      }
      let updated = batch;
      if (decision === 'recusado') {
        updated = await this.repo.updateBatch(tx, context.scope, batch.id, { status: 'recusado', updatedBy: context.actorId });
        await this.releaseItems(tx, context.scope, batch.id, context.actorId);
      } else {
        const valid = await this.validApprovals(tx, context.scope, batch);
        if (valid >= batch.requiredApprovals) {
          updated = await this.repo.updateBatch(tx, context.scope, batch.id, { status: 'aprovado', approvedAt: this.now().toISOString(), updatedBy: context.actorId });
        }
      }
      await this.audit(context, tx, { action: decision === 'aprovado' ? 'payment.batch.approve' : 'payment.batch.reject', resource: 'fin_payment_batches', recordId: batch.id,
        summary: decision === 'aprovado' ? `Lote nº ${batch.number} aprovado por ${context.actorId}` : `Lote nº ${batch.number} recusado: ${reason}`.slice(0, 500),
        after: { decision, revision: batch.revision, itemsHash: batch.itemsHash, status: updated.status, reason } });
      return this.detail(tx, context.scope, updated);
    });
  }

  async cancel(context: BatchesContext, id: string, input: { reason: string }): Promise<BatchDetail> {
    const reason = requireText(input.reason, 'Motivo', 500);
    return this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      if (!['rascunho', 'aguardando_aprovacao', 'aprovado'].includes(batch.status)) throw fail('PAYMENT_BATCH_NOT_CANCELLABLE');
      const updated = await this.repo.updateBatch(tx, context.scope, batch.id, { status: 'cancelado', cancelledAt: this.now().toISOString(),
        cancelledBy: context.actorId, cancelReason: reason, updatedBy: context.actorId });
      await this.releaseItems(tx, context.scope, batch.id, context.actorId);
      await this.audit(context, tx, { action: 'payment.batch.cancel', resource: 'fin_payment_batches', recordId: batch.id,
        summary: `Lote nº ${batch.number} cancelado: ${reason}`.slice(0, 500), before: { status: batch.status }, after: { status: 'cancelado', reason } });
      return this.detail(tx, context.scope, updated);
    });
  }

  /* ------------------------------------------- enviar ----------------------------------------- */

  async send(context: BatchesContext, id: string): Promise<{ detail: BatchDetail; summary: SendSummary }> {
    const partner = await this.options.partner.resolve(context.scope);
    const timeZone = await this.backend.transaction(context.scope, (tx) => this.zoneIn(tx, context.scope));
    const today = businessToday(this.now(), timeZone);
    const prepared = await this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      if (batch.status === 'interrompido') throw fail('PAYMENT_BATCH_NEEDS_REVIEW');
      if (batch.status !== 'aprovado' && batch.status !== 'enviado') throw fail('PAYMENT_BATCH_NOT_APPROVED');
      await this.usableAccount(tx, context, batch.bankAccountId);
      const payOn = batch.scheduledFor > today ? batch.scheduledFor : today;
      const items = await this.repo.listItems(tx, context.scope, batch.id);
      const pending = items.filter((item) => item.status === 'pendente');
      if (batch.status === 'aprovado') {
        if ((await this.validApprovals(tx, context.scope, batch)) < batch.requiredApprovals) throw fail('PAYMENT_BATCH_NOT_APPROVED');
        const overdue = pending.filter((item) => item.method === 'boleto' && isBoletoOverdue(item.target, payOn));
        if (overdue.length > 0) throw fail('PAYMENT_BATCH_BOLETO_OVERDUE', { lines: overdue.map((item) => item.line) });
      }
      const payables = await this.payables(tx, context.scope, pending.map((item) => item.installmentId), { lock: true });
      for (const item of pending) {
        const payable = payables.get(item.installmentId);
        const open = payable && payable.aggregate.document.status === 'ativo' && ['aberta', 'parcial'].includes(payable.installment.status)
          ? payable.installment.amountCents - payable.installment.paidCents : null;
        const reason = open !== item.amountCents
          ? 'O título mudou depois da aprovação (pago, cancelado ou com outro valor). Nada foi enviado; monte outro lote para ele.'
          : item.method === 'boleto' && isBoletoOverdue(item.target, payOn)
            ? 'Boleto vencido antes do envio: o valor muda com juros e multa. Nada foi enviado; monte outro lote com o boleto atualizado.' : null;
        if (reason) await this.failItem(tx, context.scope, batch, item, reason, context.actorId, (event) => this.audit(context, tx, event));
      }
      let current = batch;
      if (batch.status === 'aprovado') {
        current = await this.repo.updateBatch(tx, context.scope, batch.id, { status: 'enviado', sentAt: this.now().toISOString(), sentBy: context.actorId,
          provider: partner.key, updatedBy: context.actorId });
        await this.audit(context, tx, { action: 'payment.batch.send', resource: 'fin_payment_batches', recordId: batch.id,
          summary: `Lote nº ${batch.number} enviado ao parceiro (${pending.length} itens)`,
          after: { status: 'enviado', provider: partner.key, payOn, revision: batch.revision, itemsHash: batch.itemsHash } });
      }
      const descriptions = new Map<string, string>();
      for (const [installmentId, payable] of payables) descriptions.set(installmentId, payable.aggregate.document.description);
      return { batch: current, payOn, descriptions };
    });

    const summary: SendSummary = { sent: 0, scheduled: 0, paid: 0, failed: 0, uncertain: 0, attention: null };
    const staleBefore = new Date(this.now().getTime() - STALE_SENDING_MS);
    const candidates = (await this.backend.transaction(context.scope, (tx) => this.repo.listItems(tx, context.scope, prepared.batch.id)))
      .filter((item) => item.active && (item.status === 'pendente'
        || (item.status === 'enviando' && item.providerPaymentId === null && item.attemptedAt !== null && new Date(item.attemptedAt) < staleBefore)));

    for (const candidate of candidates) {
      // TRAVA por item (paymentId): só quem pega o compare-and-set chama o parceiro.
      const claimed = await this.backend.transaction(context.scope, (tx) => this.repo.claimItem(tx, context.scope, candidate.id,
        { now: this.now(), staleBefore, provider: partner.key, actorId: context.actorId }));
      if (!claimed) continue;
      summary.sent += 1;
      const description = `Lote nº ${prepared.batch.number} · ${prepared.descriptions.get(claimed.installmentId) ?? 'pagamento'}`.slice(0, 500);
      let result: PartnerPaymentResult;
      try {
        // F3-FIX6: primeira tentativa (vinda da trava) dispensa a busca no parceiro; repetição procura antes de criar.
        // F4-H5 (F3 B1): o parceiro decide "imediato × agendado" pelo "hoje" da empresa (fuso dela).
        const attempt = { firstAttempt: claimed.firstAttempt, createdOn: businessToday(new Date(claimed.createdAt), timeZone), timeZone };
        result = claimed.method === 'boleto'
          ? await partner.provider.payBoleto({ paymentId: claimed.id, linhaDigitavel: claimed.target, amountCents: claimed.amountCents, scheduledFor: prepared.payOn, description, ...attempt })
          : await partner.provider.payPix({ paymentId: claimed.id, pixKey: claimed.target, amountCents: claimed.amountCents, scheduledFor: prepared.payOn, description, ...attempt });
      } catch (error) {
        const outcome = classify(error);
        if (outcome.kind === 'rejected') {
          summary.failed += 1;
          await this.backend.transaction(context.scope, async (tx) => {
            const batch = (await this.repo.findBatch(tx, context.scope, prepared.batch.id, { lock: true }))!;
            await this.failItem(tx, context.scope, batch, claimed, outcome.message, context.actorId, (event) => this.audit(context, tx, event), ['enviando']);
          });
          continue;
        }
        if (outcome.kind === 'needs_human') {
          summary.attention = outcome.message;
          await this.backend.transaction(context.scope, async (tx) => {
            const batch = (await this.repo.findBatch(tx, context.scope, prepared.batch.id, { lock: true }))!;
            await this.repo.updateItem(tx, context.scope, claimed.id, { status: 'verificar', failureReason: outcome.message.slice(0, 500), updatedBy: context.actorId }, { statuses: ['enviando'] });
            await this.repo.updateBatch(tx, context.scope, batch.id, { status: 'interrompido', attentionReason: `Linha ${claimed.line}: ${outcome.message}`.slice(0, 500), updatedBy: context.actorId });
            await this.audit(context, tx, { action: 'payment.batch.attention', resource: 'fin_payment_batches', recordId: batch.id,
              summary: `Lote nº ${batch.number} parado: a linha ${claimed.line} precisa ser conferida no parceiro`.slice(0, 500),
              after: { line: claimed.line, itemId: claimed.id, code: 'PAYMENT_CANCEL_UNCONFIRMED', message: outcome.message } });
          });
          break;
        }
        // Incerto: o item fica 'enviando'; depois de 2 min o próximo envio reconsulta pelo MESMO paymentId.
        summary.uncertain += 1;
        await this.backend.transaction(context.scope, (tx) => this.repo.updateItem(tx, context.scope, claimed.id,
          { failureReason: `Sem confirmação do parceiro: ${outcome.message}`.slice(0, 500), updatedBy: context.actorId }, { statuses: ['enviando'] }));
        break;
      }
      // O id do parceiro é gravado AGORA, antes de qualquer nova tentativa.
      await this.backend.transaction(context.scope, async (tx) => {
        const batch = (await this.repo.findBatch(tx, context.scope, prepared.batch.id, { lock: true }))!;
        if (result.status === 'falhou') {
          summary.failed += 1;
          await this.repo.updateItem(tx, context.scope, claimed.id, { providerPaymentId: result.providerPaymentId, updatedBy: context.actorId }, { statuses: ['enviando'] });
          await this.failItem(tx, context.scope, batch, { ...claimed, providerPaymentId: result.providerPaymentId }, 'O parceiro recusou o pagamento.', context.actorId,
            (event) => this.audit(context, tx, event), ['enviando']);
          return;
        }
        const scheduled = await this.repo.updateItem(tx, context.scope, claimed.id, { status: 'agendado', providerPaymentId: result.providerPaymentId,
          failureReason: null, updatedBy: context.actorId }, { statuses: ['enviando'] });
        await this.audit(context, tx, { action: 'payment.batch.item_scheduled', resource: 'fin_payment_batch_items', recordId: claimed.id,
          summary: `Lote nº ${batch.number}, linha ${claimed.line}: pagamento agendado no parceiro`,
          after: { batchId: batch.id, line: claimed.line, providerPaymentId: result.providerPaymentId, amountCents: claimed.amountCents, payOn: prepared.payOn } });
        if (result.status === 'pago' && scheduled) {
          summary.paid += 1;
          await this.markPaid(tx, context.scope, batch, scheduled, { paidOn: businessToday(this.now(), timeZone), providerPaymentId: result.providerPaymentId,
            actor: { actorId: context.actorId, access: context.access, via: 'lote' }, writer: context.audit });
        } else {
          summary.scheduled += 1;
        }
      });
    }

    const detail = await this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.finalize(tx, context.scope, prepared.batch.id, context.actorId, (event) => this.audit(context, tx, event));
      return this.detail(tx, context.scope, batch);
    });
    return { detail, summary };
  }

  /** Item "a conferir": a pessoa conferiu no parceiro. `pago` exige o id do pagamento no parceiro. */
  async resolveItem(context: BatchesContext, id: string, line: number, input: { outcome: 'pago' | 'nao_pago'; providerPaymentId?: string; reason: string }): Promise<BatchDetail> {
    const reason = requireText(input.reason, 'Motivo', 500);
    if (input.outcome !== 'pago' && input.outcome !== 'nao_pago') throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Resultado: pago ou nao_pago.');
    if (input.outcome === 'pago') requireText(input.providerPaymentId, 'Id do pagamento no parceiro', 255);
    return this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      const item = (await this.repo.listItems(tx, context.scope, batch.id)).find((row) => row.line === line);
      if (!item) throw fail('PAYMENT_BATCH_ITEM_NOT_FOUND');
      if (item.status !== 'verificar') throw fail('PAYMENT_BATCH_ITEM_NOT_IN_REVIEW');
      if (input.outcome === 'nao_pago') {
        await this.failItem(tx, context.scope, batch, item, `Conferido no parceiro por ${context.actorId}: não pago. ${reason}`, context.actorId,
          (event) => this.audit(context, tx, event), ['verificar']);
      } else {
        if (item.providerPaymentId !== null && item.providerPaymentId !== input.providerPaymentId) {
          throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'O id informado não é o que o parceiro devolveu para este item.');
        }
        const withId = item.providerPaymentId === null
          ? await this.repo.updateItem(tx, context.scope, item.id, { providerPaymentId: input.providerPaymentId!, updatedBy: context.actorId }, { statuses: ['verificar'] })
          : item;
        await this.markPaid(tx, context.scope, batch, withId!, { paidOn: await this.todayIn(tx, context.scope), providerPaymentId: input.providerPaymentId!,
          actor: { actorId: context.actorId, access: context.access, via: 'lote' }, writer: context.audit });
      }
      await this.audit(context, tx, { action: 'payment.batch.item_resolve', resource: 'fin_payment_batch_items', recordId: item.id,
        summary: `Lote nº ${batch.number}, linha ${line}: conferido no parceiro (${input.outcome === 'pago' ? 'pago' : 'não pago'})`,
        after: { outcome: input.outcome, providerPaymentId: input.providerPaymentId ?? null, reason } });
      return this.detail(tx, context.scope, await this.finalize(tx, context.scope, batch.id, context.actorId, (event) => this.audit(context, tx, event)));
    });
  }

  /**
   * F3-FIX16 (A1): "Cancelar pagamento agendado". Item 'agendado': pede ao parceiro o cancelamento (`cancelPayment`) FORA
   * da transação; só com a confirmação (ou, se o pedido falhou, com a consulta dizendo que lá já está cancelado/falhou)
   * o item vira 'cancelado' com quem, quando e motivo, e a parcela fica livre (a trava do banco, 001902, solta). Parceiro
   * que recusa (já pago, processando) → 409 com o motivo e nada muda; sem resposta e sem como conferir → 502 e nada muda.
   * Item 'pendente' de lote já enviado/interrompido (nunca foi ao parceiro) é cancelado aqui, sem chamar o parceiro.
   */
  async cancelScheduledItem(context: BatchesContext, id: string, line: number, input: { reason: string }): Promise<BatchDetail> {
    const reason = requireText(input?.reason, 'Motivo', 500);
    if (reason.length < 3) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Motivo: informe um texto de 3 a 500 caracteres.');
    const target = await this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      const item = (await this.repo.listItems(tx, context.scope, batch.id)).find((row) => row.line === line);
      if (!item) throw fail('PAYMENT_BATCH_ITEM_NOT_FOUND');
      const sentPending = item.status === 'pendente' && (batch.status === 'enviado' || batch.status === 'interrompido');
      if (item.status !== 'agendado' && !sentPending) throw fail('PAYMENT_BATCH_ITEM_NOT_CANCELLABLE', { status: item.status, batchStatus: batch.status });
      return { batch, item, viaPartner: item.status === 'agendado' };
    });

    let partnerOutcome: 'cancelado' | 'ja_cancelado' | null = null;
    if (target.viaPartner) {
      const providerPaymentId = target.item.providerPaymentId!;
      const partner = await this.options.partner.resolve(context.scope);
      try {
        await partner.provider.cancelPayment(providerPaymentId);
        partnerOutcome = 'cancelado';
      } catch (error) {
        const failure = error instanceof PaymentProviderError ? error : null;
        // O pedido falhou: a consulta (só leitura) diz o que está lá agora.
        let remote: PartnerPaymentResult['status'] | null = null;
        if (partner.provider.getPayment) {
          try {
            const found = await partner.provider.getPayment(providerPaymentId);
            if (found.providerPaymentId === providerPaymentId) remote = found.status;
          } catch {
            remote = null;
          }
        }
        if (remote === 'falhou') {
          partnerOutcome = 'ja_cancelado';
        } else if (remote === 'pago') {
          throw fail('PAYMENT_PARTNER_CANCEL_REFUSED', { providerStatus: 'pago' },
            'O parceiro não cancelou: este pagamento já foi pago no parceiro. Nada mudou no DZ23; se o título não valia mais, peça a devolução ao fornecedor.');
        } else if (failure?.code === 'PAYMENT_PROVIDER_REJECTED' || failure?.code === 'PAYMENT_PROVIDER_AUTH') {
          const said = partnerReason(failure);
          throw fail('PAYMENT_PARTNER_CANCEL_REFUSED', { providerStatus: remote },
            `O parceiro não cancelou o pagamento${said ? `: ${said}` : '.'} Nada mudou no DZ23; o pagamento continua agendado lá.`);
        } else {
          throw fail('PAYMENT_PARTNER_CANCEL_UNCONFIRMED', { providerStatus: remote });
        }
      }
    }

    return this.backend.transaction(context.scope, async (tx) => {
      const batch = await this.visibleBatch(tx, context, id, true);
      const cancelledAt = this.now().toISOString();
      const updated = await this.repo.updateItem(tx, context.scope, target.item.id, { status: 'cancelado', active: false, cancelledAt, cancelledBy: context.actorId,
        cancelReason: reason, updatedBy: context.actorId }, { statuses: [target.item.status] });
      if (!updated) {
        const now = (await this.repo.listItems(tx, context.scope, batch.id)).find((row) => row.id === target.item.id);
        throw fail('PAYMENT_BATCH_ITEM_CHANGED', { status: now?.status ?? null, partnerCancelled: partnerOutcome !== null });
      }
      await this.audit(context, tx, { action: 'payment.batch.item_cancel', resource: 'fin_payment_batch_items', recordId: target.item.id,
        summary: `Lote nº ${batch.number}, linha ${line}: ${target.viaPartner ? 'pagamento agendado cancelado no parceiro' : 'item não enviado cancelado'}: ${reason}`.slice(0, 500),
        before: { status: target.item.status, providerPaymentId: target.item.providerPaymentId },
        after: { status: 'cancelado', cancelledBy: context.actorId, cancelledAt, reason, partner: partnerOutcome, installmentId: target.item.installmentId,
          amountCents: target.item.amountCents } });
      return this.detail(tx, context.scope, await this.finalize(tx, context.scope, batch.id, context.actorId, (event) => this.audit(context, tx, event)));
    });
  }

  /* ------------------------------------------- alçadas ---------------------------------------- */

  /** `version` (FIX-REV-E) volta em `putPolicies`. Lida ANTES das faixas: se elas mudarem entre as duas leituras, a gravação recusa. */
  async getPolicies(context: BatchesContext): Promise<{ policies: Array<ApprovalPolicy & { id?: string }>; isDefault: boolean; version: string }> {
    return this.backend.transaction(context.scope, async (tx) => {
      const { version } = await this.repo.policiesVersion(tx, context.scope);
      const stored = await this.repo.listPolicies(tx, context.scope);
      return stored.length > 0 ? { policies: stored, isDefault: false, version } : { policies: defaultPolicies(), isDefault: true, version };
    });
  }

  /** FIX-REV-E: troca o conjunto inteiro; `version` (a lida) é conferida com o conjunto TRAVADO. A tela manda sempre; na API é opcional. */
  async putPolicies(context: BatchesContext, input: unknown, version?: string): Promise<{ policies: StoredApprovalPolicy[]; isDefault: false; version: string }> {
    const policies = validateApprovalPolicies(input);
    return this.backend.transaction(context.scope, async (tx) => {
      await this.repo.lockPolicies(tx, context.scope);
      const current = await this.repo.policiesVersion(tx, context.scope);
      const before = await this.repo.listPolicies(tx, context.scope);
      if (version !== undefined && current.version !== version) {
        const { changedBy, who } = whoChanged(current.changedBy ?? undefined, context.actorId, { feminine: true });
        throw fail('APPROVAL_POLICY_CHANGED', { changedBy, current: { version: current.version, policies: before.map(({ id: _id, ...rest }) => rest) } },
          `As alçadas mudaram depois que você abriu a tela (${who.replace('nela', 'nelas')}). Agora são ${before.length} ${before.length === 1 ? 'faixa' : 'faixas'}. ${NOTHING_SAVED}`);
      }
      const stored = await this.repo.replacePolicies(tx, context.scope, policies, context.actorId);
      await this.audit(context, tx, { action: 'payment.approval_policy.update', resource: 'fin_approval_policies', summary: 'Alçadas de aprovação do pagamento em lote alteradas',
        before: { policies: before.map(({ id: _id, ...rest }) => rest) }, after: { policies } });
      return { policies: stored, isDefault: false, version: (await this.repo.policiesVersion(tx, context.scope)).version };
    });
  }

  /* ------------------------------------------- eventos (porta da E5) -------------------------- */

  /** Empresa do pagamento (rota do webhook sem sessão). `parceiro`/`simulador`/`asaas` → `parceiro_asaas`. */
  async ownerOf(provider: string, providerRef: string): Promise<FinanceScope | null> {
    if (typeof providerRef !== 'string' || providerRef.length === 0 || providerRef.length > 255) return null;
    const key = ['parceiro', 'simulador', PARTNER_ID].includes(provider) ? PARTNER_PROVIDER_KEY : provider;
    if (!/^parceiro_[a-z0-9_]{1,40}$/u.test(key)) return null;
    return this.backend.ownerOfPayment(key, providerRef);
  }

  /** `payment.executed` → baixa (uma vez); `payment.failed` → item falhou. Na transação da E5 (escopo da empresa). */
  async apply(tx: Tx, scope: FinanceScope, event: PaymentWebhookEvent): Promise<void> {
    if (event.type !== 'payment.executed' && event.type !== 'payment.failed') return;
    // FIX-F6-RISCO: lote → item, como todo o resto. A 1ª leitura só diz qual é o lote; a decisão usa o item relido com o lote travado.
    const found = await this.repo.findItemByProviderPayment(tx, scope, event.providerPaymentId);
    const batch = found ? await this.repo.findBatch(tx, scope, found.batchId, { lock: true }) : null;
    const item = batch ? await this.repo.findItemByProviderPayment(tx, scope, event.providerPaymentId, { lock: true }) : null;
    if (!batch || !item) return;
    const writer: AuditWriterFn = (entry, transaction) => this.options.systemAudit({ ...entry, actorId: BATCH_SYSTEM_ACTOR, scope }, transaction);
    const audit = (entry: Omit<AuditEvent, 'scope'>) => writer(entry, this.backend.auditTransaction(tx));
    if (event.type === 'payment.executed') {
      if (item.status === 'pago') return;
      if (item.status === 'falhou' || item.status === 'cancelado') {
        await audit({ action: 'payment.batch.item_paid_after_failure', resource: 'fin_payment_batch_items', recordId: item.id,
          summary: `Lote nº ${batch.number}, linha ${item.line}: o parceiro executou um pagamento que o DZ23 tinha como ${item.status}. Confira no parceiro e lance a baixa à mão.`.slice(0, 500),
          after: { providerPaymentId: event.providerPaymentId, eventId: event.eventId } });
        return;
      }
      await this.markPaid(tx, scope, batch, item, { paidOn: paidOnOf(event.occurredAt, this.now(), await this.zoneIn(tx, scope)), providerPaymentId: event.providerPaymentId,
        actor: { actorId: BATCH_SYSTEM_ACTOR, access: 'system', via: 'lote' }, writer });
    } else {
      if (item.status === 'pago') {
        await audit({ action: 'payment.batch.item_reverted', resource: 'fin_payment_batch_items', recordId: item.id,
          summary: `Lote nº ${batch.number}, linha ${item.line}: o parceiro informou falha/estorno de um pagamento já baixado. Estorne a baixa no Financeiro se for o caso.`.slice(0, 500),
          after: { providerPaymentId: event.providerPaymentId, reason: event.failureReason ?? null, eventId: event.eventId } });
        return;
      }
      if (item.status === 'falhou' || item.status === 'cancelado') return;
      await this.failItem(tx, scope, batch, item, event.failureReason ?? 'O parceiro informou que o pagamento falhou.', BATCH_SYSTEM_ACTOR, audit,
        ['enviando', 'agendado', 'verificar']);
    }
    await this.finalize(tx, scope, batch.id, BATCH_SYSTEM_ACTOR, audit);
  }

  /**
   * F3-FIX3 (pendência da E8): reconsulta dos itens 'agendado' cujo dia de pagamento já chegou. O aviso
   * `payment.executed` que chega ANTES de o id do parceiro ser gravado não acha o item e é ignorado (o evento
   * fica registrado como processado); sem esta reconsulta o item ficaria 'agendado' para sempre, sem baixa.
   * Só LEITURA no parceiro (`getPayment` por id — nunca `payBoleto`/`payPix`, que criariam o pagamento se a
   * busca falhasse); o resultado entra pelo MESMO caminho do aviso (`apply`): pago → baixa uma vez (chave =
   * item, `sourceRef` = id do parceiro), falhou/cancelado → item falhou. Parceiro sem consulta por id ou sem
   * configuração → nada. Falha de um item não para os outros (vai no relatório pelo código).
   */
  async recheckScheduled(scope: FinanceScope, options: { limit?: number; checkpoint?: () => Promise<void> } = {}): Promise<RecheckReport> {
    const report: RecheckReport = { checked: 0, paid: 0, failed: 0, errors: [] };
    let partner: { key: `parceiro_${string}`; provider: PartnerPaymentProvider };
    try {
      partner = await this.options.partner.resolve(scope);
    } catch (error) {
      if (error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') return report;
      throw error;
    }
    const lookup = partner.provider.getPayment?.bind(partner.provider);
    if (!lookup) return report;
    const items = await this.backend.transaction(scope, async (tx) => this.repo.listScheduledItems(tx, scope, { dueBy: await this.todayIn(tx, scope), limit: options.limit ?? RECHECK_BATCH }));
    for (const item of items) {
      await options.checkpoint?.();
      report.checked += 1;
      const providerPaymentId = item.providerPaymentId!;
      try {
        const found = await lookup(providerPaymentId);
        if (found.providerPaymentId !== providerPaymentId) throw Object.assign(new Error('PAYMENT_LOOKUP_MISMATCH'), { code: 'PAYMENT_LOOKUP_MISMATCH' });
        if (found.status === 'agendado') continue;
        const event: PaymentWebhookEvent = found.status === 'pago'
          ? { eventId: `reconsulta:${item.id}:pago`, type: 'payment.executed', providerPaymentId, occurredAt: found.paidOn ?? this.now().toISOString() }
          : { eventId: `reconsulta:${item.id}:falhou`, type: 'payment.failed', providerPaymentId, occurredAt: this.now().toISOString(),
            failureReason: 'Reconsulta no parceiro: o pagamento falhou ou foi cancelado lá. Nada foi baixado.' };
        await this.backend.transaction(scope, (tx) => this.apply(tx, scope, event));
        if (found.status === 'pago') report.paid += 1;
        else report.failed += 1;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        report.errors.push(typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'PAYMENT_RECHECK_FAILED');
      }
    }
    return report;
  }

  /* =========================================== internos ======================================= */

  private requireDate(value: unknown): string {
    if (typeof value !== 'string' || !isValidIsoDate(value)) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Data do pagamento: use AAAA-MM-DD.');
    return value;
  }

  private requireScheduledFor(value: unknown, today: string): string {
    const date = this.requireDate(value);
    if (date < today) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Data do pagamento: hoje ou depois.');
    return date;
  }

  /** A impressão do pedido repetido, com os valores gravados no lote (o saldo da parcela pode ter mudado depois). Item que o lote não tem não confere. */
  private async requestHash(tx: Tx, context: BatchesContext, existing: BatchRow, input: { bankAccountId: string; scheduledFor: string; items: ItemInput[] }): Promise<string> {
    await this.visibleBatch(tx, context, existing.id);
    const stored = new Map<string, BatchItemRow>();
    for (const row of await this.repo.listItems(tx, context.scope, existing.id)) if (row.active || !stored.has(lower(row.installmentId))) stored.set(lower(row.installmentId), row);
    const items = input.items.map((item, index) => {
      const amountCents = stored.get(lower(item.installmentId))?.amountCents ?? 0;
      const check = checkPaymentTarget({ method: item.method, target: item.target, amountCents, payOn: input.scheduledFor });
      return { line: index + 1, installmentId: lower(item.installmentId), amountCents, method: item.method, target: check.ok ? check.normalized : item.target };
    });
    return batchItemsHash({ bankAccountId: String(input.bankAccountId), scheduledFor: input.scheduledFor, items });
  }

  private async replay(tx: Tx, context: BatchesContext, existing: BatchRow, itemsHash: string): Promise<{ detail: BatchDetail; replayed: boolean }> {
    if (existing.itemsHash !== itemsHash) throw fail('IDEMPOTENCY_KEY_REUSED');
    return { detail: await this.detail(tx, context.scope, existing), replayed: true };
  }

  private newItem(batchId: string, item: { line: number; installmentId: string; amountCents: number; method: BatchPaymentMethod; target: string }, actorId: string): NewBatchItem {
    return { id: deterministicUuid(ID_INFO.item, [batchId, String(item.line)]), batchId, line: item.line, installmentId: item.installmentId,
      amountCents: item.amountCents, method: item.method, target: item.target, createdBy: actorId };
  }

  private async insertItems(tx: Tx, scope: FinanceScope, items: NewBatchItem[]): Promise<void> {
    try {
      await this.repo.insertItems(tx, scope, items);
    } catch (error) {
      if (error instanceof BatchRepositoryError && error.code === 'installment_conflict') {
        throw fail('PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH', { installmentIds: error.installmentIds });
      }
      throw error;
    }
  }

  /** Confere parcelas (a pagar, aberta, visível ao perfil, fora de outro lote) e alvos; erro por item. */
  private async prepareItems(tx: Tx, context: BatchesContext, items: ItemInput[], scheduledFor: string, batchId?: string) {
    const ids = items.map((item) => lower(item.installmentId));
    if (new Set(ids).size !== ids.length) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'A mesma parcela aparece duas vezes no lote.');
    const payables = await this.payables(tx, context.scope, ids, { lock: true });
    const { centers } = scopesOf(context.access);
    for (const id of ids) {
      const payable = payables.get(id);
      if (!payable || !payable.aggregate.allocations.every((allocation) => allows(centers, allocation.costCenterId))) {
        throw fail('FINANCE_INSTALLMENT_NOT_FOUND', { installmentId: id });
      }
      if (payable.aggregate.document.direction !== 'pagar' || payable.aggregate.document.status !== 'ativo' || !['aberta', 'parcial'].includes(payable.installment.status)) {
        throw fail('PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE', { installmentId: id });
      }
    }
    const busy = (await this.repo.activeItemsFor(tx, context.scope, ids)).filter((row) => row.batchId !== batchId);
    if (busy.length > 0) throw fail('PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH', { installmentIds: busy.map((row) => row.installmentId) });

    const problems: Array<{ line: number; installmentId: string; code: string; message: string }> = [];
    const prepared = items.map((item, index) => {
      const payable = payables.get(lower(item.installmentId))!;
      const amountCents = payable.installment.amountCents - payable.installment.paidCents;
      const check = checkPaymentTarget({ method: item.method, target: item.target, amountCents, payOn: scheduledFor });
      if (!check.ok) {
        problems.push({ line: index + 1, installmentId: lower(item.installmentId), code: check.code, message: check.message });
        return null;
      }
      return { installmentId: lower(item.installmentId), amountCents, method: item.method, target: check.normalized };
    });
    if (problems.length > 0) throw fail('PAYMENT_BATCH_ITEMS_INVALID', { items: problems });
    return prepared as Array<{ installmentId: string; amountCents: number; method: BatchPaymentMethod; target: string }>;
  }

  /**
   * Parcelas e títulos dos itens. `lock` só na escrita (montar, editar, enviar); a leitura (ver, listar, conferir
   * escopo) usa SELECT sem trava, para não segurar a parcela de quem está baixando (F3-FIX6).
   */
  private async payables(tx: Tx, scope: FinanceScope, ids: readonly string[], options: { lock: boolean }): Promise<Map<string, Payable>> {
    const result = new Map<string, Payable>();
    if (ids.length === 0) return result;
    const installments = options.lock
      ? await this.backend.ledger.lockInstallments(tx, scope, [...ids])
      : await this.backend.ledger.readInstallments(tx, scope, [...ids]);
    const documents = new Map<string, DocumentAggregate | null>();
    for (const installment of installments) {
      if (!documents.has(installment.documentId)) documents.set(installment.documentId, await this.backend.ledger.findDocument(tx, scope, installment.documentId));
      const aggregate = documents.get(installment.documentId);
      if (aggregate) result.set(lower(installment.id), { installment, aggregate });
    }
    return result;
  }

  private async usableAccount(tx: Tx, context: BatchesContext, id: string): Promise<string> {
    const { accounts } = scopesOf(context.access);
    const account = typeof id === 'string' ? (await this.backend.setup.listBankAccounts(tx, context.scope)).find((row) => row.id === lower(id)) : undefined;
    if (!account || !account.active || !allows(accounts, account.id)) throw fail('PAYMENT_BATCH_ACCOUNT_INVALID');
    return account.id;
  }

  /** Lote visível ao perfil: conta no escopo e todo item com o rateio no escopo de centro. Fora → 404. */
  private async visibleBatch(tx: Tx, context: BatchesContext, id: string, lock = false): Promise<BatchRow> {
    const batch = await this.repo.findBatch(tx, context.scope, id, { lock });
    if (!batch) throw fail('PAYMENT_BATCH_NOT_FOUND');
    const { accounts, centers } = scopesOf(context.access);
    if (!allows(accounts, batch.bankAccountId)) throw fail('PAYMENT_BATCH_NOT_FOUND');
    if (centers !== 'all' && !(await this.centersVisible(tx, context, batch))) throw fail('PAYMENT_BATCH_NOT_FOUND');
    return batch;
  }

  private async centersVisible(tx: Tx, context: BatchesContext, batch: BatchRow): Promise<boolean> {
    const { centers } = scopesOf(context.access);
    if (centers === 'all') return true;
    const items = await this.repo.listItems(tx, context.scope, batch.id);
    const documents = new Set<string>();
    for (const installment of await this.backend.ledger.readInstallments(tx, context.scope, items.map((item) => item.installmentId))) documents.add(installment.documentId);
    for (const documentId of documents) {
      const aggregate = await this.backend.ledger.findDocument(tx, context.scope, documentId);
      if (!aggregate || !aggregate.allocations.every((allocation) => allows(centers, allocation.costCenterId))) return false;
    }
    return true;
  }

  private async validApprovals(tx: Tx, scope: FinanceScope, batch: BatchRow): Promise<number> {
    const approvals = await this.repo.listApprovals(tx, scope, batch.id);
    if (approvals.some((row) => row.revision === batch.revision && row.decision === 'recusado')) return 0;
    return new Set(approvals.filter((row) => row.revision === batch.revision && row.itemsHash === batch.itemsHash && row.decision === 'aprovado'
      && row.approverId !== batch.createdBy && row.approverId !== batch.itemsUpdatedBy).map((row) => row.approverId)).size;
  }

  private async releaseItems(tx: Tx, scope: FinanceScope, batchId: string, actorId: string): Promise<void> {
    for (const item of await this.repo.listItems(tx, scope, batchId)) {
      if (item.active && item.status === 'pendente') await this.repo.updateItem(tx, scope, item.id, { status: 'cancelado', active: false, updatedBy: actorId });
    }
  }

  private async failItem(tx: Tx, scope: FinanceScope, batch: BatchRow, item: BatchItemRow, reason: string, actorId: string,
    audit: (event: Omit<AuditEvent, 'scope'>) => Promise<void>, statuses: BatchItemRow['status'][] = ['pendente']): Promise<void> {
    const updated = await this.repo.updateItem(tx, scope, item.id, { status: 'falhou', active: false, failureReason: reason.slice(0, 500), updatedBy: actorId }, { statuses });
    if (!updated) return;
    await audit({ action: 'payment.batch.item_failed', resource: 'fin_payment_batch_items', recordId: item.id,
      summary: `Lote nº ${batch.number}, linha ${item.line}: ${reason}`.slice(0, 500),
      after: { batchId: batch.id, line: item.line, providerPaymentId: item.providerPaymentId, reason } });
  }

  /** Baixa do item pago: uma por pagamento (`sourceRef` = id do parceiro; chave = id do item). */
  private async markPaid(tx: Tx, scope: FinanceScope, batch: BatchRow, item: BatchItemRow, input: {
    paidOn: string; providerPaymentId: string; actor: FinanceActor; writer: AuditWriterFn;
  }): Promise<void> {
    // A baixa grava a própria trilha (finance.settlement.create) na transação dela.
    const ledger = new FinanceLedgerService<Tx>({
      ledger: this.backend.ledger, setup: this.backend.setup, parties: this.backend.parties,
      savepoint: (inner, work) => this.backend.savepoint(inner, work),
      audit: (event, inner) => input.writer(event, this.backend.auditTransaction(inner)),
      events: this.accountingEvents,
      now: this.now,
    });
    const audit = (event: Omit<AuditEvent, 'scope'>) => input.writer(event, this.backend.auditTransaction(tx));
    let settlementId: string | null = null;
    let attention: string | null = null;
    try {
      const view = await this.backend.savepoint(tx, (inner) => ledger.settle(inner, input.actor, scope, {
        installmentId: item.installmentId, paidOn: input.paidOn, bankAccountId: batch.bankAccountId, method: item.method === 'boleto' ? 'boleto' : 'pix',
        principalCents: item.amountCents, fineCents: 0, interestCents: 0, discountCents: 0, source: 'lote', sourceRef: input.providerPaymentId,
        idempotencyKey: `lote-item:${item.id}`,
      }));
      settlementId = view.settlement.id;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (!['INSTALLMENT_NOT_OPEN', 'SETTLEMENT_EXCEEDS_OPEN', 'FINANCE_BANK_ACCOUNT_INACTIVE', 'FINANCE_SCOPE_DENIED'].includes(String(code))) throw error;
      attention = `Pago no parceiro, mas a baixa não entrou (${String(code)}): o título já estava baixado, cancelado ou mudou. Confira e acerte no Financeiro.`;
    }
    await this.repo.updateItem(tx, scope, item.id, { status: 'pago', settlementId, failureReason: attention,
      ...(item.providerPaymentId === null ? { providerPaymentId: input.providerPaymentId } : {}), updatedBy: input.actor.actorId },
    { statuses: ['enviando', 'agendado', 'verificar'] });
    await audit({ action: 'payment.batch.item_paid', resource: 'fin_payment_batch_items', recordId: item.id,
      summary: `Lote nº ${batch.number}, linha ${item.line}: pago${attention ? ' (baixa a conferir)' : ' e baixado'}`,
      after: { batchId: batch.id, line: item.line, providerPaymentId: input.providerPaymentId, settlementId, paidOn: input.paidOn, amountCents: item.amountCents, attention } });
    // F3-AE: o item pago no parceiro (uma vez: o item só passa a 'pago' uma vez). A baixa, quando entrou, tem
    // o próprio `finance.settlement.created` com `origin: 'lote'`; aqui fica o dinheiro que saiu pelo lote.
    await ledger.recordAccountingEvent(tx, scope, {
      type: 'payment.batch.executed', occurredOn: input.paidOn, competence: input.paidOn.slice(0, 7),
      source: { domain: 'payments', entity: 'fin_payment_batch_items', entityId: item.id, eventId: item.id }, direction: 'pagar',
      lines: [{ role: 'principal', amountCents: -item.amountCents, basis: null, categoryId: null, costCenterId: null, bankAccountId: batch.bankAccountId, ledgerEntryId: null }],
      refs: { batchId: batch.id, batchItemId: item.id, installmentIds: [item.installmentId], ...(settlementId ? { settlementId } : {}), method: item.method,
        origin: attention ? 'baixa_a_conferir' : 'baixado' },
      correlation: { causationId: input.providerPaymentId },
      actor: input.actor, auditAction: 'payment.batch.item_paid',
    });
  }

  /** Lote enviado → concluido (todos pagos) | parcial; interrompido sem item a conferir → volta a enviado. */
  private async finalize(tx: Tx, scope: FinanceScope, batchId: string, actorId: string, audit: (event: Omit<AuditEvent, 'scope'>) => Promise<void>): Promise<BatchRow> {
    let batch = (await this.repo.findBatch(tx, scope, batchId, { lock: true }))!;
    if (batch.status !== 'enviado' && batch.status !== 'interrompido') return batch;
    const items = (await this.repo.listItems(tx, scope, batchId)).filter((item) => item.status !== 'cancelado');
    if (items.some((item) => item.status === 'verificar')) return batch;
    if (batch.status === 'interrompido') batch = await this.repo.updateBatch(tx, scope, batchId, { status: 'enviado', attentionReason: null, updatedBy: actorId });
    if (items.some((item) => ['pendente', 'enviando', 'agendado'].includes(item.status))) return batch;
    const status = items.length > 0 && items.every((item) => item.status === 'pago') ? 'concluido' : 'parcial';
    // F3-FIX4 (7.2): item pago no parceiro SEM baixa no razão (a baixa não entrou) mantém o alerta no próprio
    // lote — "concluido" não esconde que falta conferir no Financeiro.
    const unsettled = items.filter((item) => item.status === 'pago' && item.settlementId === null);
    const attentionReason = unsettled.length === 0 ? null
      : `Pago no parceiro sem baixa no Financeiro (${unsettled.length === 1 ? 'linha' : 'linhas'} ${unsettled.map((item) => item.line).join(', ')}): confira o título e acerte a baixa.`.slice(0, 500);
    const finished = await this.repo.updateBatch(tx, scope, batchId, { status, finishedAt: this.now().toISOString(), attentionReason, updatedBy: actorId });
    await audit({ action: 'payment.batch.finish', resource: 'fin_payment_batches', recordId: batchId,
      summary: `Lote nº ${batch.number} ${status === 'concluido' ? 'concluído: todos os itens pagos' : 'terminou com itens sem pagamento'}${unsettled.length > 0 ? ' (com item pago sem baixa a conferir)' : ''}`,
      after: { status, paid: items.filter((item) => item.status === 'pago').length, failed: items.filter((item) => item.status === 'falhou').length, unsettled: unsettled.length } });
    return finished;
  }

  private async detail(tx: Tx, scope: FinanceScope, batch: BatchRow): Promise<BatchDetail> {
    const items = await this.repo.listItems(tx, scope, batch.id);
    const payables = await this.payables(tx, scope, items.map((item) => item.installmentId), { lock: false });
    const approvals = await this.repo.listApprovals(tx, scope, batch.id);
    const current = approvals.filter((row) => row.revision === batch.revision);
    const partyIds = [...payables.values()].map((payable) => payable.aggregate.document.partyId).filter((id): id is string => id !== null);
    const names = partyIds.length > 0 && this.backend.parties.names ? await this.backend.parties.names(tx, scope, partyIds) : new Map<string, string>();
    return {
      batch,
      items: items.map((item) => {
        const payable = payables.get(item.installmentId);
        const partyId = payable?.aggregate.document.partyId ?? null;
        return { ...item, installmentNumber: payable?.installment.number ?? null, dueDate: payable?.installment.dueDate ?? null,
          documentId: payable?.aggregate.document.id ?? null, description: payable?.aggregate.document.description ?? null, partyId,
          partyName: partyId === null ? null : names.get(partyId.toLowerCase()) ?? null };
      }),
      approvals: current,
      approvalsCount: await this.validApprovals(tx, scope, batch),
      previousApprovals: approvals.filter((row) => row.revision !== batch.revision),
    };
  }

  private async audit(context: BatchesContext, tx: Tx, event: Omit<AuditEvent, 'scope'>): Promise<void> {
    await context.audit(event, this.backend.auditTransaction(tx));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Auxiliares
 * ---------------------------------------------------------------------------------------------- */

function defaultPolicies(): ApprovalPolicy[] {
  return [{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }];
}

function auditItem(item: { line?: number; installmentId: string; amountCents: number; method: string; target: string }) {
  return { line: item.line ?? null, installmentId: item.installmentId, amountCents: item.amountCents, method: item.method,
    target: item.method === 'boleto' ? `${item.target.slice(0, 5)}…${item.target.slice(-6)}` : maskPixKey(item.target) };
}

/**
 * F3-FIX6: chave Pix na trilha só mascarada (é dado pessoal do favorecido: e-mail, CPF, telefone). E-mail: 2
 * primeiras letras + domínio; chave aleatória: 4 primeiros e 4 últimos; CPF/CNPJ/telefone: só os 4 últimos dígitos.
 */
export function maskPixKey(key: string): string {
  const value = String(key ?? '').trim();
  const at = value.lastIndexOf('@');
  // F3-FIX7b (15): a parte local nunca aparece inteira (com 1 ou 2 letras, mostra uma a menos).
  if (at > 0) return `${value.slice(0, Math.min(2, at - 1))}…${value.slice(at)}`;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) return `${value.slice(0, 4)}…${value.slice(-4)}`;
  const digits = value.replace(/\D/gu, '');
  return digits.length >= 4 ? `…${digits.slice(-4)}` : '…';
}

/** F3-FIX16: o motivo da recusa do parceiro, quando ele disse (texto curto, sem quebra de linha). */
function partnerReason(error: PaymentProviderError): string | null {
  const said = error.providerMessage;
  return typeof said === 'string' && said.trim().length > 0 ? said.replace(/\s+/gu, ' ').trim().slice(0, 200) : null;
}

function requireText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, `${label}: informe um texto de até ${max} caracteres.`);
  return value.trim();
}

function requireKey(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Chave de idempotência: use de 8 a 200 caracteres.');
  return value;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function requireItems(value: unknown): ItemInput[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ITEMS) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, `Itens: de 1 a ${MAX_ITEMS}.`);
  return value.map((raw) => {
    const item = raw as Partial<ItemInput> | null;
    if (!item || typeof item.installmentId !== 'string' || !UUID.test(item.installmentId)) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Item: parcela inválida.');
    if (!(BATCH_PAYMENT_METHODS as readonly string[]).includes(item.method as string)) throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Item: forma boleto ou pix_chave.');
    if (typeof item.target !== 'string') throw fail('PAYMENT_BATCH_INPUT_INVALID', undefined, 'Item: informe a linha digitável ou a chave Pix.');
    return { installmentId: item.installmentId, method: item.method as BatchPaymentMethod, target: item.target };
  });
}

type Outcome = { kind: 'rejected' | 'needs_human' | 'uncertain'; message: string };

/** Recusa clara (nada saiu) × precisa de humano (PAYMENT_CANCEL_UNCONFIRMED) × incerto (o pedido pode ter chegado). */
function classify(error: unknown): Outcome {
  if (error instanceof PaymentProviderError) {
    if (error.code === 'PAYMENT_CANCEL_UNCONFIRMED') return { kind: 'needs_human', message: error.message };
    if (error.code === 'PAYMENT_PROVIDER_REJECTED' || error.code === 'PAYMENT_PROVIDER_AUTH' || error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') {
      return { kind: 'rejected', message: error.message };
    }
    return { kind: 'uncertain', message: error.message };
  }
  return { kind: 'uncertain', message: 'Erro inesperado ao falar com o parceiro.' };
}

/**
 * Dia do pagamento no fuso da empresa (F3-FUSO; padrão America/Sao_Paulo): instante com fuso → dia da empresa;
 * "AAAA-MM-DD hh:mm" local → a data.
 */
export function paidOnOf(occurredAt: string, now: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string {
  if (typeof occurredAt === 'string') {
    if (/[zZ]|[+-]\d{2}:?\d{2}$/u.test(occurredAt) && occurredAt.includes('T')) {
      const instant = new Date(occurredAt);
      if (!Number.isNaN(instant.getTime())) return businessToday(instant, timeZone);
    }
    const local = /^(\d{4}-\d{2}-\d{2})/u.exec(occurredAt);
    if (local && isValidIsoDate(local[1]!)) return local[1]!;
  }
  return businessToday(now, timeZone);
}

/* ------------------------------------------------------------------------------------------------
 * Parceiro dos lotes
 * ---------------------------------------------------------------------------------------------- */

/** PAYMENT_BATCH_PROVIDER (none | simulador | asaas) + chave da subconta da empresa. Sem nada → 503 "aguardando credencial". */
export function createBatchPartnerResolver(options: { env: PartnerEnv; connections: PaymentConnections }): BatchPartnerResolver {
  return {
    async resolve(scope) {
      const credential = await options.connections.partner(scope);
      const provider = createPartnerPaymentProvider(options.env, credential, 'batch');
      if (!provider) {
        const error = new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503,
          'Pronto, aguardando credencial: para pagar em lote, cadastre a chave da subconta da empresa no parceiro (Configurações > Integrações).');
        (error as PaymentProviderError & { expose: boolean }).expose = true;
        throw error;
      }
      return { key: PARTNER_PROVIDER_KEY, provider };
    },
  };
}

export { ApprovalPolicyError };
