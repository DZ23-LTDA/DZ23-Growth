import { allocateProportionally } from '../../../../shared/src/money.js';

import {
  ACCOUNTING_WITHHOLDING_KINDS,
  EVENT_TRANSIENT_MAX_ROUNDS,
  EVENT_WATERMARK_ALERT_MS,
  dateOfInstant,
  eventConsumerState,
  eventErrorCode,
  eventScopeKey,
  fiscalModelHasAccountingEvent,
  fiscalTaxLinesFromSnapshot,
  safeEventCursorBound,
} from '../../accounting-events/index.js';
import { isTransientDatabaseError } from '../../database/transient-error.js';
import { generatesFinancialEffect } from '../issuance/financial-effects.js';

import type {
  AccountingEventWatermark,
  AccountingScope,
  AccountingWithholdingKind,
  EstablishmentTimeZoneReader,
  FiscalAccountingActor,
  FiscalAccountingPort,
  FiscalCalculationReader,
  FiscalDocumentFact,
} from '../../accounting-events/index.js';
import type { SettlementFiscalReader, SettlementLinkRepository } from './settlement-link.repository.js';

/**
 * F4-H4 (ADR-0006 §2.2, §2.3, §2.5, §2.6): o lado do FISCAL no contrato F3↔F4.
 *
 * - Na MESMA transação em que a nota passa a `autorizada` (só com protocolo da fonte; o gancho é a porta contábil da H3,
 *   chamada por todo caminho que autoriza: emissão, reconsulta, venda, devolução), cada tributo RETIDO do snapshot do cálculo
 *   (C1, nunca recalculado) é repartido pelas parcelas ABERTAS do título da venda (proporcional ao aberto, maior resto) e
 *   entregue à F3 pela `FinanceWithholdingPort` (baixa sem caixa). Aberto insuficiente ou nota sem título → nada é gravado no
 *   financeiro e o vínculo fica "retenção pendente de conferência" (a nota continua autorizada).
 * - No cancelamento homologado, `reverseWithholding` e o vínculo vai a `divergente` (`nota_cancelada`) enquanto o título
 *   estiver ativo. Cancelar a nota NÃO cancela o título (a venda pode ser refaturada).
 * - O vínculo nota × título é recalculado a cada fato da nota e pelo consumidor `fiscal-liquidacao` do log contábil (baixa,
 *   estorno, parcela cancelada, renegociação, retenção). `differenceCents = expectedNetCents − settledCents`.
 * - Split payment SÓ como contrato: `pendente_norma` (sem ato publicado capturado pela K1, nunca `nao_aplicavel` por
 *   suposição); campos segregados sempre nulos; nenhum valor muda por causa do split.
 * - Ruling R-F4-18 (`generatesFinancialEffect`): nota de HOMOLOGAÇÃO nunca mexe no financeiro nem gera vínculo; simulação e
 *   produção geram.
 *
 * O fiscal nunca escreve em `fin_*` (só pela porta da F3) e a F3 nunca calcula imposto.
 */
export const FISCAL_FINANCE_CONTRACT_VERSION = 'fiscal-finance-contract:v1' as const;
export const SUPPORTED_CONTRACT_VERSIONS: readonly string[] = [FISCAL_FINANCE_CONTRACT_VERSION];

export type WithholdingKind = AccountingWithholdingKind;
export const WITHHOLDING_KINDS = ACCOUNTING_WITHHOLDING_KINDS;

export const SETTLEMENT_STATES = ['pendente', 'conferido', 'divergente'] as const;
export type SettlementState = (typeof SETTLEMENT_STATES)[number];
export const SETTLEMENT_REASONS = ['desconto_concedido', 'pago_a_mais', 'nota_cancelada', 'retencao_pendente', 'titulo_renegociado', 'titulo_cancelado',
  'nota_devolvida'] as const;
export type SettlementReason = (typeof SETTLEMENT_REASONS)[number];
export const SPLIT_PAYMENT_STATUSES = ['nao_aplicavel', 'pendente_norma'] as const;
export type SplitPaymentStatus = (typeof SPLIT_PAYMENT_STATUSES)[number];

/** ADR-0006 §2.5: reservado na v1 (sempre nulo; tirar o `CHECK` exige `fiscal-finance-contract:v2`). */
export interface SplitPaymentReserved {
  splitStatus: SplitPaymentStatus;
  segregatedIbsCents: null;
  segregatedCbsCents: null;
  splitReference: null;
}

export interface SettlementLink extends SplitPaymentReserved {
  fiscalDocumentId: string;
  /** Título da F3; `null` = nota sem título (retenção pendente de conferência). */
  financeDocumentId: string | null;
  grossCents: number;
  withheld: Record<WithholdingKind, number>;
  expectedNetCents: number;
  settledCents: number;
  discountCents: number;
  differenceCents: number;
  state: SettlementState;
  reason: SettlementReason | null;
  withholdingPending: boolean;
  lastSettlementId: string | null;
  settledOn: string | null;
  contractVersion: typeof FISCAL_FINANCE_CONTRACT_VERSION;
}

