import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';
import {
  ReconciliationError,
  ReconciliationService,
  cleanMatchText,
  isReconciliationUuid,
  rankRules,
  reconciliationVisibilityOf,
  translateReconciliationError,
} from '../../banking/reconciliation/index.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { successResponse } from '../../core/responses.js';
import { partyReach } from '../../parties/party-reach.js';
import { CashFlowService } from '../../finance/cash-flow/cash-flow.service.js';
import { FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import { FinanceLedgerError } from '../../finance/ledger/ledger.types.js';
import {
  batchBody,
  confirmBody,
  createRuleBody,
  createTitleBody,
  emptyBody,
  idParams,
  ignoreBody,
  listQuery,
  patchRuleBody,
  rulesQuery,
  summaryQuery,
  transferBody,
  undoBody,
} from './reconciliation.schemas.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FinanceDirection } from '../../../../shared/src/finance.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type {
  BankTransactionStatus,
  BankTransactionView,
  ReconciliationActor,
  ReconciliationRecord,
  ReconciliationRepository,
  ReconciliationRule,
  ReconciliationView,
  RulePatch,
} from '../../banking/reconciliation/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { CashFlowRepository } from '../../finance/cash-flow/cash-flow.repository.js';
import type { FinanceLedgerAuditWriter } from '../../finance/ledger/ledger.service.js';
import type { FinanceTitlesBackend } from '../../finance/ledger/titles.service.js';
import type { FinanceBankAccount, FinanceScope } from '../../finance/setup/setup.repository.js';

/**
 * F3-D5: tratadores da API de conciliação e das regras. Cada um roda DEPOIS das barreiras de acesso
 * (preValidation no plugin: sessão → empresa → RBAC → `reconciliation.<ação>`): valida com zod (400),
 * monta o contexto da requisição (empresa, ator, perfil e a trilha presa a ela) e chama o serviço da D4
 * numa transação da empresa, com o `FinanceLedgerService` e o `ReconciliationService` montados POR
 * REQUISIÇÃO (a trilha grava quem, IP e id da requisição, na mesma transação da mudança).
 *
 * Escopo de CONTA em tudo (falha fechada): conta fora do escopo do perfil = inexistente (404), linhas
 * dela não aparecem; regra de conta fora do escopo não aparece e não muda (404). O serviço da D4 confere
 * de novo a conta da linha em cada ação, e o razão confere centro de custo e conta dos títulos.
 */

/** Linha do extrato como a tela de conciliação vê (a origem: arquivo OFX/CSV ou Open Finance). */
export type ReconciliationLine = BankTransactionView & { source: 'arquivo' | 'open_finance' };

export interface ReconciliationLineFilter {
  /** Contas que quem pede vê: `all` ou a lista do escopo (vazia → nada). */
  bankAccountIds: 'all' | readonly string[];
  status?: BankTransactionStatus | undefined;
  from?: string | undefined;
  to?: string | undefined;
  page: number;
  pageSize: number;
}

/** Leituras da tela (só leitura; tudo na transação de quem chama, no escopo da empresa). */
export interface ReconciliationReader<Tx> {
  /** Mais novo primeiro (data do lançamento, depois a ordem de gravação). */
  listLines(tx: Tx, scope: FinanceScope, filter: ReconciliationLineFilter): Promise<{ items: ReconciliationLine[]; total: number }>;
  /** Conciliações de cada linha (ativas e desfeitas), a mais nova primeiro (até 10 por linha). */
  trails(tx: Tx, scope: FinanceScope, transactionIds: readonly string[]): Promise<Map<string, ReconciliationRecord[]>>;
  /** Linhas pendentes da conta: quantas, Σ entradas e Σ saídas (positivo). */
  pendingTotals(tx: Tx, scope: FinanceScope, bankAccountId: string): Promise<{ count: number; inCents: number; outCents: number }>;
  /** Último saldo informado pelo banco: saldo do OFX na importação ou saldo depois da linha (Open Finance). */
  latestStatementBalance(tx: Tx, scope: FinanceScope, bankAccountId: string): Promise<{ cents: number; on: string } | null>;
}

export interface ReconciliationApiBackend<Tx = unknown> {
  /** Razão, cadastros, pessoas, transação, ponto de salvamento e a transação da trilha (o mesmo da B5). */
  titles: FinanceTitlesBackend<Tx>;
  store: ReconciliationRepository<Tx>;
  reader: ReconciliationReader<Tx>;
  /** Saldo do razão da conta (B6: saldo inicial + caixa). */
  cashFlow: CashFlowRepository<Tx>;
}

export interface ReconciliationApiContext {
  scope: FinanceScope;
  actorId: string;
  access: EffectiveAccess;
  /** Grava o evento na trilha da requisição, na transação de banco recebida (ou direto, em memória). */
  audit: (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
}

export type ReconciliationHandlerDeps = {
  backend: ReconciliationApiBackend<unknown>;
  contextOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Promise<ReconciliationApiContext>;
  now?: () => Date;
  /** F3-FIX10: nome de exibição de quem conciliou/desfez. Sem ele, `byName` sai null. */
  actorNames?: (actorIds: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;
};

type ApiErrorCode = 'FINANCE_BANK_ACCOUNT_NOT_FOUND' | 'FINANCE_SCOPE_DENIED' | 'RECONCILIATION_GLOBAL_RULE_DENIED';
const API_ERRORS: Record<ApiErrorCode, { status: number; message: string }> = {
  FINANCE_BANK_ACCOUNT_NOT_FOUND: { status: 404, message: 'Conta bancária não encontrada nesta empresa (ou fora das contas do seu perfil).' },
  FINANCE_SCOPE_DENIED: { status: 403, message: 'O centro de custo está fora do escopo do seu perfil.' },
  RECONCILIATION_GLOBAL_RULE_DENIED: {
    status: 403,
    message: 'Regra sem conta vale para todas as contas da empresa: só quem vê todas as contas cria, altera ou desativa. Escolha uma das suas contas para a regra.',
  },
};

export class ReconciliationApiError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ApiErrorCode, message?: string) {
    super(message ?? API_ERRORS[code].message);
    this.name = 'ReconciliationApiError';
    this.statusCode = API_ERRORS[code].status;
  }
}

const RULE_ID_INFO = 'dz23:fin-reconciliation-rule-api:v1';
/** Conciliações por linha na trilha da lista (a mais nova primeiro). */
export const MAX_TRAIL_PER_LINE = 10;
const lower = (value: string) => value.toLowerCase();
const invalid = (message: string) => new ReconciliationError('RECONCILIATION_INPUT_INVALID', message);

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}

