import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { allocateProportionally } from '../../../../shared/src/money.js';

import { FinanceLedgerError } from './ledger.types.js';

import type { FinanceDirection, LedgerEntryRow, NewAllocation, NewLedgerEntry } from './ledger.types.js';

/**
 * F3-B3: o que cada operação lança no razão (`fin_ledger_entries`). Funções puras, sem banco.
 *
 * - Sinal: receita/entrada +, despesa/saída − (`directionSign`: receber +1, pagar −1).
 * - Título → uma linha de COMPETÊNCIA por linha do rateio, na data de competência.
 * - Baixa → CAIXA do principal rateado pelo rateio do título, mais multa e juros (categoria de sistema
 *   de juros) e desconto (categoria de sistema de desconto) em CAIXA e em COMPETÊNCIA na data da baixa,
 *   rateados pelos centros de custo do título. O principal é rateado pelo ACUMULADO do título: a linha
 *   nova é "quanto a linha deve ter depois desta baixa" menos "o que ela já tem no razão" — quitado o
 *   título, cada linha do rateio fecha no centavo, mesmo com estornos no meio.
 * - Estorno → as mesmas linhas com sinal trocado e `reversal_of`, no dia que `period-lock/reversal-date.ts` decide (não se estorna estorno).
 * - Cancelamento de parcela sem baixa → COMPETÊNCIA negativa rateada pelo acumulado cancelado, na competência do título (mês fechado: hoje).
 * - Renegociação → só a diferença (acréscimo em juros, abatimento em desconto), na competência.
 * - Transferência → duas linhas de CAIXA sem categoria (saída −, entrada +), fora do DRE.
 * Ids por HKDF (`dz23:fin-entry:v1`): a mesma entrada gera os mesmos ids (repetição esbarra no único).
 */
export const FIN_ENTRY_ID_INFO = 'dz23:fin-entry:v1';
const MAX_DESCRIPTION = 300;

export type PostingDocument = { id: string; direction: FinanceDirection; partyId: string | null; competenceDate: string; description: string };
export type PostingAllocation = { categoryId: string; costCenterId?: string | null; amountCents: number };
export type SystemCategoryIds = { interest: string; discount: string };
export type PostingSettlement = {
  id: string; paidOn: string; bankAccountId: string; principalCents: number; fineCents: number; interestCents: number; discountCents: number;
};
export type PostingTransfer = { id: string; fromAccountId: string; toAccountId: string; amountCents: number; transferDate: string; description: string };

type Line = { categoryId: string; costCenterId: string | null; amountCents: number };

export const directionSign = (direction: FinanceDirection): 1 | -1 => (direction === 'receber' ? 1 : -1);

const lowerOrNull = (value: string | null | undefined) => value?.toLowerCase() ?? null;
const keyOf = (categoryId: string, costCenterId: string | null) => `${categoryId.toLowerCase()}|${costCenterId?.toLowerCase() ?? ''}`;
const describe = (prefix: string, text: string) => `${prefix}${text}`.slice(0, MAX_DESCRIPTION);
const entryId = (parts: readonly string[]) => deterministicUuid(FIN_ENTRY_ID_INFO, parts);

/** Linhas do rateio somadas por (categoria, centro), na ordem em que aparecem. */
export function mergeAllocations(allocations: readonly PostingAllocation[]): Line[] {
  const merged = new Map<string, Line>();
  for (const allocation of allocations) {
    const costCenterId = lowerOrNull(allocation.costCenterId);
    const key = keyOf(allocation.categoryId, costCenterId);
    const current = merged.get(key);
    if (current) current.amountCents += allocation.amountCents;
    else merged.set(key, { categoryId: allocation.categoryId.toLowerCase(), costCenterId, amountCents: allocation.amountCents });
  }
  return [...merged.values()];
}

