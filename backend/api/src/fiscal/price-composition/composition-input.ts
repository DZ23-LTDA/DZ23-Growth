/**
 * R27-B6 (C1): da composição do preço para a nota. A nota não refaz a conta: leva ao motor as partes que a composição separou, e o
 * resultado tem de dar o mesmo valor, em centavos.
 */
import { formatBRL, multiplyQuantity, sumCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { OTHER_ON_TOP_TAXES, PriceCompositionError } from './composition.types.js';

import type { IcmsBaseAnswer } from '../../../../shared/src/icms-base-choice.js';
import type { CollectedTaxes, SaleTaxSplit } from '../../../../shared/src/price-tax.js';
import type { TaxCalculationInput, TaxCalculationResult } from '../tax-engine/calculation.types.js';
import type { ComposedAmounts } from './composition.types.js';

/** O insumo da nota. No preço "sem", as partes são as combinadas: o insumo é o de sempre. */
export function withComposedPrice(input: TaxCalculationInput, amounts: ComposedAmounts): TaxCalculationInput {
  if (amounts.mode === 'sem') return input;
  return { ...input, items: input.items.map((item, index) => {
    const { net: { totalCents: _total, ...parts }, adjusted } = amounts.lines[index]!;
    return { ...item, composedPrice: { ...parts, adjusted } };
  }) };
}

/** O que o cliente paga pela nota calculada: o total do documento mais CBS e IBS cobrados por fora. */
export const payableOf = (totals: Pick<TaxCalculationResult['totals'], 'documentCents' | 'payableCents'>): number => totals.payableCents ?? totals.documentCents;

const ON_TOP_KINDS = { cbsIbsCents: ['cbs', 'ibs_uf', 'ibs_mun'], otherOnTopCents: OTHER_ON_TOP_TAXES as readonly string[] } as const;

/** Quanto do valor da nota calculada é tributo cobrado do cliente. Linha informativa é só destaque. */
export function collectedTaxesOf(items: ReadonlyArray<{ taxes: ReadonlyArray<{ taxKind: string; amountCents: number; informative: boolean }> }>): CollectedTaxes {
  const lines = items.flatMap((item) => item.taxes).filter((line) => !line.informative);
  const total = (kinds: readonly string[]) => sumCents(lines.filter((line) => kinds.includes(line.taxKind)).map((line) => line.amountCents));
  return { cbsIbsCents: total(ON_TOP_KINDS.cbsIbsCents), otherOnTopCents: total(ON_TOP_KINDS.otherOnTopCents) };
}

/**
 * A conta de agora é a que foi gravada quando a pessoa confirmou? Confere só as linhas desta nota (a venda com produto e serviço tem duas).
 * Regra, cadastro ou item mudou → recusa com os dois valores; nunca nota de um valor e cobrança de outro. A venda já está confirmada: o texto
 * diz o que dá para fazer com ela.
 */
export function assertSameAsRecorded(recorded: SaleTaxSplit, now: ComposedAmounts, itemIds: readonly string[]): void {
  const saved = itemIds.map((itemId) => recorded.lines.find((line) => line.itemId === itemId));
  const same = recorded.mode === now.mode && saved.every((line, index) => {
    const current = now.lines[index]!;
    return line !== undefined && line.netCents === current.net.totalCents && line.cbsCents === current.taxes.cbsCents
      && line.ibsCents === current.taxes.ibsUfCents + current.taxes.ibsMunCents && line.payableCents === current.payableCents;
  });
  if (same) return;
  const total = (pick: (line: SaleTaxSplit['lines'][number]) => number) => sumCents(saved.map((line) => (line ? pick(line) : 0)));
  const [paid, taxes] = [total((line) => line.payableCents), total((line) => line.cbsCents + line.ibsCents)];
  const amounts = paid === now.payableCents
    ? `CBS e IBS dentro do preço: ${formatBRL(taxes)} na venda e ${formatBRL(now.cbsCents + now.ibsCents)} na conta de agora`
    : `o cliente paga ${formatBRL(paid)}, e a conta de agora dá ${formatBRL(now.payableCents)}`;
  throw new PriceCompositionError('PRICE_COMPOSITION_STALE', amounts, `Nenhuma nota foi emitida: um imposto ou cadastro mudou depois que esta venda foi confirmada. ${UNDO_SALE}`);
}

/** O que dá para fazer com a venda confirmada cuja nota não pode sair. */
const UNDO_SALE = 'Fale com o contador. Para emitir pelo DZ23, cancele a venda ou registre a devolução dela e faça uma venda nova.';

/** P257: o estado proíbe, na data da nota, a base com que a venda foi confirmada. */
export const barredBase = ({ uf, act, confirmed }: { uf: string; act: string; confirmed: IcmsBaseAnswer }): PriceCompositionError =>
  new PriceCompositionError('PRICE_COMPOSITION_ICMS_BASE_BARRED', undefined, `Nenhuma nota foi emitida. Esta venda foi confirmada com a CBS e o IBS ${confirmed} da base do ICMS, `
    + `e em ${uf} a regra que vale na data da nota manda o contrário (${act}). ${UNDO_SALE}`);

/** A orientação da Receita do estado diz o contrário da base com que a venda foi confirmada: a nota sai, com o aviso. */
export const contraryGuidance = ({ uf, act, confirmed }: { uf: string; act: string; confirmed: IcmsBaseAnswer }): string =>
  `Esta venda foi confirmada com a CBS e o IBS ${confirmed} da base do ICMS, e a Receita do ${uf} orienta o contrário (${act}). `
    + 'A nota sai como a venda foi confirmada. Confira com o contador.';

/** A pessoa ainda está confirmando: ela confere o total de agora. */
export const stalePrice = (recordedCents: number, nowCents: number): PriceCompositionError =>
  new PriceCompositionError('PRICE_COMPOSITION_STALE', `valor combinado: ${formatBRL(recordedCents)}; valor de agora: ${formatBRL(nowCents)}`);

const SCALE = 10n ** 10n;

/**
 * Valor unitário da linha composta. Em centavos quando quantidade × unitário já dá o total do produto; senão com até 10 casas (vUnCom,
 * MOC 7.0, Anexo I, I10a), que é o que a nota aceita.
 */
export function composedUnitPrice(productCents: number, quantity: string): { unitCents: number; unitDec?: string } {
  const [whole = '0', fraction = ''] = quantity.split('.');
  const units = BigInt(`${whole}${fraction.padEnd(4, '0')}`);
  const unitCents = Number(divideRoundHalfEven(BigInt(productCents) * 10_000n, units));
  if (multiplyQuantity(unitCents, quantity) === productCents) return { unitCents };
  // Centavos ÷ quantidade, em reais com 10 casas.
  const scaled = divideRoundHalfEven(BigInt(productCents) * 10_000n * (SCALE / 100n), units);
  return { unitCents, unitDec: `${scaled / SCALE}.${String(scaled % SCALE).padStart(10, '0')}` };
}
