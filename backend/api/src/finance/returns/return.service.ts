import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import { buildAccountingEvent, competenceOf } from '../../accounting-events/index.js';
import { isLedgerUuid } from '../ledger/ledger.types.js';
import { lockTitles } from '../ledger/lock-titles.js';
import { FINANCE_SYSTEM_CATEGORIES, SALE_TAX_CATEGORIES } from '../setup/system-categories.js';
import { FISCAL_FINANCE_ACTOR, FinanceContractError } from '../withholding/withholding.service.js';

import type { CollectedTaxes } from '../../../../shared/src/price-tax.js';
import type { AccountingEventDraft } from '../../accounting-events/index.js';
import type { FinanceLedgerRepository } from '../ledger/ledger.repository.js';
import type { FinanceActor, FinanceLedgerService, NoCashSettlementFacts } from '../ledger/ledger.service.js';
import type { DocumentAggregate, DocumentRow, FinanceScope, NewLedgerEntry, NewSettlement } from '../ledger/ledger.types.js';
import type { FinanceSetupRepository } from '../setup/setup.repository.js';

/**
 * F4-H4 (ADR-0006 §2.4; ruling R-F4-03): o efeito FINANCEIRO da nota de devolução autorizada. A regra é da F3 e entra como
 * PROPOSTA (se o contador discordar, vira pendência da dona; a porta não muda):
 *
 * 1. Se o título da venda original tiver parcela aberta: ABATIMENTO por baixa sem caixa (fonte `devolucao`, sem conta) até o
 *    aberto, repartido pelas parcelas abertas proporcionalmente ao aberto de cada uma (maior resto), com competência na
 *    categoria de sistema "Devoluções de notas fiscais" (grupo `deducoes`) na data do fato da devolução.
 * 2. O que passar do aberto (ou tudo, se o título já foi pago ou não há título): CRÉDITO DO CLIENTE como título a PAGAR ao
 *    cliente (origem `nota_fiscal`, a mesma categoria), vencendo na data da devolução, que a pessoa quita devolvendo o dinheiro
 *    ou usa depois. Não é "pagamento sem título" (`payment.unapplied.received` registra dinheiro que ENTROU numa conta).
 *    `outcome = 'misto'` quando há as duas partes.
 *
 * 3. R27-B6: o que a nota devolve de CBS e IBS (e de IPI e ICMS-ST) sai dos tributos cobrados do cliente, não da receita. Só quando o título
 *    da venda separou o tributo; título de antes, sem a separação, volta inteiro pela devolução.
 *
 * Idempotente pela nota de devolução (`deterministicUuid('dz23:fin-return:v1', [inquilino, empresa, nota])`): repetir
 * devolve `replayed: true` e não lança de novo. Nota de devolução já cancelada não tem efeito (`sem_efeito`). Nenhuma linha de caixa.
 */
export const RETURN_ID_INFO = 'dz23:fin-return:v1';

export type ReturnOutcome = 'abatimento' | 'credito_cliente' | 'misto' | 'sem_efeito';

export interface FinanceReturnInput {
  fiscalDocumentId: string;
  originalDocumentId: string;
  /** O que o cliente recebe de volta: o valor da nota com os tributos por fora. */
  amountCents: number;
  factDate: string;
  /** Quanto de `amountCents` é tributo cobrado do cliente. */
  taxes?: CollectedTaxes;
  /** Parte de `amountCents` que a pessoa já descontou ou devolveu por fora: só o resto é lançado. */
  settledCents?: number;
}

/** A F4 diz quais títulos são da nota original (pela origem da nota); a F3 não lê o fiscal. */
export interface FiscalTitleResolver<Tx> {
  titlesOf(tx: Tx, scope: FinanceScope, fiscalDocumentId: string): Promise<string[]>;
}

export interface FinanceReturnServiceDeps<Tx> {
  ledger: FinanceLedgerService<Tx>;
  repository: FinanceLedgerRepository<Tx>;
  setup: FinanceSetupRepository<Tx>;
  titles: FiscalTitleResolver<Tx>;
  actor?: FinanceActor;
}

