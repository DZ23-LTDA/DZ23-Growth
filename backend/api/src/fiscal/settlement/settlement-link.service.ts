import { allocateProportionally } from '../../../../shared/src/money.js';

import { ACCOUNTING_WITHHOLDING_KINDS, fiscalModelHasAccountingEvent, fiscalTaxLinesFromSnapshot } from '../../accounting-events/index.js';
import { generatesFinancialEffect } from '../issuance/financial-effects.js';

import type {
  AccountingScope,
  AccountingWithholdingKind,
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
}

/** O que a F3 devolve do título (TitleSettlementState). */
export type FinanceTitleState = Omit<SettlementTitleState, 'id'> & { documentId: string; direction: 'receber' | 'pagar'; withheld: Partial<Record<WithholdingKind, number>> };

const asTitle = (state: FinanceTitleState): SettlementTitleState => ({ ...state, id: state.documentId });

export interface SettlementLinkServiceDeps<Tx> {
  fiscal: SettlementFiscalReader<Tx>;
  links: SettlementLinkRepository<Tx>;
  finance: SettlementFinancePort<Tx>;
  calculations: FiscalCalculationReader<Tx>;
  /** Início do split com ato oficial (K1). Padrão: nenhum ato capturado (`pendente_norma`). */
  splitStartsOn?: (scope: AccountingScope) => string | null;
}

export type SettlementOutcome =
  | { withholding: 'ignorada' | 'sem_retencao' | 'registrada'; links: number }
  | { withholding: 'pendente_conferencia'; code: 'FINANCE_WITHHOLDING_EXCEEDS_OPEN' | 'FISCAL_SETTLEMENT_NO_TITLE' | 'FISCAL_SETTLEMENT_WITHHOLDING_UNSUPPORTED'; links: number };

const CANCEL_REASON = 'Nota fiscal cancelada (protocolo do evento de cancelamento).';

export class SettlementLinkService<Tx = unknown> {
  constructor(private readonly deps: SettlementLinkServiceDeps<Tx>) {}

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

  /** Cancelamento homologado: estorna as retenções e recalcula (o título continua ativo). */
  async onCancelled(tx: Tx, scope: AccountingScope, fact: FiscalDocumentFact): Promise<SettlementOutcome> {
    if (!this.applies(fact)) return { withholding: 'ignorada', links: 0 };
    await this.deps.finance.reverseWithholding(tx, scope, { fiscalDocumentId: fact.id.toLowerCase(), reason: CANCEL_REASON });
    return { withholding: 'registrada', links: await this.recompute(tx, scope, fact.id, { status: 'cancelada' }) };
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
    return fact.purpose === 'normal' && generatesFinancialEffect(fact.environment) && fiscalModelHasAccountingEvent(fact.type);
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
export function withSettlementEffects(accounting: FiscalAccountingPort, effects: Pick<SettlementLinkService<unknown>, 'onAuthorized' | 'onCancelled'>): FiscalAccountingPort {
  return {
    async onDocumentAuthorized(tx, scope, document, actor) {
      const result = await accounting.onDocumentAuthorized(tx, scope, document, actor);
      await effects.onAuthorized(tx, scope, document);
      return result;
    },
    async onDocumentCancelled(tx, scope, document, actor) {
      const result = await accounting.onDocumentCancelled(tx, scope, document, actor);
      await effects.onCancelled(tx, scope, document);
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
  readCursor(tx: Tx, scope: AccountingScope): Promise<string>;
  /** Anda o cursor de `from` para `to` (só para a frente); `false` = outro consumidor andou antes (a página é descartada). */
  advanceCursor(tx: Tx, scope: AccountingScope, from: string, to: string): Promise<boolean>;
  /** Eventos dos tipos do consumidor depois de `afterSeq`, com os títulos da F3 que eles tocam. */
  listEvents(tx: Tx, scope: AccountingScope, filter: { afterSeq: string; limit: number }): Promise<Array<{ seq: string; financeDocumentIds: string[] }>>;
}

export class SettlementLinkConsumer<Tx = unknown> {
  constructor(private readonly deps: { backend: SettlementConsumerBackend<Tx>; service: Pick<SettlementLinkService<Tx>, 'recomputeForFinanceDocument'>; pageSize?: number;
    maxPages?: number }) {}

  /** Uma rodada: páginas do log a partir do cursor; cada página numa transação (o cursor anda junto com os vínculos). */
  async run(scope: AccountingScope): Promise<{ events: number; recomputed: number }> {
    let events = 0;
    let recomputed = 0;
    for (let page = 0; page < (this.deps.maxPages ?? 10); page += 1) {
      const done = await this.deps.backend.transaction(scope, async (tx) => {
        const from = await this.deps.backend.readCursor(tx, scope);
        const rows = await this.deps.backend.listEvents(tx, scope, { afterSeq: from, limit: this.deps.pageSize ?? 200 });
        if (rows.length === 0) return { last: true, events: 0, recomputed: 0 };
        let count = 0;
        for (const documentId of new Set(rows.flatMap((row) => row.financeDocumentIds))) count += await this.deps.service.recomputeForFinanceDocument(tx, scope, documentId);
        if (!(await this.deps.backend.advanceCursor(tx, scope, from, rows.at(-1)!.seq))) return { last: true, events: 0, recomputed: 0 };
        return { last: rows.length < (this.deps.pageSize ?? 200), events: rows.length, recomputed: count };
      });
      events += done.events;
      recomputed += done.recomputed;
      if (done.last) break;
    }
    return { events, recomputed };
  }
}