/** Valor rateado pelos centros de custo do rateio (pesos = valor do rateio em cada centro). */
function byCostCenter(amountCents: number, allocations: readonly PostingAllocation[]): Array<{ costCenterId: string | null; amountCents: number }> {
  const centers = new Map<string, { costCenterId: string | null; weight: number }>();
  for (const allocation of allocations) {
    const costCenterId = lowerOrNull(allocation.costCenterId);
    const key = costCenterId ?? '';
    const current = centers.get(key);
    if (current) current.weight += allocation.amountCents;
    else centers.set(key, { costCenterId, weight: allocation.amountCents });
  }
  const list = [...centers.values()];
  const shares = allocateProportionally(amountCents, list.map((center) => center.weight));
  return list.map((center, index) => ({ costCenterId: center.costCenterId, amountCents: shares[index]! })).filter((share) => share.amountCents !== 0);
}

type EntryBase = Pick<NewLedgerEntry, 'partyId' | 'documentId' | 'installmentId' | 'settlementId' | 'transferId' | 'createdBy'>;

function entry(base: EntryBase, row: Omit<NewLedgerEntry, keyof EntryBase | 'reversalOf'> & { reversalOf?: string | null }): NewLedgerEntry {
  return { ...base, reversalOf: null, ...row };
}

/** Título → competência +/− por linha do rateio. `revision` > 0 quando o rateio ou a competência é relançado. */
export function documentEntries(input: { document: PostingDocument; allocations: readonly PostingAllocation[]; actorId: string; revision?: number }): NewLedgerEntry[] {
  const { document } = input;
  const sign = directionSign(document.direction);
  const base: EntryBase = { partyId: lowerOrNull(document.partyId), documentId: document.id.toLowerCase(), installmentId: null, settlementId: null, transferId: null,
    createdBy: input.actorId };
  return mergeAllocations(input.allocations).map((line, index) => entry(base, {
    id: entryId([document.id.toLowerCase(), 'documento', String(input.revision ?? 0), String(index)]),
    basis: 'competencia', entryDate: document.competenceDate, amountCents: sign * line.amountCents, categoryId: line.categoryId, costCenterId: line.costCenterId,
    bankAccountId: null, sourceKind: 'documento', description: describe('', document.description),
  }));
}

/** Soma (com o sinal da direção desfeito) das linhas de caixa do principal já lançadas no título, por (categoria, centro). */
function postedPrincipal(existing: readonly LedgerEntryRow[], sign: 1 | -1): Map<string, number> {
  const posted = new Map<string, number>();
  for (const row of existing) {
    if (row.basis !== 'caixa' || (row.sourceKind !== 'baixa_principal' && row.sourceKind !== 'estorno_baixa_principal') || !row.categoryId) continue;
    const key = keyOf(row.categoryId, row.costCenterId);
    posted.set(key, (posted.get(key) ?? 0) + sign * row.amountCents);
  }
  return posted;
}

/**
 * Baixa de uma parcela. `existing`: linhas do razão do título até agora (o principal já pago sai delas,
 * então as linhas novas somam exatamente o principal desta baixa). `categories` é obrigatório se houver
 * multa, juros ou desconto.
 */