const invalid = (message: string) => new FinanceContractError('FINANCE_CONTRACT_INPUT_INVALID', message);

export function returnId(scope: FinanceScope, fiscalDocumentId: string): string {
  return deterministicUuid(RETURN_ID_INFO, [scope.tenantId, scope.companyId, fiscalDocumentId.toLowerCase()]);
}

export class FinanceReturnService<Tx = unknown> {
  private readonly actor: FinanceActor;

  constructor(private readonly deps: FinanceReturnServiceDeps<Tx>) {
    this.actor = deps.actor ?? FISCAL_FINANCE_ACTOR;
  }

  async recordReturn(tx: Tx, scope: FinanceScope, input: FinanceReturnInput): Promise<{ outcome: ReturnOutcome; replayed: boolean }> {
    if (!input || !isLedgerUuid(input.fiscalDocumentId) || !isLedgerUuid(input.originalDocumentId)) throw invalid('Nota de devolução ou nota original: identificador inválido.');
    if (typeof input.amountCents !== 'number' || !Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw invalid('Valor da devolução: centavos inteiros maiores que zero.');
    if (typeof input.factDate !== 'string' || !isValidIsoDate(input.factDate)) throw invalid('Data do fato da devolução: AAAA-MM-DD.');
    const settled = input.settledCents ?? 0;
    if (!Number.isSafeInteger(settled) || settled < 0 || settled > input.amountCents) throw invalid('Valor já acertado por fora: centavos inteiros, até o valor da devolução.');
    const ref = input.fiscalDocumentId.toLowerCase();
    const id = returnId(scope, ref);

    // FIX-F6-RISCO: trava as parcelas e os títulos da venda ANTES de ler o aberto; outra devolução ou um recebimento no meio
    // mudaria a conta, e a recusa da baixa desfaria a transação que grava a nota já autorizada.
    const documentIds = await this.deps.titles.titlesOf(tx, scope, input.originalDocumentId.toLowerCase());
    await lockTitles(this.deps.repository, tx, scope, documentIds);

    const prior = (await this.deps.repository.listSettlementsBySource(tx, scope, 'devolucao', ref)).filter((row) => row.kind === 'baixa');
    const priorCredit = await this.deps.repository.findDocumentsByOrigin(tx, scope, ['nota_fiscal'], ref);
    if (prior.length > 0 || priorCredit.length > 0) return { outcome: outcomeOf(prior.length > 0, priorCredit.length > 0), replayed: true };

    if (await this.deps.ledger.fiscalDocumentCancelled(tx, scope, ref)) return { outcome: 'sem_efeito', replayed: false };

    const due = input.amountCents - settled;
    if (due === 0) return { outcome: 'sem_efeito', replayed: false };

    // 1. Abatimento nas parcelas abertas dos títulos a receber ATIVOS da venda original.
    const aggregates: DocumentAggregate[] = [];
    for (const documentId of documentIds) {
      const aggregate = await this.deps.repository.findDocument(tx, scope, documentId);
      if (aggregate && aggregate.document.direction === 'receber' && aggregate.document.status === 'ativo') aggregates.push(aggregate);
    }
    const opens = aggregates.flatMap((aggregate) => aggregate.installments
      .filter((row) => row.status === 'aberta' || row.status === 'parcial')
      .sort((left, right) => left.number - right.number)
      .map((row) => ({ installmentId: row.id, openCents: row.amountCents - row.paidCents })));
    const taxes = await this.separatedTaxes(tx, scope, input, aggregates);
    const totalOpen = opens.reduce((sum, row) => sum + row.openCents, 0);
    const abated = Math.min(due, totalOpen);
    const shares = abated > 0 ? allocateProportionally(abated, opens.map((row) => row.openCents)) : [];
    // O tributo se reparte pelo valor inteiro da nota: a parte acertada por fora leva a dela.
    let done = settled;
    const take = (amount: number) => { done += amount; return returnedTaxes(taxes, input.amountCents, done - amount, done); };
    for (const [index, open] of opens.entries()) {
      const amount = shares[index] ?? 0;
      if (amount <= 0) continue;
      const part = take(amount);
      await this.deps.ledger.recordNoCashSettlement(tx, this.actor, scope, {
        id: deterministicUuid(RETURN_ID_INFO, [scope.tenantId, scope.companyId, ref, open.installmentId]), installmentId: open.installmentId, source: 'devolucao',
        sourceRef: ref, amountCents: amount, paidOn: input.factDate, categoryKey: FINANCE_SYSTEM_CATEGORIES.returns.key,
        split: [{ categoryKey: SALE_TAX_CATEGORIES.collected.key, amountCents: part.cbsIbsCents }, { categoryKey: SALE_TAX_CATEGORIES.otherCollected.key, amountCents: part.otherOnTopCents }],
        event: (facts) => returnAbatementEvent(scope, this.actor, facts, ref, input.originalDocumentId.toLowerCase()),
      });
    }

    // 2. O resto vira crédito do cliente (título a pagar).
    const rest = due - abated;
    if (rest > 0) {
      const part = take(rest);
      const allocations: Array<{ categoryId: string; amountCents: number }> = [];
      for (const [key, amountCents] of [[FINANCE_SYSTEM_CATEGORIES.returns.key, rest - part.cbsIbsCents - part.otherOnTopCents], [SALE_TAX_CATEGORIES.paid.key, part.cbsIbsCents],
        [SALE_TAX_CATEGORIES.otherPaid.key, part.otherOnTopCents]] as const) {
        if (amountCents > 0) allocations.push({ categoryId: (await this.deps.setup.ensureSystemCategory(tx, scope, key)).id, amountCents });
      }
      const partyId = aggregates[0]?.document.partyId ?? null;
      await this.deps.ledger.createDocument(tx, this.actor, scope, {
        direction: 'pagar', ...(partyId ? { partyId } : {}), description: 'Crédito do cliente por devolução (nota fiscal)', competenceDate: input.factDate,
        origin: 'nota_fiscal', originRef: ref, ownerId: this.actor.actorId, allocations,
        installments: [{ dueDate: input.factDate, amountCents: rest }], fineBp: 0, interestMonthlyBp: 0, idempotencyKey: `fin-return-credit:${id}`,
        notes: 'Crédito gerado pela nota de devolução: quite devolvendo o dinheiro ao cliente ou use numa venda futura.',
      });
    }
    return { outcome: outcomeOf(abated > 0, rest > 0), replayed: false };
  }

  /** Descontos dados à mão nos títulos a receber da venda da nota original, sem os estornados. */
  async handDiscountCents(tx: Tx, scope: FinanceScope, originalDocumentId: string): Promise<number> {
    let sum = 0;
    for (const documentId of await this.deps.titles.titlesOf(tx, scope, originalDocumentId.toLowerCase())) {
      const aggregate = await this.deps.repository.findDocument(tx, scope, documentId);
      if (!aggregate || aggregate.document.direction !== 'receber') continue;
      const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf).filter((id) => id !== null));
      for (const row of aggregate.settlements) if (row.kind === 'baixa' && !reversed.has(row.id)) sum += row.discountCents;
    }
    return sum;
  }

  /** O tributo da nota de devolução, até o que o título da venda separou. Sem título ativo ou sem separação: nada a separar. */
  private async separatedTaxes(tx: Tx, scope: FinanceScope, input: FinanceReturnInput, aggregates: readonly DocumentAggregate[]): Promise<CollectedTaxes> {
    const none = { cbsIbsCents: 0, otherOnTopCents: 0 };
    if (!input.taxes || aggregates.length === 0) return none;
    const { cbsIbsCents, otherOnTopCents } = input.taxes;
    if (![cbsIbsCents, otherOnTopCents].every((cents) => Number.isSafeInteger(cents) && cents >= 0) || cbsIbsCents + otherOnTopCents > input.amountCents) {
      throw invalid('Tributos da devolução: centavos inteiros que caibam no valor da nota.');
    }
    const keys = new Map((await this.deps.setup.listCategories(tx, scope)).map((category) => [category.id.toLowerCase(), category.systemKey]));
    const separated = (key: string) => aggregates.flatMap((aggregate) => aggregate.allocations)
      .filter((line) => keys.get(line.categoryId.toLowerCase()) === key).reduce((sum, line) => sum + line.amountCents, 0);
    return { cbsIbsCents: Math.min(cbsIbsCents, separated(SALE_TAX_CATEGORIES.collected.key)), otherOnTopCents: Math.min(otherOnTopCents, separated(SALE_TAX_CATEGORIES.otherCollected.key)) };
  }
}

