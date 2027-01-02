import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { allocateProportionally } from '../../../../shared/src/money.js';

import { accountingEventId, buildAccountingEvent } from '../../accounting-events/index.js';
import { isLedgerUuid } from '../ledger/ledger.types.js';
import { lockTitles } from '../ledger/lock-titles.js';
import { FINANCE_SYSTEM_CATEGORIES, SALE_TAX_CATEGORIES } from '../setup/system-categories.js';
import { FISCAL_FINANCE_ACTOR, FinanceContractError } from '../withholding/withholding.service.js';
import { RETURN_ID_INFO, returnAbatementDraft, returnAbatementEvent } from './return.service.js';

import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { FinanceActor, FinanceLedgerService } from '../ledger/ledger.service.js';
import type { DocumentAggregate, FinanceScope, InstallmentRow, LateFactKind, LateFactSubject, SettlementRow } from '../ledger/ledger.types.js';
import type { FinanceSetupRepository } from '../setup/setup.repository.js';
import type { FiscalTitleResolver } from './return.service.js';

/**
 * R27 DIN-1 (PEND-216 e PEND-162; regra 1 de MESMO-NUMERO): a nota de devolução foi cancelada, então o efeito que ela teve no financeiro
 * (`FinanceReturnService`) é desfeito, na transação de quem registra o cancelamento.
 *
 * - Abatimento no título da venda: estornado; o valor volta a ficar em aberto.
 * - Crédito do cliente sem uso: cancelado. Usado em parte: o que resta é abatido e a parte usada vira pendência com o valor.
 * - Crédito já pago ou usado: nada se apaga; vira pendência `credito_usado` com o valor, para a pessoa acertar com o cliente.
 * - Parcela renegociada, cancelada ou num pagamento em andamento: pendência `estorno_pendente`; o cancelamento da nota não trava.
 *
 * O dia de cada lançamento é o do cancelamento, pela regra única de `period-lock/reversal-date.ts`. O que falta fazer é sempre calculado
 * pelo estado atual dos títulos: repetir o aviso não lança de novo. `plan` é a prévia da rotina das já canceladas: faz cada acerto num ponto de
 * salvamento e o desfaz, para dizer o mesmo que a gravação (inclusive o que vira pendência). Nada dela fica gravado.
 *
 * Parcela que estava quitada e volta a ficar em aberto depois do vencimento passa a vencer no dia do estorno: até ali o cliente não devia nada.
 */
export type ReturnCancellationInput = {
  fiscalDocumentId: string; originalDocumentId: string;
  /** O dia do cancelamento homologado. Padrão: hoje. */
  happenedOn?: string;
  /** Por que o efeito é desfeito. Padrão: a nota de devolução foi cancelada. */
  reason?: string;
  /** Quem cancelou, quando foi uma pessoa: responsável pela pendência se o título da venda não tiver outro. */
  cancelledBy: string | null;
};

type Pending = { kind: Exclude<LateFactKind, 'fato_atrasado'>; subjectKind: LateFactSubject; subjectId: string; documentId: string; amountCents: number };
type Step =
  | { action: 'estornar'; original: SettlementRow; aggregate: DocumentAggregate; amountCents: number }
  | { action: 'cancelar' | 'abater'; installment: InstallmentRow; aggregate: DocumentAggregate; amountCents: number }
  | { action: 'pendencia'; fact: Pending; direction: 'receber' | 'pagar'; amountCents: number };

/** Centavos por tipo de acerto. */
export type ReturnCancellationTotals = { reversedCents: number; cancelledCreditCents: number; usedCreditCents: number; blockedCents: number };

export interface FinanceReturnCancellationServiceDeps<Tx> {
  ledger: FinanceLedgerService<Tx>;
  repository: FinanceLedgerRepository<Tx>;
  titles: FiscalTitleResolver<Tx>;
  setup: Pick<FinanceSetupRepository<Tx>, 'listCategories'>;
  actor?: FinanceActor;
}

const REASON = 'Nota de devolução cancelada (protocolo do evento de cancelamento).';
const RESOLVED = 'O valor foi desfeito pelo sistema depois do cancelamento da nota de devolução.';
/** A parcela não aceita o estorno agora: a pessoa resolve antes. */
const BLOCKED = new Set(['INSTALLMENT_IN_PAYMENT_BATCH', 'INSTALLMENT_IN_SCHEDULED_PAYMENT', 'INSTALLMENT_STATUS_INVALID', 'INSTALLMENT_NOT_OPEN']);