export function settlementEntries(input: {
  document: PostingDocument;
  allocations: readonly PostingAllocation[];
  installmentId: string;
  settlement: PostingSettlement;
  existing: readonly LedgerEntryRow[];
  categories: SystemCategoryIds | null;
  actorId: string;
}): NewLedgerEntry[] {
  const { document, settlement } = input;
  const sign = directionSign(document.direction);
  const settlementId = settlement.id.toLowerCase();
  const base: EntryBase = { partyId: lowerOrNull(document.partyId), documentId: document.id.toLowerCase(), installmentId: input.installmentId.toLowerCase(),
    settlementId, transferId: null, createdBy: input.actorId };
  const bankAccountId = settlement.bankAccountId.toLowerCase();
  const description = describe('Baixa: ', document.description);
  const rows: NewLedgerEntry[] = [];

  const lines = mergeAllocations(input.allocations);
  const posted = postedPrincipal(input.existing, sign);
  const paidBefore = [...posted.values()].reduce((sum, value) => sum + value, 0);
  const target = allocateProportionally(paidBefore + settlement.principalCents, lines.map((line) => line.amountCents));
  lines.forEach((line, index) => {
    const delta = target[index]! - (posted.get(keyOf(line.categoryId, line.costCenterId)) ?? 0);
    if (delta === 0) return;
    rows.push(entry(base, { id: entryId([settlementId, 'baixa_principal', 'caixa', String(index)]), basis: 'caixa', entryDate: settlement.paidOn,
      amountCents: sign * delta, categoryId: line.categoryId, costCenterId: line.costCenterId, bankAccountId, sourceKind: 'baixa_principal', description }));
  });

  const extras: Array<{ kind: 'baixa_multa' | 'baixa_juros' | 'baixa_desconto'; amount: number }> = [
    { kind: 'baixa_multa', amount: settlement.fineCents },
    { kind: 'baixa_juros', amount: settlement.interestCents },
    { kind: 'baixa_desconto', amount: -settlement.discountCents },
  ];
  for (const extra of extras) {
    if (extra.amount === 0) continue;
    if (!input.categories) throw new FinanceLedgerError('FINANCE_LEDGER_INVALID', 'Baixa com multa, juros ou desconto precisa das categorias de sistema.');
    const categoryId = (extra.kind === 'baixa_desconto' ? input.categories.discount : input.categories.interest).toLowerCase();
    for (const basis of ['caixa', 'competencia'] as const) {
      byCostCenter(extra.amount, input.allocations).forEach((share, index) => {
        rows.push(entry(base, { id: entryId([settlementId, extra.kind, basis, String(index)]), basis, entryDate: settlement.paidOn,
          amountCents: sign * share.amountCents, categoryId, costCenterId: share.costCenterId, bankAccountId: basis === 'caixa' ? bankAccountId : null,
          sourceKind: extra.kind, description }));
      });
    }
  }
  return rows;
}

/**
 * F4-H4 (ADR-0006 §2.2/§2.4): baixa SEM CAIXA (retenção na fonte, abatimento da devolução) → só COMPETÊNCIA, na data do
 * fato, na categoria de sistema da dedução, rateada pelos centros de custo do título, com sinal de dedução (receber −,
 * pagar +). Nenhuma linha de caixa: não mexe no saldo da conta nem no fluxo de caixa realizado.
 */
export function deductionEntries(input: {
  document: PostingDocument; allocations: readonly PostingAllocation[]; installmentId: string;
  settlement: { id: string; paidOn: string; principalCents: number }; source: 'retencao' | 'devolucao'; actorId: string;
  /** Quanto vai em cada categoria; a soma é o principal da baixa. */
  parts: ReadonlyArray<{ categoryId: string; amountCents: number }>;
}): NewLedgerEntry[] {
  const { document, settlement } = input;
  const sign = directionSign(document.direction);
  const settlementId = settlement.id.toLowerCase();
  const base: EntryBase = { partyId: lowerOrNull(document.partyId), documentId: document.id.toLowerCase(), installmentId: input.installmentId.toLowerCase(),
    settlementId, transferId: null, createdBy: input.actorId };
  const description = describe(input.source === 'retencao' ? 'Retenção na fonte: ' : 'Devolução: ', document.description);
  return input.parts.flatMap((part, at) => byCostCenter(part.amountCents, input.allocations).map((share, index) => entry(base, {
    id: entryId([settlementId, input.source, 'competencia', at === 0 ? String(index) : `${at}:${index}`]), basis: 'competencia', entryDate: settlement.paidOn,
    amountCents: -sign * share.amountCents, categoryId: part.categoryId.toLowerCase(), costCenterId: share.costCenterId, bankAccountId: null,
    sourceKind: input.source, description,
  })));
}