/** Contas que o perfil vê: dono e escopo `all` → todas; lista → só ela; malformado → nenhuma. */
export function visibleBankAccounts(access: EffectiveAccess): 'all' | string[] {
  if (access.isOwner === true) return 'all';
  const ids = access.scopes?.bankAccountIds;
  if (ids === 'all') return 'all';
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').map(lower) : [];
}

function accountVisible(access: EffectiveAccess, bankAccountId: string): boolean {
  const visible = visibleBankAccounts(access);
  return visible === 'all' || visible.includes(lower(bankAccountId));
}

function costCenterVisible(access: EffectiveAccess, costCenterId: string): boolean {
  if (access.isOwner === true) return true;
  const ids = access.scopes?.costCenterIds;
  if (ids === 'all') return true;
  return Array.isArray(ids) && ids.some((id) => typeof id === 'string' && lower(id) === lower(costCenterId));
}

/**
 * Ler: regra sem conta (global) aparece a todos, porque vale também para as contas de cada um (a sugestão e a
 * conciliação automática da conta dele usam essa regra). MUDAR é outra coisa — ver `assertRuleWritable`.
 */
const ruleVisible = (access: EffectiveAccess, rule: ReconciliationRule) => rule.bankAccountId === null || accountVisible(access, rule.bankAccountId);

/**
 * F3-FIX5: regra GLOBAL (sem conta) age em TODAS as contas, inclusive as que o perfil não vê (a conciliação
 * automática da D4 a aplica em qualquer conta). Criar, alterar, desativar ou tornar global exige o escopo
 * `all` de contas; senão 403 (a regra existe e ele a vê, então não é 404).
 */
function assertGlobalRuleAllowed(access: EffectiveAccess): void {
  if (visibleBankAccounts(access) !== 'all') throw new ReconciliationApiError('RECONCILIATION_GLOBAL_RULE_DENIED');
}