/** Desfaz o ponto de salvamento da prévia. */
class PlanDone extends Error {}

const noTotals = (): ReturnCancellationTotals => ({ reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 });

export class FinanceReturnCancellationService<Tx = unknown> {
  private readonly actor: FinanceActor;

  constructor(private readonly deps: FinanceReturnCancellationServiceDeps<Tx>) {
    this.actor = deps.actor ?? FISCAL_FINANCE_ACTOR;
  }

  /** O que ainda falta desfazer desta nota, com a mesma decisão da gravação; nada fica gravado. Tudo zero = nada a fazer. */
  async plan(tx: Tx, scope: FinanceScope, fiscalDocumentId: string): Promise<ReturnCancellationTotals> {
    const ref = this.reference(fiscalDocumentId);
    const totals = noTotals();
    for (const step of await this.steps(tx, scope, ref, await this.titlesOf(tx, scope, ref))) {
      const blocked = step.action === 'pendencia' ? step.fact.kind === 'estorno_pendente' : !await this.tryStep(tx, async (inner) => {
        await this.apply(inner, scope, step, ref, ref, undefined, REASON);
        throw new PlanDone();
      });
      addTo(totals, step, blocked);
    }
    return totals;
  }

  /** Trava, na ordem única do projeto, os títulos de várias notas de uma vez (a rotina das já canceladas). */
  async lock(tx: Tx, scope: FinanceScope, fiscalDocumentIds: readonly string[]): Promise<void> {
    const ids = new Set<string>();
    for (const id of fiscalDocumentIds) for (const documentId of await this.titlesOf(tx, scope, this.reference(id))) ids.add(documentId);
    await lockTitles(this.deps.repository, tx, scope, [...ids].sort());
  }

  async undoReturn(tx: Tx, scope: FinanceScope, input: ReturnCancellationInput): Promise<ReturnCancellationTotals> {
    const ref = this.reference(input.fiscalDocumentId);
    const original = this.reference(input.originalDocumentId);
    const documentIds = await this.titlesOf(tx, scope, ref);
    await lockTitles(this.deps.repository, tx, scope, documentIds);
    const totals = noTotals();
    const steps = await this.steps(tx, scope, ref, documentIds);
    if (steps.length === 0) return totals;
    const owner = await this.ownerOf(tx, scope, original, input.cancelledBy);
    const factDate = input.happenedOn ?? await this.deps.ledger.businessTodayOf(tx, scope);
    for (const step of steps) {
      if (step.action === 'pendencia') {
        await this.deps.ledger.openPending(tx, this.actor, scope, { ...step.fact, direction: step.direction, factDate, ownerId: owner });
        addTo(totals, step, step.fact.kind === 'estorno_pendente');
        continue;
      }
      const blockedFact = blockedOf(step);
      const blocked = !await this.tryStep(tx, (inner) => this.apply(inner, scope, step, ref, original, input.happenedOn, input.reason ?? REASON));
      if (blocked) await this.deps.ledger.openPending(tx, this.actor, scope, { ...blockedFact, direction: step.aggregate.document.direction, factDate, ownerId: owner });
      else await this.deps.ledger.resolvePending(tx, this.actor, scope, blockedFact, RESOLVED);
      addTo(totals, step, blocked);
    }
    return totals;
  }

  /** Roda o acerto num ponto de salvamento. `false` = a parcela não aceita agora (nada do acerto ficou). */
  private async tryStep(tx: Tx, work: (inner: Tx) => Promise<void>): Promise<boolean> {
    try {
      await this.deps.ledger.attempt(tx, work);
    } catch (error) {
      if (error instanceof PlanDone) return true;
      if (BLOCKED.has((error as { code?: string } | null)?.code ?? '')) return false;
      throw error;
    }
    return true;
  }