export interface SettlementTitleState {
  id: string;
  status: 'ativo' | 'cancelado' | 'renegociado';
  hasOpenInstallment: boolean;
  cashSettledCents: number;
  discountCents: number;
  returnedCents: number;
  cancelledInstallments: boolean;
  renegotiatedInstallments: boolean;
  lastSettlementId: string | null;
  settledOn: string | null;
}

export interface SettlementLinkInput {
  fiscal: { id: string; status: string; totalCents: number; factDate: string };
  withheld: Partial<Record<WithholdingKind, number>>;
  withholdingPending: boolean;
  /** Notas cobertas pelo mesmo título (com esta), para repartir o recebido pelo líquido de cada uma. */
  notesOnTitle: ReadonlyArray<{ fiscalDocumentId: string; expectedNetCents: number }>;
  /** Início do split com ato oficial (K1); `null` = sem ato capturado. */
  splitStartsOn: string | null;
  title: SettlementTitleState | null;
}

export type SettlementLinkErrorCode = 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED';

export class SettlementLinkError extends Error {
  readonly expose = true;
  readonly statusCode = 409;

  constructor(readonly code: SettlementLinkErrorCode, message = 'Versão do contrato fiscal-financeiro desconhecida neste vínculo. Avise o suporte (é defeito, não dado do usuário).') {
    super(message);
    this.name = 'SettlementLinkError';
  }
}

/** ADR-0006 §2.6: o consumidor recusa versão desconhecida (falha fechada). */
export function assertContractVersion(version: unknown): asserts version is typeof FISCAL_FINANCE_CONTRACT_VERSION {
  if (typeof version !== 'string' || !SUPPORTED_CONTRACT_VERSIONS.includes(version)) throw new SettlementLinkError('FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED');
}

/** Retido de um tributo repartido pelas parcelas abertas, proporcional ao aberto (maior resto; empate na menor posição). */
export function allocateWithholding(totalCents: number, opens: ReadonlyArray<{ installmentId: string; openCents: number }>): Array<{ installmentId: string; amountCents: number }> {
  if (totalCents <= 0 || opens.length === 0) return [];
  const shares = allocateProportionally(totalCents, opens.map((row) => row.openCents));
  return opens.map((row, index) => ({ installmentId: row.installmentId, amountCents: shares[index]! })).filter((row) => row.amountCents > 0);
}

function fullWithheld(partial: Partial<Record<WithholdingKind, number>>): Record<WithholdingKind, number> {
  return Object.fromEntries(WITHHOLDING_KINDS.map((kind) => [kind, partial[kind] ?? 0])) as Record<WithholdingKind, number>;
}

/** Parte desta nota num valor do título que cobre várias notas (pelo líquido esperado de cada uma; soma exata). */
function shareOf(totalCents: number, notes: SettlementLinkInput['notesOnTitle'], fiscalDocumentId: string): number {
  const index = notes.findIndex((note) => note.fiscalDocumentId === fiscalDocumentId);
  if (notes.length <= 1 || index < 0 || totalCents === 0) return totalCents;
  const weights = notes.map((note) => Math.max(0, note.expectedNetCents));
  if (weights.every((weight) => weight === 0)) return index === 0 ? totalCents : 0;
  return allocateProportionally(totalCents, weights)[index]!;
}