/** O corpo da criação, já normalizado, bate com a regra gravada por aquela chave? */
function sameRuleBody(rule: ReconciliationRule, body: {
  matchText: string; direction: FinanceDirection; bankAccountId: string | null; amountMinCents: number | null; amountMaxCents: number | null;
  partyId: string | null; categoryId: string; costCenterId: string | null; action: ReconciliationRule['action'];
}): boolean {
  const id = (value: string | null) => (value === null ? null : lower(value));
  return rule.matchText === body.matchText && rule.direction === body.direction && id(rule.bankAccountId) === id(body.bankAccountId)
    && rule.amountMinCents === body.amountMinCents && rule.amountMaxCents === body.amountMaxCents && id(rule.partyId) === id(body.partyId)
    && id(rule.categoryId) === id(body.categoryId) && id(rule.costCenterId) === id(body.costCenterId) && rule.action === body.action;
}

function lineView(line: ReconciliationLine) {
  return {
    id: line.id, bankAccountId: line.bankAccountId, postedOn: line.postedOn, amountCents: line.amountCents, description: line.description,
    counterpartyName: line.counterpartyName, counterpartyDocument: line.counterpartyDocument, status: line.status, duplicateOf: line.duplicateOf,
    twinId: line.twinId, source: line.source,
  };
}

/** O que foi feito, por quem e quando (e, se desfeita, o motivo, quem e quando). */
function trailView(record: ReconciliationRecord, names: ReadonlyMap<string, string | null> = new Map()) {
  return {
    id: record.id, groupId: record.groupId, kind: record.kind, auto: record.auto, ruleId: record.ruleId, confidence: record.confidence, note: record.note,
    // F3-FIX10: `byName` = nome de exibição (null para o sistema ou sem nome).
    by: record.createdBy, byName: names.get(record.createdBy) ?? null, at: record.createdAt, items: record.items.map((item) => ({ ...item })),
    undone: record.undone ? { reason: record.undone.reason, at: record.undone.undoneAt, by: record.undone.undoneBy, byName: names.get(record.undone.undoneBy) ?? null } : null,
  };
}

function reconciliationView(view: ReconciliationView | ReconciliationRecord) {
  const { idempotencyKey: _key, ...rest } = view as ReconciliationRecord & { replayed?: boolean };
  const { replayed: _replayed, ...record } = rest as typeof rest & { replayed?: boolean };
  return record;
}

function ruleAudit(rule: ReconciliationRule) {
  return {
    matchText: rule.matchText, direction: rule.direction, bankAccountId: rule.bankAccountId, amountMinCents: rule.amountMinCents, amountMaxCents: rule.amountMaxCents,
    partyId: rule.partyId, categoryId: rule.categoryId, costCenterId: rule.costCenterId, action: rule.action, active: rule.active,
  };
}

function assertRange(min: number | null, max: number | null): void {
  if (min !== null && max !== null && min > max) throw invalid('Faixa de valor: o mínimo não pode passar do máximo.');
}

async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw translateReconciliationError(error);
  }
}