/**
 * Estorno: cada linha espelhada (mesma base, conta, categoria, centro e transferência; valor com sinal
 * trocado; `reversal_of`). `settlementId`: a baixa de estorno (as linhas ficam ligadas a ela). `entryDate`:
 * o dia do estorno; sem ele, a data da linha (relançamento do título, que corrige a própria competência).
 */
export function mirrorEntries(input: { originals: readonly LedgerEntryRow[]; settlementId?: string | null; actorId: string; description?: string; entryDate?: string }): NewLedgerEntry[] {
  return input.originals.map((original) => {
    if (original.reversalOf) throw new FinanceLedgerError('FINANCE_ENTRY_REVERSAL_MISMATCH', 'Linha de estorno não se estorna de novo.');
    return {
      id: entryId([original.id.toLowerCase(), 'estorno']),
      basis: original.basis,
      entryDate: input.entryDate ?? original.entryDate,
      amountCents: -original.amountCents,
      categoryId: original.categoryId,
      costCenterId: original.costCenterId,
      bankAccountId: original.bankAccountId,
      partyId: original.partyId,
      documentId: original.documentId,
      installmentId: original.installmentId,
      settlementId: input.settlementId === undefined ? original.settlementId : input.settlementId?.toLowerCase() ?? null,
      transferId: original.transferId,
      reversalOf: original.id.toLowerCase(),
      sourceKind: `estorno_${original.sourceKind}`.slice(0, 40),
      description: describe('', input.description ?? `Estorno: ${original.description}`),
      createdBy: input.actorId,
    };
  });
}

/**
 * Cancelamento de parcela sem baixa: competência negativa rateada pelo ACUMULADO cancelado do título
 * (`cancelledBeforeCents` = Σ das parcelas já canceladas); cancelado tudo, cada linha zera no centavo.
 */
export function cancellationEntries(input: {
  document: PostingDocument; allocations: readonly PostingAllocation[]; installmentId: string; amountCents: number; cancelledBeforeCents: number; actorId: string;
  /** Mês da competência fechado: o dia em que o cancelamento entra. */
  entryDate?: string;
}): NewLedgerEntry[] {
  const { document } = input;
  const sign = directionSign(document.direction);
  const lines = mergeAllocations(input.allocations);
  const weights = lines.map((line) => line.amountCents);
  const before = allocateProportionally(input.cancelledBeforeCents, weights);
  const after = allocateProportionally(input.cancelledBeforeCents + input.amountCents, weights);
  const installmentId = input.installmentId.toLowerCase();
  const base: EntryBase = { partyId: lowerOrNull(document.partyId), documentId: document.id.toLowerCase(), installmentId, settlementId: null, transferId: null,
    createdBy: input.actorId };
  return lines.flatMap((line, index) => {
    const delta = after[index]! - before[index]!;
    return delta === 0 ? [] : [entry(base, { id: entryId([installmentId, 'cancelamento', String(index)]), basis: 'competencia', entryDate: input.entryDate ?? document.competenceDate,
      amountCents: -sign * delta, categoryId: line.categoryId, costCenterId: line.costCenterId, bankAccountId: null, sourceKind: 'cancelamento',
      description: describe('Parcela cancelada: ', document.description) })];
  });
}

/** Transferência entre contas: saída − na origem, entrada + no destino; sem categoria (fora do DRE). */
export function transferEntries(input: { transfer: PostingTransfer; actorId: string }): NewLedgerEntry[] {
  const { transfer } = input;
  const transferId = transfer.id.toLowerCase();
  const base: EntryBase = { partyId: null, documentId: null, installmentId: null, settlementId: null, transferId, createdBy: input.actorId };
  const description = describe('Transferência: ', transfer.description);
  return [
    entry(base, { id: entryId([transferId, 'transferencia', 'saida']), basis: 'caixa', entryDate: transfer.transferDate, amountCents: -transfer.amountCents,
      categoryId: null, costCenterId: null, bankAccountId: transfer.fromAccountId.toLowerCase(), sourceKind: 'transferencia', description }),
    entry(base, { id: entryId([transferId, 'transferencia', 'entrada']), basis: 'caixa', entryDate: transfer.transferDate, amountCents: transfer.amountCents,
      categoryId: null, costCenterId: null, bankAccountId: transfer.toAccountId.toLowerCase(), sourceKind: 'transferencia', description }),
  ];
}

