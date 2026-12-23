import { businessDateOf, DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { buildAccountingEvent, competenceOf } from '../../accounting-events/index.js';
import { FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import { lockTitles } from '../../finance/ledger/lock-titles.js';
import { defaultCategoryId } from '../../finance/setup/index.js';
import { FINANCE_SYSTEM_CATEGORIES } from '../../finance/setup/system-categories.js';
import { postgresPayablesBackend } from '../payables/payables.backend.js';
import { PurchaseReturnError } from './return.errors.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceActor, FinanceLedgerServiceDeps, NoCashSettlementFacts } from '../../finance/ledger/ledger.service.js';
import type { PurchaseActorContext, PurchaseScope } from '../purchases.types.js';
import type { PurchaseReturnFinanceInput, PurchaseReturnFinancePort, PurchaseReturnFinanceResult } from './return.types.js';

/**
 * F5-C5: o efeito da devolução de compra no título, pelo MESMO mecanismo da devolução da F3 (ADR-0006 §2.4; papel "crédito
 * do fornecedor"), sem editar o financeiro:
 *
 * 1. Abatimento: nas parcelas em aberto (aberta/parcial) da conta a pagar ATIVA do recebimento, por baixa SEM caixa (fonte
 *    `devolucao`, sem conta bancária, referência = id da devolução) até o aberto, repartido pelo aberto de cada parcela
 *    (`allocateProportionally`, maior resto), com competência na categoria de sistema "Devoluções de notas fiscais" na data
 *    de hoje da empresa. A F3 trava a parcela (`FOR UPDATE`): é o T6 da ADR-0007 §2.9 (documento vinculado).
 * 2. O que passar do aberto (ou tudo, se a conta já foi paga ou o recebimento não tem conta): CRÉDITO DO FORNECEDOR como
 *    título A RECEBER do fornecedor (origem `compra`, `origin_ref` = id da devolução; a origem `compra` exige um uuid e o
 *    índice único da C4 é por `origin_ref`, então não colide com a conta do recebimento), vencendo hoje, na categoria de
 *    receita "Outras receitas" do plano padrão (a F3 exige categoria de receita no título a receber; a classificação contábil
 *    fina — estorno de custo — fica com o contador/F8). A pessoa recebe o dinheiro ou usa como abatimento numa compra futura.
 *
 * Idempotente pela devolução: baixas com id `deterministicUuid('dz23:f5:purchase-return-finance:v1', [inquilino, empresa,
 * devolução, parcela])` e o crédito com a chave `purchase-return-credit:<devolução>` (repetir não lança de novo). Valor 0
 * → nada (`sem_valor`). Nenhuma linha de caixa.
 */
export const PURCHASE_RETURN_FINANCE_ID_INFO = 'dz23:f5:purchase-return-finance:v1';
export const PURCHASE_RETURN_CREDIT_KEY_PREFIX = 'purchase-return-credit:';

export interface PurchaseReturnFinanceDeps<Tx> {
  /** O razão da F3 (a trilha vem do contexto da requisição). */
  ledger: Omit<FinanceLedgerServiceDeps<Tx>, 'audit'>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Cria o plano padrão do financeiro da empresa (idempotente) quando ela ainda não tem nenhuma categoria de receita. */
  provision?(tx: Tx, scope: PurchaseScope): Promise<void>;
  now?: () => Date;
}

export class FinancePurchaseReturnAdapter<Tx = unknown> implements PurchaseReturnFinancePort<Tx> {
  private readonly now: () => Date;

  constructor(private readonly deps: PurchaseReturnFinanceDeps<Tx>) {
    this.now = deps.now ?? (() => new Date());
  }

  private ledgerFor(ctx: PurchaseActorContext): FinanceLedgerService<Tx> {
    return new FinanceLedgerService<Tx>({ ...this.deps.ledger, audit: (event, transaction) => ctx.audit(event, this.deps.auditTransaction(transaction)) });
  }

  private async today(tx: Tx, scope: PurchaseScope): Promise<string> {
    const zone = await this.deps.ledger.setup.businessTimeZone?.(tx, scope);
    return businessDateOf(this.now(), isBusinessTimeZone(zone) ? zone : DEFAULT_BUSINESS_TIME_ZONE);
  }

  /** Parcelas em aberto da conta a pagar ATIVA (ordem do número); vazio se paga, cancelada, a receber ou inexistente. */
  private async opens(tx: Tx, scope: PurchaseScope, payableDocumentId: string) {
    const aggregate = await this.deps.ledger.ledger.findDocument(tx, scope, payableDocumentId);
    if (!aggregate || aggregate.document.direction !== 'pagar' || aggregate.document.status !== 'ativo') return { aggregate, opens: [] };
    const opens = aggregate.installments
      .filter((row) => (row.status === 'aberta' || row.status === 'parcial') && row.amountCents - row.paidCents > 0)
      .sort((left, right) => left.number - right.number)
      .map((row) => ({ installmentId: row.id, openCents: row.amountCents - row.paidCents }));
    return { aggregate, opens };
  }

  /**
   * Categoria do crédito do fornecedor: título a RECEBER pede categoria de receita (a F3 recusa outra). "Outras receitas" do
   * plano padrão; senão a primeira receita ativa que não é de venda nem financeira; sem nenhuma → 409 (nada é gravado).
   */
  private async creditCategory(tx: Tx, scope: PurchaseScope): Promise<string> {
    const setup = this.deps.ledger.setup;
    let categories = await setup.listCategories(tx, scope, { kind: 'receita', active: true });
    if (categories.length === 0 && this.deps.provision) {
      await this.deps.provision(tx, scope);
      categories = await setup.listCategories(tx, scope, { kind: 'receita', active: true });
    }
    const preferred = defaultCategoryId(scope, 'outras_receitas');
    if (categories.some((category) => category.id === preferred)) return preferred;
    const others = categories.filter((category) => category.dreGroup === 'outras_receitas')
      .sort((left, right) => left.position - right.position || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    if (!others[0]) throw new PurchaseReturnError('PURCHASE_RETURN_CREDIT_CATEGORY_MISSING');
    return others[0].id;
  }

  async openCents(tx: Tx, scope: PurchaseScope, payableDocumentId: string): Promise<number> {
    const { opens } = await this.opens(tx, scope, payableDocumentId);
    return opens.reduce((sum, row) => sum + row.openCents, 0);
  }

  async record(tx: Tx, ctx: PurchaseActorContext, input: PurchaseReturnFinanceInput): Promise<PurchaseReturnFinanceResult> {
    if (input.amountCents <= 0) return { outcome: 'sem_valor', abatedCents: 0, supplierCreditCents: 0, creditDocumentId: null };
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const ledger = this.ledgerFor(ctx);
    const actor: FinanceActor = { actorId: ctx.actorId, access: 'system', via: 'api' };
    const today = await this.today(tx, scope);
    const returnRef = input.returnId.toLowerCase();

    // 1. Abatimento nas parcelas em aberto da conta do recebimento.
    // FIX-F6-RISCO: com a conta travada; um pagamento no meio vira crédito do fornecedor em vez de desfazer a devolução.
    if (input.payableDocumentId) await lockTitles(this.deps.ledger.ledger, tx, scope, [input.payableDocumentId]);
    const { opens } = input.payableDocumentId ? await this.opens(tx, scope, input.payableDocumentId) : { opens: [] };
    const totalOpen = opens.reduce((sum, row) => sum + row.openCents, 0);
    const abated = Math.min(input.amountCents, totalOpen);
    const shares = abated > 0 ? allocateProportionally(abated, opens.map((row) => row.openCents)) : [];
    for (const [index, open] of opens.entries()) {
      const amount = shares[index] ?? 0;
      if (amount <= 0) continue;
      await ledger.recordNoCashSettlement(tx, actor, scope, {
        id: deterministicUuid(PURCHASE_RETURN_FINANCE_ID_INFO, [scope.tenantId, scope.companyId, returnRef, open.installmentId.toLowerCase()]),
        installmentId: open.installmentId, source: 'devolucao', sourceRef: returnRef, amountCents: amount, paidOn: today,
        categoryKey: FINANCE_SYSTEM_CATEGORIES.returns.key, event: (facts) => this.abatementEvent(scope, ctx.actorId, facts),
      });
    }

    // 2. O resto vira crédito do fornecedor (título a receber).
    const rest = input.amountCents - abated;
    let creditDocumentId: string | null = null;
    if (rest > 0) {
      const categoryId = await this.creditCategory(tx, scope);
      const view = await ledger.createDocument(tx, actor, scope, {
        direction: 'receber', partyId: input.supplierPartyId, description: 'Crédito do fornecedor por devolução de compra', competenceDate: today,
        origin: 'compra', originRef: returnRef, ownerId: ctx.actorId, allocations: [{ categoryId, amountCents: rest }],
        installments: [{ dueDate: today, amountCents: rest }], fineBp: 0, interestMonthlyBp: 0, idempotencyKey: `${PURCHASE_RETURN_CREDIT_KEY_PREFIX}${returnRef}`,
        notes: `Devolução de compra ${returnRef} do recebimento ${input.receiptId}: receba do fornecedor ou use como abatimento numa compra futura.`,
      });
      creditDocumentId = view.document.id;
    }
    const outcome = abated > 0 && rest > 0 ? 'misto' : abated > 0 ? 'abatimento' : 'credito_fornecedor';
    return { outcome, abatedCents: abated, supplierCreditCents: rest, creditDocumentId };
  }

  /**
   * Evento do abatimento: `finance.settlement.created` sem conta, só competência; papel `desconto` (como o abatimento da
   * devolução da F3; a F8 classifica pela origem `devolucao_compra` em `refs`).
   */
  private abatementEvent(scope: PurchaseScope, actorId: string, facts: NoCashSettlementFacts) {
    const { settlement, document, entries } = facts;
    return buildAccountingEvent(scope, {
      type: 'finance.settlement.created', occurredOn: settlement.paidOn, competence: competenceOf(settlement.paidOn),
      source: { domain: 'finance', entity: 'fin_settlements', entityId: settlement.id, eventId: settlement.id.toLowerCase() }, direction: document.direction,
      lines: entries.map((entry) => ({ role: 'desconto' as const, amountCents: entry.amountCents, basis: entry.basis, categoryId: entry.categoryId, costCenterId: entry.costCenterId,
        bankAccountId: null, ledgerEntryId: entry.id })),
      refs: { documentId: document.id, installmentIds: [settlement.installmentId.toLowerCase()], settlementId: settlement.id.toLowerCase(), partyId: document.partyId,
        origin: 'devolucao_compra' },
      actor: { actorId, actorKind: 'user' }, auditAction: 'finance.settlement.create',
    });
  }
}

/** A porta no Postgres (junção do `app.ts`): o razão da F3 pela `tx` de quem chama (nenhuma conexão própria). */
export function postgresPurchaseReturnFinance(options: { now?: () => Date } = {}): FinancePurchaseReturnAdapter<DatabaseTransaction> {
  const backend = postgresPayablesBackend();
  return new FinancePurchaseReturnAdapter<DatabaseTransaction>({ ledger: backend.ledger, auditTransaction: backend.auditTransaction,
    ...(backend.provision ? { provision: backend.provision } : {}), ...(options.now ? { now: options.now } : {}) });
}