export function reconciliationHandlers(deps: ReconciliationHandlerDeps) {
  const { backend } = deps;
  const titles = backend.titles;
  const now = deps.now ?? (() => new Date());
  const read = (request: FastifyRequest) => deps.contextOf(request, 'workspace:data:read');
  const write = (request: FastifyRequest) => deps.contextOf(request, 'workspace:data:write');
  const actorOf = (context: ReconciliationApiContext): ReconciliationActor => ({ actorId: context.actorId, access: context.access });
  const auditTx = (tx: unknown) => titles.auditTransaction(tx);

  /** Serviço da D4 montado para a requisição: razão e conciliação gravam a trilha presa a ela. */
  const serviceFor = (context: ReconciliationApiContext): ReconciliationService<unknown> => {
    const audit: FinanceLedgerAuditWriter<unknown> = (event, tx) => context.audit(event, auditTx(tx));
    const savepoint = <T>(tx: unknown, work: (inner: unknown) => Promise<T>) => titles.savepoint(tx, work);
    const ledger = new FinanceLedgerService<unknown>({ ledger: titles.ledger, setup: titles.setup, parties: titles.parties, audit, savepoint, now });
    return new ReconciliationService<unknown>({
      store: backend.store, ledgerRepository: titles.ledger, ledger, audit, savepoint, now,
      transaction: (scope, work) => titles.transaction(scope, work),
    });
  };

  /** A conta existe na empresa e está no escopo do perfil; senão 404 (a mesma resposta das duas). */
  const requireVisibleAccount = async (tx: unknown, context: ReconciliationApiContext, bankAccountId: string): Promise<FinanceBankAccount> => {
    if (!isReconciliationUuid(bankAccountId) || !accountVisible(context.access, bankAccountId)) throw new ReconciliationApiError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    const account = (await titles.setup.listBankAccounts(tx, context.scope)).find((item) => lower(item.id) === lower(bankAccountId));
    if (!account) throw new ReconciliationApiError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    return account;
  };

  /** Regra visível (existe e a conta dela está no escopo); senão 404. */
  const requireVisibleRule = async (tx: unknown, context: ReconciliationApiContext, id: string): Promise<ReconciliationRule> => {
    const rule = isReconciliationUuid(id) ? await backend.store.findRule(tx, context.scope, id) : null;
    if (!rule || !ruleVisible(context.access, rule)) throw new ReconciliationError('RECONCILIATION_RULE_NOT_FOUND');
    return rule;
  };

  /** A pessoa existe nesta empresa e está ao alcance de quem pede. */
  const partyReached = async (tx: unknown, context: ReconciliationApiContext, partyId: string): Promise<boolean> => {
    const party = await titles.parties.find(tx, context.scope, partyId);
    return party !== null && partyReach(context.actorId, context.access, context.scope)(party);
  };

  /** Categoria ativa do tipo da direção, centro ativo no escopo do perfil, pessoa desta empresa. */
  const assertRuleRefs = async (tx: unknown, context: ReconciliationApiContext, refs: {
    direction: FinanceDirection; categoryId?: string | undefined; costCenterId?: string | null | undefined; partyId?: string | null | undefined;
  }): Promise<void> => {
    if (refs.categoryId !== undefined) {
      const kind = refs.direction === 'receber' ? 'receita' : 'despesa';
      const categories = await titles.setup.listCategories(tx, context.scope, { kind });
      if (!categories.some((category) => lower(category.id) === lower(refs.categoryId!) && category.active)) {
        throw invalid(`Categoria: escolha uma categoria ativa de ${kind} desta empresa (a regra de ${refs.direction === 'receber' ? 'entrada' : 'saída'} lança ${kind}).`);
      }
    }
    if (refs.costCenterId !== undefined && refs.costCenterId !== null) {
      const centers = await titles.setup.listCostCenters(tx, context.scope);
      if (!centers.some((center) => lower(center.id) === lower(refs.costCenterId!) && center.active)) throw invalid('Centro de custo: escolha um centro ativo desta empresa.');
      if (!costCenterVisible(context.access, refs.costCenterId)) throw new ReconciliationApiError('FINANCE_SCOPE_DENIED');
    }
    if (refs.partyId !== undefined && refs.partyId !== null && !(await partyReached(tx, context, refs.partyId))) throw invalid('Pessoa: não encontrada nesta empresa.');
  };

  const created = (reply: FastifyReply, request: FastifyRequest, view: ReconciliationView) =>
    reply.status(view.replayed ? 200 : 201).send(successResponse({ reconciliation: reconciliationView(view), replayed: view.replayed }, request.id));

  /** Ação de conciliação numa transação da empresa. */
  const reconcile = async (request: FastifyRequest, work: (service: ReconciliationService<unknown>, tx: unknown, actor: ReconciliationActor, scope: FinanceScope) => Promise<ReconciliationView>) => {
    const context = await write(request);
    const service = serviceFor(context);
    return titles.transaction(context.scope, (tx) => work(service, tx, actorOf(context), context.scope));
  };

  return {
    list: async (request: FastifyRequest) => {
      const context = await read(request);
      const query = listQuery.parse(request.query ?? {});
      const data = await titles.transaction(context.scope, async (tx) => {
        let bankAccountIds: 'all' | readonly string[] = visibleBankAccounts(context.access);
        if (query.bankAccountId !== undefined) bankAccountIds = [lower((await requireVisibleAccount(tx, context, query.bankAccountId)).id)];
        const page = await backend.reader.listLines(tx, context.scope, { bankAccountIds, status: query.status, from: query.from, to: query.to, page: query.page, pageSize: query.pageSize });
        const pending = page.items.filter((line) => line.status === 'pendente').map((line) => line.id);
        const suggestions = pending.length > 0
          ? await serviceFor(context).suggestions(tx, context.scope, reconciliationVisibilityOf(actorOf(context)), pending)
          : new Map();
        const trails = await backend.reader.trails(tx, context.scope, page.items.map((line) => line.id));
        const actorIds = [...trails.values()].flat().flatMap((record) => [record.createdBy, ...(record.undone ? [record.undone.undoneBy] : [])]);
        const names = deps.actorNames && actorIds.length > 0 ? await deps.actorNames(actorIds) : new Map<string, string | null>();
        return {
          items: page.items.map((line) => ({ ...lineView(line), suggestions: suggestions.get(line.id) ?? [], trail: (trails.get(line.id) ?? []).map((record) => trailView(record, names)) })),
          total: page.total, page: query.page, pageSize: query.pageSize,
        };
      });
      return successResponse(data, request.id);
    },

    summary: async (request: FastifyRequest) => {
      const context = await read(request);
      const query = summaryQuery.parse(request.query ?? {});
      const data = await titles.transaction(context.scope, async (tx) => {
        const account = await requireVisibleAccount(tx, context, query.bankAccountId);
        const accountId = lower(account.id);
        const pending = await backend.reader.pendingTotals(tx, context.scope, accountId);
        const statement = await backend.reader.latestStatementBalance(tx, context.scope, accountId);
        // O razão na MESMA data do saldo do extrato (sem extrato: hoje, no fuso da empresa). A conta inteira: o saldo do banco
        // já mostra o total da conta, então comparar com o razão inteiro não revela nada a mais.
        const ledgerOn = statement?.on ?? businessToday(now(), await businessTimeZoneOf(titles.setup, tx, context.scope));
        const balances = await new CashFlowService<unknown>({ repository: backend.cashFlow, now })
          .balances(tx, context.scope, { bankAccountIds: [accountId], costCenterIds: 'all', directions: { receber: {}, pagar: {} } }, { date: ledgerOn });
        const ledgerBalanceCents = balances.accounts.find((row) => lower(row.bankAccountId) === accountId)?.balanceCents ?? 0;
        return {
          bankAccountId: accountId,
          pendingCount: pending.count,
          pendingInCents: pending.inCents,
          pendingOutCents: pending.outCents,
          statementBalanceCents: statement?.cents ?? null,
          statementBalanceOn: statement?.on ?? null,
          ledgerBalanceCents,
          ledgerBalanceOn: ledgerOn,
          differenceCents: statement ? statement.cents - ledgerBalanceCents : null,
        };
      });
      return successResponse(data, request.id);
    },

    confirm: async (request: FastifyRequest, reply: FastifyReply) => {
      const body = confirmBody.parse(request.body ?? {});
      const { installments, ...rest } = exact(body);
      const input = {
        ...rest,
        ...(installments ? { installments: installments.map((item) => ({ installmentId: item.installmentId, principalCents: item.principalCents,
          fineCents: item.fineCents ?? 0, interestCents: item.interestCents ?? 0, discountCents: item.discountCents ?? 0 })) } : {}),
      };
      return created(reply, request, await reconcile(request, (service, tx, actor, scope) => service.confirm(tx, actor, scope, input)));
    },

    createTitle: async (request: FastifyRequest, reply: FastifyReply) => {
      const body = createTitleBody.parse(request.body ?? {});
      const context = await write(request);
      return created(reply, request, await titles.transaction(context.scope, async (tx) => {
        if (body.partyId && !(await partyReached(tx, context, body.partyId))) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
        return serviceFor(context).createTitleAndReconcile(tx, actorOf(context), context.scope, exact(body));
      }));
    },

    transfer: async (request: FastifyRequest, reply: FastifyReply) => {
      const body = transferBody.parse(request.body ?? {});
      return created(reply, request, await reconcile(request, (service, tx, actor, scope) => service.reconcileTransfer(tx, actor, scope, body)));
    },

    ignore: async (request: FastifyRequest, reply: FastifyReply) => {
      const body = ignoreBody.parse(request.body ?? {});
      return created(reply, request, await reconcile(request, (service, tx, actor, scope) => service.ignore(tx, actor, scope, body)));
    },

    batch: async (request: FastifyRequest) => {
      const context = await write(request);
      const body = batchBody.parse(request.body ?? {});
      // Cada item na SUA transação (o serviço abre); o que falhar volta com o código.
      const results = await serviceFor(context).confirmBatch(actorOf(context), context.scope, body.items);
      const okCount = results.filter((item) => item.ok).length;
      return successResponse({ results, okCount, failedCount: results.length - okCount }, request.id);
    },

    undo: async (request: FastifyRequest) => {
      const { id } = idParams.parse(request.params ?? {});
      const body = undoBody.parse(request.body ?? {});
      const view = await reconcile(request, (service, tx, actor, scope) => service.undo(tx, actor, scope, { reconciliationId: id, reason: body.reason ?? '' }));
      return successResponse({ reconciliation: reconciliationView(view) }, request.id);
    },

    /* ------------------------------------------- regras ------------------------------------------ */

    listRules: async (request: FastifyRequest) => {
      const context = await read(request);
      const query = rulesQuery.parse(request.query ?? {});
      const rules = await titles.transaction(context.scope, (tx) => guard(() => backend.store.listRules(tx, context.scope,
        query.active === undefined ? {} : { active: query.active === 'true' })));
      const items = rankRules(rules.filter((rule) => ruleVisible(context.access, rule) && (query.direction === undefined || rule.direction === query.direction)));
      return successResponse({ items, total: items.length }, request.id);
    },

    createRule: async (request: FastifyRequest, reply: FastifyReply) => {
      const context = await write(request);
      const body = createRuleBody.parse(request.body ?? {});
      const matchText = cleanMatchText(body.matchText);
      assertRange(body.amountMinCents ?? null, body.amountMaxCents ?? null);
      const id = deterministicUuid(RULE_ID_INFO, [context.scope.tenantId, context.scope.companyId, body.idempotencyKey]);
      // F3-FIX5: regra sem conta só com o escopo de todas as contas (antes de qualquer leitura).
      if (body.bankAccountId === undefined) assertGlobalRuleAllowed(context.access);
      const wanted = {
        matchText, direction: body.direction, bankAccountId: body.bankAccountId ?? null, amountMinCents: body.amountMinCents ?? null,
        amountMaxCents: body.amountMaxCents ?? null, partyId: body.partyId ?? null, categoryId: body.categoryId, costCenterId: body.costCenterId ?? null,
        action: body.action ?? 'sugerir',
      } as const;
      const result = await titles.transaction(context.scope, (tx) => guard(async () => {
        // Idempotente pela chave; F3-FIX5: a mesma chave com OUTRO corpo → 422 IDEMPOTENCY_KEY_REUSED (o contrato).
        // Compara com a regra como está agora: se ela foi editada depois, repetir a criação antiga também recusa.
        const replay = async () => {
          const existing = await backend.store.findRule(tx, context.scope, id);
          if (existing && !ruleVisible(context.access, existing)) throw new ReconciliationError('RECONCILIATION_RULE_NOT_FOUND');
          if (existing && !sameRuleBody(existing, wanted)) throw new ReconciliationError('IDEMPOTENCY_KEY_REUSED');
          return existing;
        };
        const existing = await replay();
        if (existing) return { rule: existing, replayed: true };
        const bankAccountId = body.bankAccountId === undefined ? null : lower((await requireVisibleAccount(tx, context, body.bankAccountId)).id);
        await assertRuleRefs(tx, context, { direction: body.direction, categoryId: body.categoryId, costCenterId: body.costCenterId, partyId: body.partyId });
        if (await backend.store.findActiveRule(tx, context.scope, { bankAccountId, direction: body.direction, matchText })) {
          throw new ReconciliationError('RECONCILIATION_RULE_DUPLICATE');
        }
        try {
          await titles.savepoint(tx, (inner) => backend.store.insertRule(inner, context.scope, {
            id, bankAccountId, matchText, direction: body.direction, amountMinCents: body.amountMinCents ?? null, amountMaxCents: body.amountMaxCents ?? null,
            partyId: body.partyId ? lower(body.partyId) : null, categoryId: lower(body.categoryId), costCenterId: body.costCenterId ? lower(body.costCenterId) : null,
            action: body.action ?? 'sugerir', active: true, createdFromReconciliationId: null, createdBy: context.actorId,
          }));
        } catch (error) {
          // Outra requisição com a MESMA chave gravou primeiro: devolve a dela.
          const winner = await replay();
          if (winner) return { rule: winner, replayed: true };
          throw error;
        }
        const rule = (await backend.store.findRule(tx, context.scope, id))!;
        await context.audit({ action: 'reconciliation.rule_created', resource: 'fin_reconciliation_rules', recordId: id, summary: `Regra de conciliação criada: "${matchText}"`,
          after: ruleAudit(rule), scope: context.scope }, auditTx(tx));
        return { rule, replayed: false };
      }));
      return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
    },

    patchRule: async (request: FastifyRequest) => {
      const context = await write(request);
      const { id } = idParams.parse(request.params ?? {});
      const body = patchRuleBody.parse(request.body ?? {});
      const rule = await titles.transaction(context.scope, (tx) => guard(async () => {
        const before = await requireVisibleRule(tx, context, id);
        const patch: RulePatch = { updatedBy: context.actorId };
        if (body.matchText !== undefined) patch.matchText = cleanMatchText(body.matchText);
        if (body.bankAccountId !== undefined) {
          patch.bankAccountId = body.bankAccountId === null ? null : lower((await requireVisibleAccount(tx, context, body.bankAccountId)).id);
        }
        // F3-FIX5: mexer em regra global, ou tornar uma regra global, só com o escopo de todas as contas.
        if (before.bankAccountId === null || patch.bankAccountId === null) assertGlobalRuleAllowed(context.access);
        if (body.amountMinCents !== undefined) patch.amountMinCents = body.amountMinCents;
        if (body.amountMaxCents !== undefined) patch.amountMaxCents = body.amountMaxCents;
        if (body.partyId !== undefined) patch.partyId = body.partyId === null ? null : lower(body.partyId);
        if (body.categoryId !== undefined) patch.categoryId = lower(body.categoryId);
        if (body.costCenterId !== undefined) patch.costCenterId = body.costCenterId === null ? null : lower(body.costCenterId);
        if (body.action !== undefined) patch.action = body.action;
        assertRange(patch.amountMinCents !== undefined ? patch.amountMinCents : before.amountMinCents, patch.amountMaxCents !== undefined ? patch.amountMaxCents : before.amountMaxCents);
        await assertRuleRefs(tx, context, { direction: before.direction, categoryId: body.categoryId, costCenterId: body.costCenterId,
          // A pessoa que a regra já tem segue valendo.
          partyId: body.partyId?.toLowerCase() === before.partyId?.toLowerCase() ? undefined : body.partyId });
        const after = await titles.savepoint(tx, (inner) => backend.store.updateRule(inner, context.scope, before.id, patch));
        if (!after) throw new ReconciliationError('RECONCILIATION_RULE_NOT_FOUND');
        await context.audit({ action: 'reconciliation.rule_updated', resource: 'fin_reconciliation_rules', recordId: before.id, summary: `Regra de conciliação alterada: "${after.matchText}"`,
          before: ruleAudit(before), after: ruleAudit(after), scope: context.scope }, auditTx(tx));
        return after;
      }));
      return successResponse({ rule }, request.id);
    },

    deactivateRule: async (request: FastifyRequest) => {
      const context = await write(request);
      const { id } = idParams.parse(request.params ?? {});
      emptyBody.parse(request.body ?? {});
      const rule = await titles.transaction(context.scope, (tx) => guard(async () => {
        const before = await requireVisibleRule(tx, context, id);
        if (before.bankAccountId === null) assertGlobalRuleAllowed(context.access);
        if (!before.active) return before;
        const after = await backend.store.updateRule(tx, context.scope, before.id, { active: false, updatedBy: context.actorId });
        if (!after) throw new ReconciliationError('RECONCILIATION_RULE_NOT_FOUND');
        await context.audit({ action: 'reconciliation.rule_deactivated', resource: 'fin_reconciliation_rules', recordId: before.id,
          summary: `Regra de conciliação desativada: "${before.matchText}"`, before: ruleAudit(before), after: ruleAudit(after), scope: context.scope }, auditTx(tx));
        return after;
      }));
      return successResponse({ rule }, request.id);
    },
  };
}