/** Rateio herdado na renegociação: o aberto de cada parcela antiga rateado pelo rateio do título dela, somado por (categoria, centro). */
export function inheritedAllocations(items: ReadonlyArray<{ openCents: number; allocations: readonly PostingAllocation[] }>): Line[] {
  const merged = new Map<string, Line>();
  for (const item of items) {
    const lines = mergeAllocations(item.allocations);
    const shares = allocateProportionally(item.openCents, lines.map((line) => line.amountCents));
    lines.forEach((line, index) => {
      const key = keyOf(line.categoryId, line.costCenterId);
      const current = merged.get(key);
      if (current) current.amountCents += shares[index]!;
      else merged.set(key, { categoryId: line.categoryId, costCenterId: line.costCenterId, amountCents: shares[index]! });
    });
  }
  return [...merged.values()].filter((line) => line.amountCents !== 0);
}

/**
 * Rateio do título da renegociação: acréscimo → o herdado mais linhas de juros por centro; abatimento →
 * o herdado reduzido na mesma proporção. Soma sempre aberto + ajuste.
 */
export function renegotiationAllocations(input: { inherited: readonly Line[]; adjustmentCents: number; interestCategoryId: string }): NewAllocation[] {
  const { inherited, adjustmentCents } = input;
  let lines: Line[];
  if (adjustmentCents >= 0) {
    const interest = byCostCenter(adjustmentCents, inherited).map((share) => ({ categoryId: input.interestCategoryId.toLowerCase(), costCenterId: share.costCenterId,
      amountCents: share.amountCents }));
    lines = mergeAllocations([...inherited, ...interest]);
  } else {
    const total = inherited.reduce((sum, line) => sum + line.amountCents, 0) + adjustmentCents;
    const shares = allocateProportionally(total, inherited.map((line) => line.amountCents));
    lines = inherited.map((line, index) => ({ ...line, amountCents: shares[index]! }));
  }
  return lines.filter((line) => line.amountCents > 0).map((line, index) => ({ line: index + 1, categoryId: line.categoryId, costCenterId: line.costCenterId,
    amountCents: line.amountCents }));
}

/** Competência da renegociação: só o ajuste, por centro (acréscimo em juros, abatimento em desconto), na competência do título novo. */
export function adjustmentEntries(input: {
  document: PostingDocument; renegotiationId: string; inherited: readonly PostingAllocation[]; adjustmentCents: number; categories: SystemCategoryIds; actorId: string;
}): NewLedgerEntry[] {
  if (input.adjustmentCents === 0) return [];
  const { document } = input;
  const sign = directionSign(document.direction);
  const categoryId = (input.adjustmentCents > 0 ? input.categories.interest : input.categories.discount).toLowerCase();
  const renegotiationId = input.renegotiationId.toLowerCase();
  const base: EntryBase = { partyId: lowerOrNull(document.partyId), documentId: document.id.toLowerCase(), installmentId: null, settlementId: null, transferId: null,
    createdBy: input.actorId };
  return byCostCenter(input.adjustmentCents, input.inherited).map((share, index) => entry(base, {
    id: entryId([renegotiationId, 'renegociacao', String(index)]), basis: 'competencia', entryDate: document.competenceDate, amountCents: sign * share.amountCents,
    categoryId, costCenterId: share.costCenterId, bankAccountId: null, sourceKind: 'renegociacao', description: describe('Renegociação: ', document.description),
  }));
}