  private async apply(tx: Tx, scope: FinanceScope, step: Exclude<Step, { action: 'pendencia' }>, ref: string, originalDocumentId: string, happenedOn: string | undefined,
    reason: string): Promise<void> {
    const { ledger, repository } = this.deps;
    const day = happenedOn === undefined ? {} : { happenedOn };
    if (step.action === 'estornar') {
      const { original } = step;
      const entries = (await repository.listEntries(tx, scope, { settlementId: original.id })).filter((entry) => entry.reversalOf === null);
      await ledger.ensureAccountingEvent(tx, scope, { ...returnAbatementDraft(step.aggregate.document, original, entries, ref, originalDocumentId), type: 'finance.settlement.created' });
      const { settlement } = await ledger.reverseNoCashSettlement(tx, this.actor, scope, { settlementId: original.id, reason, ...day,
        event: (facts) => {
          const draft = returnAbatementDraft(facts.document, facts.reversal, facts.entries, ref, originalDocumentId);
          return buildAccountingEvent(scope, { ...draft, type: 'finance.settlement.reversed', occurredOn: facts.occurredOn, refs: { ...draft.refs, settlementId: original.id },
            reversalOf: accountingEventId(scope, 'finance', original.id), actor: { actorId: this.actor.actorId, actorKind: 'system' }, auditAction: 'finance.settlement.reverse' });
        } });
      const installment = step.aggregate.installments.find((row) => row.id === original.installmentId);
      if (installment?.status === 'paga' && installment.dueDate < settlement.paidOn) {
        await ledger.reschedule(tx, this.actor, scope, { installmentId: installment.id, dueDate: settlement.paidOn, reason: 'O valor voltou a ficar em aberto com o cancelamento da nota de devolução.' });
      }
      return;
    }
    if (step.action === 'cancelar') {
      await ledger.cancelInstallments(tx, this.actor, scope, { installmentIds: [step.installment.id], reason, ...day });
      return;
    }
    // Crédito usado em parte: o que resta sai sem caixa, no dia em que o estorno entra.
    const posting = await ledger.reversalPosting(tx, scope, step.aggregate.document.competenceDate, happenedOn);
    const sequence = step.aggregate.settlements.filter((row) => row.installmentId === step.installment.id && row.source === 'devolucao' && row.kind === 'baixa').length;
    const split = await this.unusedTaxes(tx, scope, step.aggregate, step.amountCents);
    await ledger.recordNoCashSettlement(tx, this.actor, scope, {
      id: deterministicUuid(RETURN_ID_INFO, [scope.tenantId, scope.companyId, ref, step.installment.id.toLowerCase(), 'desfeita', String(sequence)]), installmentId: step.installment.id,
      source: 'devolucao', sourceRef: ref, amountCents: step.amountCents, paidOn: posting.factDate ?? posting.date, categoryKey: FINANCE_SYSTEM_CATEGORIES.returns.key, split,
      event: (facts) => returnAbatementEvent(scope, this.actor, facts, ref, originalDocumentId),
    });
  }

  /** R27-B6: do crédito que não foi usado, a parte de tributo (o rateio do crédito menos o que o pagamento já levou de cada linha). */
  private async unusedTaxes(tx: Tx, scope: FinanceScope, credit: DocumentAggregate, unusedCents: number) {
    const weights = credit.allocations.map((line) => line.amountCents);
    const total = weights.reduce((sum, cents) => sum + cents, 0);
    const used = allocateProportionally(total - unusedCents, weights);
    const keys = new Map((await this.deps.setup.listCategories(tx, scope)).map((category) => [category.id.toLowerCase(), category.systemKey]));
    return [SALE_TAX_CATEGORIES.paid.key, SALE_TAX_CATEGORIES.otherPaid.key].map((categoryKey) => ({ categoryKey,
      amountCents: credit.allocations.reduce((sum, line, index) => sum + (keys.get(line.categoryId.toLowerCase()) === categoryKey ? line.amountCents - used[index]! : 0), 0) }));
  }