/** O vínculo (função pura): mesmo estado de entrada → a mesma linha. */
export function computeSettlementLink(input: SettlementLinkInput): SettlementLink {
  const withheld = fullWithheld(input.withheld);
  const totalWithheld = Object.values(withheld).reduce((sum, value) => sum + value, 0);
  const expectedNetCents = input.fiscal.totalCents - totalWithheld;
  const title = input.title;
  const settledCents = title ? shareOf(title.cashSettledCents, input.notesOnTitle, input.fiscal.id) : 0;
  const discountCents = title ? shareOf(title.discountCents, input.notesOnTitle, input.fiscal.id) : 0;
  const differenceCents = expectedNetCents - settledCents;
  let state: SettlementState;
  let reason: SettlementReason | null = null;
  if (input.fiscal.status === 'cancelada') {
    state = 'divergente';
    reason = 'nota_cancelada';
  } else if (input.withholdingPending) {
    state = 'divergente';
    reason = 'retencao_pendente';
  } else if (!title) {
    state = 'pendente';
  } else if (differenceCents === 0) {
    state = 'conferido';
  } else if (differenceCents < 0) {
    state = 'divergente';
    reason = 'pago_a_mais';
  } else if (title.status === 'ativo' && title.hasOpenInstallment) {
    state = 'pendente';
  } else {
    state = 'divergente';
    reason = discountCents > 0 ? 'desconto_concedido'
      : title.returnedCents > 0 ? 'nota_devolvida'
        : title.status === 'renegociado' || title.renegotiatedInstallments ? 'titulo_renegociado'
          : 'titulo_cancelado';
  }
  const splitStatus: SplitPaymentStatus = input.splitStartsOn !== null && input.fiscal.factDate < input.splitStartsOn ? 'nao_aplicavel' : 'pendente_norma';
  return {
    fiscalDocumentId: input.fiscal.id, financeDocumentId: title?.id ?? null, grossCents: input.fiscal.totalCents, withheld, expectedNetCents, settledCents, discountCents,
    differenceCents, state, reason, withholdingPending: input.withholdingPending, lastSettlementId: title?.lastSettlementId ?? null, settledOn: title?.settledOn ?? null,
    splitStatus, segregatedIbsCents: null, segregatedCbsCents: null, splitReference: null, contractVersion: FISCAL_FINANCE_CONTRACT_VERSION,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço (na transação do fato)
 * ---------------------------------------------------------------------------------------------- */

/** A porta da F3 que o fiscal usa (implementada por `FinanceWithholdingService`). */
export interface SettlementFinancePort<Tx> {
  openInstallments(tx: Tx, scope: AccountingScope, input: { financeDocumentId: string }): Promise<Array<{ installmentId: string; openCents: number; dueDate: string }>>;
  recordWithholdings(tx: Tx, scope: AccountingScope, inputs: ReadonlyArray<{ fiscalDocumentId: string; installmentId: string; kind: WithholdingKind; amountCents: number;
    factDate: string; fiscalEnvironment: FiscalDocumentFact['environment'] }>): Promise<Array<{ settlementId: string; replayed: boolean }>>;
  reverseWithholding(tx: Tx, scope: AccountingScope, input: { fiscalDocumentId: string; reason: string }): Promise<{ reversed: number }>;
  titlesForSale(tx: Tx, scope: AccountingScope, input: { salesDocumentId: string | null; posSaleId: string | null }): Promise<string[]>;
  titleState(tx: Tx, scope: AccountingScope, input: { financeDocumentId: string; fiscalDocumentId: string }): Promise<FinanceTitleState | null>;
  titleDates(tx: Tx, scope: AccountingScope, input: { fiscalDocumentId: string; salesDocumentId: string | null; posSaleId: string | null }): Promise<string[]>;
}

/** R27 DIN-1: desfaz na F3 o efeito da nota de devolução cancelada (implementada por `FinanceReturnCancellationService`). */
export interface ReturnCancellationPort<Tx> {
  undoReturn(tx: Tx, scope: AccountingScope, input: { fiscalDocumentId: string; originalDocumentId: string; happenedOn?: string; cancelledBy: string | null }): Promise<unknown>;
}

/** PEND-328: tira de novo do estoque o que a nota de devolução cancelada tinha posto de volta (implementada por `SaleReturnUndoService`). */
export interface ReturnStockPort<Tx> {
  undoReturn(tx: Tx, scope: AccountingScope, input: { fiscalDocumentId: string; cancelledBy: string | null }): Promise<unknown>;
}

/** O que a F3 devolve do título (TitleSettlementState). */
export type FinanceTitleState = Omit<SettlementTitleState, 'id'> & { documentId: string; direction: 'receber' | 'pagar'; withheld: Partial<Record<WithholdingKind, number>> };

const asTitle = (state: FinanceTitleState): SettlementTitleState => ({ ...state, id: state.documentId });

export interface SettlementLinkServiceDeps<Tx> {
  fiscal: SettlementFiscalReader<Tx>;
  links: SettlementLinkRepository<Tx>;
  finance: SettlementFinancePort<Tx>;
  calculations: FiscalCalculationReader<Tx>;
  /** Obrigatório: sem ele, o cancelamento da nota de devolução diria que deu certo sem desfazer nada. */
  returns: ReturnCancellationPort<Tx>;
  /** Obrigatório pelo mesmo motivo: a mercadoria que voltou pela nota cancelada sai na mesma transação. */
  stock: ReturnStockPort<Tx>;
  /** Com que referência o dinheiro desta nota de devolução entrou na F3: a da devolução guardada, ou a própria nota. */
  returnReference: (tx: Tx, scope: AccountingScope, note: { id: string; requestId: string }) => Promise<string>;
  /** Fuso do estabelecimento, para o dia do cancelamento ser o mesmo do evento contábil. */
  timeZones?: EstablishmentTimeZoneReader<Tx>;
  /** Início do split com ato oficial (K1). Padrão: nenhum ato capturado (`pendente_norma`). */
  splitStartsOn?: (scope: AccountingScope) => string | null;
}

export type SettlementOutcome =
  | { withholding: 'ignorada' | 'sem_retencao' | 'registrada'; links: number }
  | { withholding: 'pendente_conferencia'; code: 'FINANCE_WITHHOLDING_EXCEEDS_OPEN' | 'FISCAL_SETTLEMENT_NO_TITLE' | 'FISCAL_SETTLEMENT_WITHHOLDING_UNSUPPORTED'; links: number };

const CANCEL_REASON = 'Nota fiscal cancelada (protocolo do evento de cancelamento).';

export class SettlementLinkService<Tx = unknown> {
  constructor(private readonly deps: SettlementLinkServiceDeps<Tx>) {
    if (typeof (deps.returns as Partial<ReturnCancellationPort<Tx>> | undefined)?.undoReturn !== 'function'
      || typeof (deps.stock as Partial<ReturnStockPort<Tx>> | undefined)?.undoReturn !== 'function') throw new Error('FISCAL_RETURN_CANCELLATION_NOT_CONFIGURED');
  }

  /** A nota passou a `autorizada`: retenções na F3 e o vínculo. Repetir o fato não retém de novo (idempotência da F3). */
  async onAuthorized(tx: Tx, scope: AccountingScope, fact: FiscalDocumentFact): Promise<SettlementOutcome> {
    if (!this.applies(fact)) return { withholding: 'ignorada', links: 0 };
    const snapshot = await this.deps.calculations.get(tx, scope, fact.calculationId);
    const lines = snapshot ? fiscalTaxLinesFromSnapshot(snapshot.result).filter((line) => line.withheld && line.amountCents > 0) : [];
    const unsupported = lines.some((line) => !(WITHHOLDING_KINDS as readonly string[]).includes(line.taxKind));
    const byKind = new Map<WithholdingKind, number>();
    for (const line of lines) {
      if ((WITHHOLDING_KINDS as readonly string[]).includes(line.taxKind)) byKind.set(line.taxKind as WithholdingKind, (byKind.get(line.taxKind as WithholdingKind) ?? 0) + line.amountCents);
    }
    const document = await this.deps.fiscal.document(tx, scope, fact.id);
    const titles = document ? await this.deps.finance.titlesForSale(tx, scope, { salesDocumentId: document.salesDocumentId, posSaleId: document.posSaleId }) : [];
    const title = titles[0] ?? null;

    if (unsupported) return this.pending(tx, scope, fact.id, 'FISCAL_SETTLEMENT_WITHHOLDING_UNSUPPORTED', title);
    if (byKind.size === 0) return { withholding: 'sem_retencao', links: await this.recompute(tx, scope, fact.id) };
    if (!title) return this.pending(tx, scope, fact.id, 'FISCAL_SETTLEMENT_NO_TITLE', null);

    // Fato repetido (reconsulta, aviso repetido): as retenções desta nota já estão no título → só recalcula (a repartição
    // seria refeita sobre o aberto já reduzido e daria outros valores).
    const current = await this.deps.finance.titleState(tx, scope, { financeDocumentId: title, fiscalDocumentId: fact.id.toLowerCase() });
    if (current && Object.values(current.withheld).some((value) => (value ?? 0) > 0)) return { withholding: 'registrada', links: await this.recompute(tx, scope, fact.id) };
    const opens = await this.deps.finance.openInstallments(tx, scope, { financeDocumentId: title });
    const inputs = [...byKind.entries()].flatMap(([kind, total]) => allocateWithholding(total, opens).map((share) => ({
      fiscalDocumentId: fact.id.toLowerCase(), installmentId: share.installmentId, kind, amountCents: share.amountCents, factDate: fact.factDate, fiscalEnvironment: fact.environment,
    })));
    const allocated = inputs.reduce((sum, row) => sum + row.amountCents, 0);
    const wanted = [...byKind.values()].reduce((sum, value) => sum + value, 0);
    if (allocated !== wanted) return this.pending(tx, scope, fact.id, 'FINANCE_WITHHOLDING_EXCEEDS_OPEN', title);
    try {
      await this.deps.finance.recordWithholdings(tx, scope, inputs);
    } catch (error) {
      // A F3 confere o aberto de TODAS antes de gravar a primeira: nada foi gravado, a transação segue.
      if ((error as { code?: string } | null)?.code !== 'FINANCE_WITHHOLDING_EXCEEDS_OPEN') throw error;
      return this.pending(tx, scope, fact.id, 'FINANCE_WITHHOLDING_EXCEEDS_OPEN', title);
    }
    return { withholding: 'registrada', links: await this.recompute(tx, scope, fact.id) };
  }

  /**
   * Cancelamento homologado, na mesma transação. Nota normal: estorna as retenções e recalcula (o título continua ativo). Nota de
   * devolução (R27 DIN-1): desfaz o abatimento e o crédito do cliente que a autorização gerou; o vínculo da nota original é
   * recalculado pelo consumidor do log contábil.
   */
  async onCancelled(tx: Tx, scope: AccountingScope, fact: FiscalDocumentFact & { cancelledAt?: string | null }, actor?: FiscalAccountingActor): Promise<SettlementOutcome> {
    const cancelledBy = actor?.actorKind === 'pessoa' || actor?.actorKind === 'user' ? actor.actorId : null;
    // Antes do financeiro: a ordem das travas é venda, estoque, títulos. Vale em qualquer ambiente, como a lista de devoluções.
    if (fact.purpose === 'devolucao') await this.deps.stock.undoReturn(tx, scope, { fiscalDocumentId: fact.id.toLowerCase(), cancelledBy });
    if (fact.purpose === 'devolucao' && fact.referencedDocumentId !== null && this.hasFinancialEffect(fact)) {
      const happenedOn = typeof fact.cancelledAt === 'string' && this.deps.timeZones
        ? { happenedOn: dateOfInstant(fact.cancelledAt, await this.deps.timeZones.of(tx, scope, fact.establishmentId), 'Registro do cancelamento') } : {};
      const reference = await this.deps.returnReference(tx, scope, { id: fact.id.toLowerCase(), requestId: fact.origin.id });
      await this.deps.returns.undoReturn(tx, scope, { fiscalDocumentId: reference, originalDocumentId: fact.referencedDocumentId.toLowerCase(),
        cancelledBy, ...happenedOn });
      return { withholding: 'ignorada', links: 0 };
    }
    if (!this.applies(fact)) return { withholding: 'ignorada', links: 0 };
    // Sem data própria: o imposto retido e o evento da nota seguem a mesma regra, com a data do título (R-DIN-06, `titleDates`).
    await this.deps.finance.reverseWithholding(tx, scope, { fiscalDocumentId: fact.id.toLowerCase(), reason: CANCEL_REASON });
    return { withholding: 'registrada', links: await this.recompute(tx, scope, fact.id, { status: 'cancelada' }) };
  }

  /** A competência do título da nota de venda, para o evento contábil do cancelamento sair na mesma data da retenção (R-DIN-06). */
  async titleDates(tx: Tx, scope: AccountingScope, fact: FiscalDocumentFact): Promise<string[]> {
    if (!this.applies(fact)) return [];
    const document = await this.deps.fiscal.document(tx, scope, fact.id);
    return this.deps.finance.titleDates(tx, scope, { fiscalDocumentId: fact.id, salesDocumentId: document?.salesDocumentId ?? null, posSaleId: document?.posSaleId ?? null });
  }

  /** Recalcula os vínculos da nota (idempotente). Devolve quantos vínculos gravou. */
  async recompute(tx: Tx, scope: AccountingScope, fiscalDocumentId: string, override: { status?: string } = {}): Promise<number> {
    const document = await this.deps.fiscal.document(tx, scope, fiscalDocumentId);
    if (!document || !generatesFinancialEffect(document.environment) || document.purpose !== 'normal') return 0;
    const fiscal = { id: document.id, status: override.status ?? document.status, totalCents: document.totalCents, factDate: document.factDate };
    const previous = await this.deps.links.listByFiscalDocument(tx, scope, document.id);
    for (const link of previous) assertContractVersion(link.contractVersion);
    const pending = previous.some((link) => link.withholdingPending);
    const titles = await this.deps.finance.titlesForSale(tx, scope, { salesDocumentId: document.salesDocumentId, posSaleId: document.posSaleId });
    const splitStartsOn = this.deps.splitStartsOn?.(scope) ?? null;
    if (titles.length === 0) {
      if (!pending) return 0;
      await this.deps.links.upsert(tx, scope, computeSettlementLink({ fiscal, withheld: {}, withholdingPending: true, notesOnTitle: [], splitStartsOn, title: null }));
      return 1;
    }
    const titleId = titles[0]!;
    const state = await this.deps.finance.titleState(tx, scope, { financeDocumentId: titleId, fiscalDocumentId: document.id });
    if (!state) return 0;
    const siblings = await this.deps.fiscal.documentsOfSale(tx, scope, { salesDocumentId: document.salesDocumentId, posSaleId: document.posSaleId });
    const notesOnTitle: Array<{ fiscalDocumentId: string; expectedNetCents: number }> = [];
    for (const sibling of siblings) {
      if (sibling.status === 'cancelada' && sibling.id !== document.id) continue;
      const withheld = sibling.id === document.id ? state.withheld
        : (await this.deps.finance.titleState(tx, scope, { financeDocumentId: titleId, fiscalDocumentId: sibling.id }))?.withheld ?? {};
      notesOnTitle.push({ fiscalDocumentId: sibling.id, expectedNetCents: sibling.totalCents - Object.values(withheld).reduce((sum, value) => sum + (value ?? 0), 0) });
    }
    await this.deps.links.upsert(tx, scope, computeSettlementLink({ fiscal, withheld: state.withheld, withholdingPending: pending, notesOnTitle, splitStartsOn, title: asTitle(state) }));
    return 1;
  }

  /** Recalcula os vínculos das notas ligadas a um título da F3 (consumidor do log contábil). */
  async recomputeForFinanceDocument(tx: Tx, scope: AccountingScope, financeDocumentId: string): Promise<number> {
    const links = await this.deps.links.listByFinanceDocument(tx, scope, financeDocumentId.toLowerCase());
    let count = 0;
    for (const fiscalDocumentId of new Set(links.map((link) => link.fiscalDocumentId))) count += await this.recompute(tx, scope, fiscalDocumentId);
    return count;
  }

  list(tx: Tx, scope: AccountingScope, fiscalDocumentId: string): Promise<SettlementLink[]> {
    return this.deps.links.listByFiscalDocument(tx, scope, fiscalDocumentId.toLowerCase());
  }

  private applies(fact: FiscalDocumentFact): boolean {
    return fact.purpose === 'normal' && this.hasFinancialEffect(fact);
  }

  private hasFinancialEffect(fact: FiscalDocumentFact): boolean {
    return generatesFinancialEffect(fact.environment) && fiscalModelHasAccountingEvent(fact.type);
  }

  private async pending(tx: Tx, scope: AccountingScope, fiscalDocumentId: string, code: Extract<SettlementOutcome, { code: string }>['code'], title: string | null):
    Promise<SettlementOutcome> {
    const document = await this.deps.fiscal.document(tx, scope, fiscalDocumentId);
    if (!document) return { withholding: 'pendente_conferencia', code, links: 0 };
    const splitStartsOn = this.deps.splitStartsOn?.(scope) ?? null;
    const fiscal = { id: document.id, status: document.status, totalCents: document.totalCents, factDate: document.factDate };
    const state = title ? await this.deps.finance.titleState(tx, scope, { financeDocumentId: title, fiscalDocumentId: document.id }) : null;
    await this.deps.links.upsert(tx, scope, computeSettlementLink({ fiscal, withheld: state?.withheld ?? {}, withholdingPending: true,
      notesOnTitle: [], splitStartsOn, title: state ? asTitle(state) : null }));
    return { withholding: 'pendente_conferencia', code, links: 1 };
  }
}

/**
 * Embrulha a porta contábil da H3 (chamada por todo caminho que autoriza ou cancela, na transação do fato): depois do evento
 * fiscal, o efeito no financeiro e o vínculo. Falha do financeiro (que não seja "aberto insuficiente") desfaz o fato.
 */
export function withSettlementEffects(accounting: FiscalAccountingPort, effects: Pick<SettlementLinkService<unknown>, 'onAuthorized' | 'onCancelled' | 'titleDates'>): FiscalAccountingPort {
  return {
    async onDocumentAuthorized(tx, scope, document, actor) {
      const result = await accounting.onDocumentAuthorized(tx, scope, document, actor);
      await effects.onAuthorized(tx, scope, document);
      return result;
    },
    async onDocumentCancelled(tx, scope, document, actor) {
      const result = await accounting.onDocumentCancelled(tx, scope, { ...document, titleDates: await effects.titleDates(tx, scope, document) }, actor);
      await effects.onCancelled(tx, scope, document, actor);
      return result;
    },
    onReceivedRegistered: (tx, scope, received, actor) => accounting.onReceivedRegistered(tx, scope, received, actor),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Consumidor `fiscal-liquidacao` do log contábil (ADR-0003 §2.3)
 * ---------------------------------------------------------------------------------------------- */

export const SETTLEMENT_LINK_CONSUMER = 'fiscal-liquidacao';
export const SETTLEMENT_LINK_EVENT_TYPES = ['finance.settlement.created', 'finance.settlement.reversed', 'finance.installment.cancelled',
  'finance.renegotiation.created', 'finance.withholding.recorded', 'finance.withholding.reversed'] as const;

export interface SettlementConsumerBackend<Tx> {
  transaction<T>(scope: AccountingScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** FIX-O17: ponto de salvamento dentro da transação da página (o erro de um título não aborta a página inteira). */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  readCursor(tx: Tx, scope: AccountingScope): Promise<string>;
  /** Anda o cursor de `from` para `to` (só para a frente); `false` = outro consumidor andou antes (a página é descartada). */
  advanceCursor(tx: Tx, scope: AccountingScope, from: string, to: string): Promise<boolean>;
  /**
   * Eventos dos tipos do consumidor depois de `afterSeq` e, com `upToSeq`, até ele (o limite seguro), com os títulos da F3 que
   * eles tocam, em ordem de `seq`.
   */
  listEvents(tx: Tx, scope: AccountingScope, filter: { afterSeq: string; upToSeq?: string; limit: number }): Promise<Array<{ seq: string; financeDocumentIds: string[] }>>;
  /** FIX-O17: a leitura do limite seguro do cursor (`accounting-events/event-cursor.ts`); abre as próprias transações curtas. */
  eventWatermark(scope: AccountingScope, cursor: string): Promise<AccountingEventWatermark>;
  /**
   * FIX-O18: aviso durável, na trilha de auditoria (sem tabela nova): o título ficou para trás (`fiscal.settlement_link.skipped`,
   * com a empresa, o título e só o código do erro) ou voltou a ser conferido (`fiscal.settlement_link.recovered`).
   */
  recordSkipped(tx: Tx, scope: AccountingScope, input: { financeDocumentId: string; eventSeq: string; code: string }): Promise<void>;
  recordRecovered(tx: Tx, scope: AccountingScope, financeDocumentId: string): Promise<void>;
  /**
   * Títulos deixados para trás ainda não conferidos de novo (último `skipped` sem `recovered` depois). FIX-O19 (T4): uma página de
   * até `limit`, em ordem do id, começando DEPOIS de `afterId` e dando a volta (`openSkippedPage`, a mesma regra nos dois).
   */
  openSkipped(tx: Tx, scope: AccountingScope, page: { afterId: string | null; limit: number }): Promise<string[]>;
  /** FIX-O19 (T4): quantos títulos estão abertos (sem limite; é o que a saúde da rotina mostra). */
  countOpenSkipped(tx: Tx, scope: AccountingScope): Promise<number>;
}

/** FIX-O17: rodadas seguidas com erro inesperado no MESMO título de um evento antes de ele ficar para trás (com aviso). */
export const SETTLEMENT_LINK_MAX_ATTEMPTS = 3;

export type SettlementConsumerReport = {
  /** Eventos que o cursor passou nesta rodada. */
  events: number;
  recomputed: number;
  /** Títulos com erro inesperado nesta rodada (esperando a próxima ou deixados para trás). */
  failed: number;
  /** Títulos deixados para trás depois de `SETTLEMENT_LINK_MAX_ATTEMPTS` rodadas (o cursor seguiu; ficou no log com o código). */
  skipped: number;
  /** O cursor parou antes de um evento com erro (a próxima rodada tenta de novo). */
  blocked: boolean;
  /** FIX-O18: títulos deixados para trás (nesta ou em rodadas anteriores) que continuam sem conferência no fim da rodada. */
  openSkipped: number;
};

/** Só o código estável do erro vai para o log (a mensagem crua pode trazer dado interno); o do banco pode vir na causa. */
const stableCode = (error: unknown): string => eventErrorCode(error) ?? 'FISCAL_SETTLEMENT_LINK_UNEXPECTED_ERROR';

/** FIX-O19 (T4): títulos deixados para trás reconferidos por rodada (em rodízio pelo id; a contagem para a saúde não tem limite). */
export const SETTLEMENT_LINK_REVISIT_LIMIT = 100;

/** FIX-O19 (T4): o último título reconferido por empresa, por backend (o rodízio continua dali na rodada seguinte). */
const revisitCursors = new WeakMap<object, Map<string, string>>();
const revisitCursorOf = (owner: object): Map<string, string> => {
  let cursors = revisitCursors.get(owner);
  if (!cursors) {
    cursors = new Map();
    revisitCursors.set(owner, cursors);
  }
  return cursors;
};

export class SettlementLinkConsumer<Tx = unknown> {
  constructor(private readonly deps: { backend: SettlementConsumerBackend<Tx>; service: Pick<SettlementLinkService<Tx>, 'recomputeForFinanceDocument'>; pageSize?: number;
    maxPages?: number; clock?: { now(): Date }; logger?: { error(context: Record<string, unknown>, message: string): void } }) {}

  /**
   * Uma rodada: páginas do log a partir do cursor, só até o limite seguro (FIX-O17: o mesmo da emissão automática — evento de
   * transação ainda aberta nunca é pulado); cada página numa transação (o cursor anda junto com os vínculos). Cada título num
   * ponto de salvamento: erro inesperado num título para a página ANTES do evento dele (o que veio antes fica gravado) até
   * `SETTLEMENT_LINK_MAX_ATTEMPTS` rodadas seguidas; depois ele fica para trás, com aviso no log, e a fila segue.
   */
  async run(scope: AccountingScope): Promise<SettlementConsumerReport> {
    const { backend } = this.deps;
    const report: SettlementConsumerReport = { events: 0, recomputed: 0, failed: 0, skipped: 0, blocked: false, openSkipped: 0 };
    const skippedNow = new Set<string>();
    const state = eventConsumerState(backend);
    const scopeKey = eventScopeKey(scope);
    const pageSize = this.deps.pageSize ?? 200;
    const cursor = await backend.transaction(scope, (tx) => backend.readCursor(tx, scope));
    const nowMs = (this.deps.clock ?? { now: () => new Date() }).now().getTime();
    const { bound, waitingMs } = await safeEventCursorBound({
      state, key: scopeKey, cursor, nowMs, read: () => backend.eventWatermark(scope, cursor),
    });
    if (waitingMs >= EVENT_WATERMARK_ALERT_MS) {
      this.deps.logger?.error({ event: 'fiscal.settlement_link.waiting_open_transaction', cursor, waitingMs },
        'conferência da liquidação esperando uma transação de escrita aberta há muito tempo no banco (o cursor não passa dela para não pular evento)');
    }
    for (let page = 0; page < (this.deps.maxPages ?? 10); page += 1) {
      const done = await backend.transaction(scope, async (tx) => {
        const from = await backend.readCursor(tx, scope);
        if (BigInt(bound) <= BigInt(from)) return { last: true, events: 0, recomputed: 0, failed: 0, skipped: 0, blocked: false };
        const rows = await backend.listEvents(tx, scope, { afterSeq: from, upToSeq: bound, limit: pageSize });
        if (rows.length === 0) return { last: true, events: 0, recomputed: 0, failed: 0, skipped: 0, blocked: false };
        const outcome = { events: 0, recomputed: 0, failed: 0, skipped: 0, blocked: false };
        let reached = from;
        // Cada título uma vez por página, na ordem do primeiro evento que o toca.
        const handled = new Set<string>();
        for (const row of rows) {
          let stop = false;
          for (const documentId of row.financeDocumentIds) {
            if (handled.has(documentId)) continue;
            const key = `${scopeKey}|${row.seq}|${documentId}`;
            try {
              outcome.recomputed += await backend.savepoint(tx, (inner) => this.deps.service.recomputeForFinanceDocument(inner, scope, documentId));
              state.failures.delete(key);
              state.transient.delete(key);
            } catch (error) {
              outcome.failed += 1;
              const code = stableCode(error);
              // FIX-O18 (S1): erro passageiro do banco não conta rodada nem descarta: a página para antes do evento e espera. FIX-O19
              // (T2): até `EVENT_TRANSIENT_MAX_ROUNDS` rodadas seguidas; depois segue o caminho da desistência (trilha e a fila anda).
              const transientRounds = isTransientDatabaseError(error) ? (state.transient.get(key) ?? 0) + 1 : 0;
              let attempts: number;
              if (transientRounds > 0) {
                if (transientRounds <= EVENT_TRANSIENT_MAX_ROUNDS) {
                  state.transient.set(key, transientRounds);
                  this.deps.logger?.error({ event: 'fiscal.settlement_link.transient', eventSeq: row.seq, financeDocumentId: documentId, code, rounds: transientRounds },
                    'conferência da liquidação: erro passageiro do banco neste título; a fila espera a próxima rodada (não conta como tentativa)');
                  stop = true;
                  break;
                }
                attempts = transientRounds;
                this.deps.logger?.error({ event: 'fiscal.settlement_link.transient_exhausted', eventSeq: row.seq, financeDocumentId: documentId, code, rounds: transientRounds },
                  'conferência da liquidação: o erro "passageiro" do banco se repetiu em rodadas demais neste título; ele fica para trás como erro inesperado');
              } else {
                attempts = (state.failures.get(key) ?? 0) + 1;
                if (attempts < SETTLEMENT_LINK_MAX_ATTEMPTS) {
                  state.failures.set(key, attempts);
                  this.deps.logger?.error({ event: 'fiscal.settlement_link.failed', eventSeq: row.seq, financeDocumentId: documentId, code, attempts },
                    'conferência da liquidação falhou neste título; a próxima rodada tenta de novo (o cursor parou antes do evento)');
                  stop = true;
                  break;
                }
              }
              // FIX-O18: o aviso durável vai na MESMA transação em que o cursor passa do evento.
              await backend.recordSkipped(tx, scope, { financeDocumentId: documentId, eventSeq: row.seq, code });
              state.failures.delete(key);
              state.transient.delete(key);
              outcome.skipped += 1;
              skippedNow.add(documentId);
              this.deps.logger?.error({ event: 'fiscal.settlement_link.gave_up', eventSeq: row.seq, financeDocumentId: documentId, code, attempts },
                'conferência da liquidação desistiu deste título depois de várias rodadas: o vínculo dele não foi recalculado e a fila seguiu');
            }
            handled.add(documentId);
          }
          if (stop) {
            outcome.blocked = true;
            break;
          }
          reached = row.seq;
          outcome.events += 1;
        }
        if (!(await backend.advanceCursor(tx, scope, from, reached))) return { last: true, events: 0, recomputed: 0, failed: outcome.failed, skipped: 0, blocked: true };
        return { last: outcome.blocked || rows.length < pageSize, ...outcome };
      });
      report.events += done.events;
      report.recomputed += done.recomputed;
      report.failed += done.failed;
      report.skipped += done.skipped;
      report.blocked ||= done.blocked;
      if (done.last) break;
    }
    report.openSkipped = await this.revisitSkipped(scope, skippedNow, report);
    return report;
  }

  /**
   * FIX-O18: os títulos deixados para trás em rodadas anteriores são conferidos de novo a cada rodada; o que der certo ganha
   * `fiscal.settlement_link.recovered`. Devolve quantos continuam para trás (a rotina fica com falha na saúde enquanto houver algum).
   * FIX-O19 (T3): a reconferência e o registro da volta no MESMO ponto de salvamento — um erro do banco ao gravar a volta de um título
   * desfaz só o dele (antes abortava a transação e desfazia as voltas já gravadas). (T4): no máximo `SETTLEMENT_LINK_REVISIT_LIMIT`
   * por rodada, em rodízio pelo id a partir do último reconferido (os que nunca consertam não escondem os demais); a contagem
   * devolvida é a de TODOS os abertos.
   */
  private async revisitSkipped(scope: AccountingScope, skippedNow: ReadonlySet<string>, report: SettlementConsumerReport): Promise<number> {
    const { backend } = this.deps;
    const cursors = revisitCursorOf(backend);
    const key = eventScopeKey(scope);
    return backend.transaction(scope, async (tx) => {
      for (const documentId of await backend.openSkipped(tx, scope, { afterId: cursors.get(key) ?? null, limit: SETTLEMENT_LINK_REVISIT_LIMIT })) {
        cursors.set(key, documentId);
        if (skippedNow.has(documentId)) continue;
        try {
          report.recomputed += await backend.savepoint(tx, async (inner) => {
            const recomputed = await this.deps.service.recomputeForFinanceDocument(inner, scope, documentId);
            await backend.recordRecovered(inner, scope, documentId);
            return recomputed;
          });
        } catch (error) {
          this.deps.logger?.error({ event: 'fiscal.settlement_link.still_failing', financeDocumentId: documentId, code: stableCode(error) },
            'conferência da liquidação: o título deixado para trás continua falhando');
        }
      }
      return backend.countOpenSkipped(tx, scope);
    });
  }
}