/** A parte de tributo entre dois acumulados do valor devolvido: somadas, as partes dão o tributo da nota, sem centavo perdido. */
function returnedTaxes(taxes: CollectedTaxes, totalCents: number, fromCents: number, toCents: number): CollectedTaxes {
  const share = (cents: number, at: number, of: number) => of === 0 ? 0 : Number(divideRoundHalfEven(BigInt(cents) * BigInt(at), BigInt(of)));
  const all = taxes.cbsIbsCents + taxes.otherOnTopCents;
  const [from, to] = [share(all, fromCents, totalCents), share(all, toCents, totalCents)];
  const cbsIbsCents = share(taxes.cbsIbsCents, to, all) - share(taxes.cbsIbsCents, from, all);
  return { cbsIbsCents, otherOnTopCents: to - from - cbsIbsCents };
}

type AbatementEntry = Pick<NewLedgerEntry, 'id' | 'basis' | 'amountCents' | 'categoryId' | 'costCenterId'>;

/** O que o abatimento e o estorno dele têm em comum: sem conta, só competência, ligados à nota de devolução e à original. */
export function returnAbatementDraft(document: DocumentRow, settlement: Pick<NewSettlement, 'id' | 'installmentId' | 'paidOn'>, entries: readonly AbatementEntry[],
  fiscalDocumentId: string, originalDocumentId: string) {
  return {
    occurredOn: settlement.paidOn, competence: competenceOf(settlement.paidOn),
    source: { domain: 'finance', entity: 'fin_settlements', entityId: settlement.id, eventId: settlement.id.toLowerCase() }, direction: document.direction,
    lines: entries.map((entry) => ({ role: 'desconto' as const, amountCents: entry.amountCents, basis: entry.basis, categoryId: entry.categoryId, costCenterId: entry.costCenterId,
      bankAccountId: null, ledgerEntryId: entry.id })),
    refs: { documentId: document.id, installmentIds: [settlement.installmentId.toLowerCase()], settlementId: settlement.id.toLowerCase(), partyId: document.partyId,
      origin: 'devolucao', fiscalDocumentId, returnedDocumentId: originalDocumentId },
  } satisfies Omit<AccountingEventDraft, 'type' | 'actor' | 'auditAction'>;
}

/**
 * Evento do abatimento: `finance.settlement.created`. Papel `desconto` (o catálogo da ADR-0003 não tem papel próprio de devolução; a F8
 * classifica pela origem `devolucao` em `refs`).
 */
export function returnAbatementEvent(scope: FinanceScope, actor: FinanceActor, facts: NoCashSettlementFacts, fiscalDocumentId: string, originalDocumentId: string) {
  return buildAccountingEvent(scope, { ...returnAbatementDraft(facts.document, facts.settlement, facts.entries, fiscalDocumentId, originalDocumentId),
    type: 'finance.settlement.created', actor: { actorId: actor.actorId, actorKind: 'system' }, auditAction: 'finance.settlement.create' });
}

function outcomeOf(abated: boolean, credited: boolean): ReturnOutcome {
  if (abated && credited) return 'misto';
  return abated ? 'abatimento' : 'credito_cliente';
}