  /** O que falta, pelo estado atual. O que já virou pendência (aberta ou resolvida por uma pessoa) não entra de novo. */
  private async steps(tx: Tx, scope: FinanceScope, ref: string, documentIds: readonly string[]): Promise<Step[]> {
    const steps: Step[] = [];
    const pending = async (fact: Pending, direction: 'receber' | 'pagar') => {
      if (!await this.deps.repository.findLateFact(tx, scope, fact)) steps.push({ action: 'pendencia', fact, direction, amountCents: fact.amountCents });
    };
    for (const documentId of documentIds) {
      const aggregate = await this.deps.repository.findDocument(tx, scope, documentId);
      if (!aggregate) continue;
      const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf).filter((id) => id !== null));
      const active = aggregate.settlements.filter((row) => row.kind === 'baixa' && !reversed.has(row.id));
      const byNumber = [...aggregate.installments].sort((left, right) => left.number - right.number);
      if (aggregate.document.direction === 'receber') {
        for (const installment of byNumber) {
          const closed = installment.status === 'renegociada' || installment.status === 'cancelada';
          for (const original of active.filter((row) => row.installmentId === installment.id && row.source === 'devolucao' && row.sourceRef === ref)) {
            const step = { action: 'estornar' as const, original, aggregate, amountCents: original.principalCents };
            if (closed) await pending(blockedOf(step), 'receber');
            else steps.push(step);
          }
        }
        continue;
      }
      for (const installment of byNumber) {
        const mine = active.filter((row) => row.installmentId === installment.id);
        // Cada pagamento é uma pendência: se um deles for estornado depois, só o valor dele volta a poder ser desfeito.
        for (const payment of mine.filter((row) => row.source !== 'devolucao' && row.source !== 'renegociacao')) {
          await pending({ kind: 'credito_usado', subjectKind: 'baixa', subjectId: payment.id, documentId, amountCents: payment.principalCents }, 'pagar');
        }
        const rest = installment.amountCents - mine.filter((row) => row.source !== 'renegociacao').reduce((sum, row) => sum + row.principalCents, 0);
        if (rest <= 0 || installment.status === 'cancelada' || installment.status === 'paga') continue;
        const step = { action: installment.paidCents > 0 ? 'abater' as const : 'cancelar' as const, installment, aggregate, amountCents: rest };
        if (installment.status === 'renegociada') await pending(blockedOf(step), 'pagar');
        else if ((await this.deps.repository.findLateFact(tx, scope, blockedOf(step)))?.status !== 'resolvida') steps.push(step);
      }
    }
    return steps;
  }

  /** Os títulos que a devolução mexeu: os da venda (pelas baixas dela) e o crédito do cliente. */
  private async titlesOf(tx: Tx, scope: FinanceScope, ref: string): Promise<string[]> {
    const { repository } = this.deps;
    const installmentIds = [...new Set((await repository.listSettlementsBySource(tx, scope, 'devolucao', ref)).map((row) => row.installmentId))];
    const ids = (installmentIds.length > 0 ? await repository.readInstallments(tx, scope, installmentIds) : []).map((row) => row.documentId);
    ids.push(...await repository.findDocumentsByOrigin(tx, scope, ['nota_fiscal'], ref));
    return [...new Set(ids)].sort();
  }

  private async ownerOf(tx: Tx, scope: FinanceScope, originalDocumentId: string, cancelledBy: string | null): Promise<string> {
    for (const id of await this.deps.titles.titlesOf(tx, scope, originalDocumentId)) {
      const document = (await this.deps.repository.findDocument(tx, scope, id))?.document;
      if (document) return document.ownerId;
    }
    return cancelledBy ?? this.actor.actorId;
  }

  private reference(id: unknown): string {
    if (!isLedgerUuid(id)) throw new FinanceContractError('FINANCE_CONTRACT_INPUT_INVALID', 'Nota de devolução ou nota original: identificador inválido.');
    return id.toLowerCase();
  }
}

function blockedOf(step: Exclude<Step, { action: 'pendencia' }>): Pending {
  const documentId = step.aggregate.document.id;
  return step.action === 'estornar'
    ? { kind: 'estorno_pendente', subjectKind: 'baixa', subjectId: step.original.id, documentId, amountCents: step.amountCents }
    : { kind: 'estorno_pendente', subjectKind: 'titulo', subjectId: step.installment.id, documentId, amountCents: step.amountCents };
}

function addTo(totals: ReturnCancellationTotals, step: Step, blocked: boolean): void {
  if (blocked) totals.blockedCents += step.amountCents;
  else if (step.action === 'pendencia') totals.usedCreditCents += step.amountCents;
  else if (step.action === 'estornar') totals.reversedCents += step.amountCents;
  else totals.cancelledCreditCents += step.amountCents;
}
