/**
 * R27-JAN (R-27-30): CBS e IBS da devolução e da complementar copiados da nota ORIGINAL (sem relógio, banco ou rede).
 * FIX-R27-JAN (R-27-34): na devolução, também ICMS, PIS e COFINS, com a mesma conta das parciais (fontes em `tax-engine/original-taxes.ts`).
 *
 * Fontes: LC 214/2025, art. 12, § 7º (a devolução usa a base e a alíquota da operação original) e art. 17 (alíquotas da data do fato
 * original); NT 2026.005, item 2.4 (na devolução, o grupo IBSCBS do item é espelho do item da nota de fornecimento).
 *
 * - Base e valor da parte: o acumulado de tudo o que foi devolvido até aqui menos o que as devoluções vivas já levaram. As que copiaram
 *   da original entram pelos valores REAIS delas (`mirroredPartsOf`); as anteriores à virada, que refaziam a conta, pela proporção. Por
 *   isso as parciais fecham na original mesmo depois de cancelar uma do meio.
 * - Cada nota também fecha sozinha: o valor fica a no máximo 1 centavo de base × alíquota (tolerância de 0,01 da NT 2025.002).
 * - Original sem base e alíquota: `null`. Quem calcula recusa; aqui nada é inventado.
 */
import { taxOf } from '../../../../../shared/src/fiscal-math.js';
import { divideRoundHalfEven } from '../../../../../shared/src/rounding.js';
import { OTHER_ON_TOP_TAXES } from '../../price-composition/composition.types.js';
import { ORIGINAL_NOTE_RULE_PREFIX } from '../../tax-engine/calculation.types.js';

import type { TaxCalculationTaxLine } from '../../tax-engine/calculation.repository.js';
import type { OriginalIbsCbs, OriginalTaxLine, OriginalTaxes } from '../../tax-engine/calculation.types.js';
import type { MirroredPart, MirroredTaxes, OnTopAmounts, OriginalReform, ReturnOriginalItem, TakenAmounts } from './return.types.js';

const PPM = 1_000_000n;
export const REFORM_TAX_KINDS = ['cbs', 'ibs_uf', 'ibs_mun'] as const;
const COPIED_TAX_KINDS: readonly string[] = ['icms', 'icms_difal', 'fcp', 'pis', 'cofins'];
const isReform = (kind: string) => (REFORM_TAX_KINDS as readonly string[]).includes(kind);

const share = (totalCents: number, part: number, whole: number): number =>
  (whole <= 0 ? 0 : Number(divideRoundHalfEven(BigInt(totalCents) * BigInt(part), BigInt(whole))));

type SnapshotItem = { itemId: string; grossCents?: unknown; allocated?: unknown; taxes: readonly TaxCalculationTaxLine[] };
const cents = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) ? value : 0);

/** CBS e IBS do item da nota emitida pelo DZ23, como o cálculo dela gravou. Sem as três linhas na mesma base e classificação: `null`. */
export function reformOfSnapshot(item: SnapshotItem, discountCents: number, cclasstrib: string | null): OriginalReform | null {
  const found = REFORM_TAX_KINDS.map((kind) => item.taxes.filter((line) => line.taxKind === kind));
  const lines = found.map((entries) => entries[0]);
  const [first] = lines;
  if (!first || cclasstrib === null || found.some((entries) => entries.length !== 1)
    || lines.some((line) => line!.baseCents !== first.baseCents || line!.cst !== cclasstrib.slice(0, 3))) return null;
  const allocated = (item.allocated ?? {}) as Record<string, unknown>;
  return {
    cclasstrib, baseCents: first.baseCents,
    valueCents: cents(item.grossCents) - discountCents - cents(allocated.discountCents) + cents(allocated.freightCents) + cents(allocated.insuranceCents) + cents(allocated.otherCents),
    lines: lines.map((line) => {
      const detail = (line as { detail?: { nominalRatePpm?: number; rateReductionPpm?: number } }).detail;
      return { taxKind: line!.taxKind as (typeof REFORM_TAX_KINDS)[number], ratePpm: line!.ratePpm, amountCents: line!.amountCents, informative: line!.informative,
        ...(detail?.nominalRatePpm !== undefined && detail.rateReductionPpm !== undefined ? { nominalRatePpm: detail.nominalRatePpm, rateReductionPpm: detail.rateReductionPpm } : {}) };
    }),
  };
}

/** Os valores que uma devolução já emitida levou da linha. */
export function takenOfSnapshot(item: SnapshotItem & { discountCents?: unknown }): TakenAmounts {
  const allocated = (item.allocated ?? {}) as Record<string, unknown>;
  return { grossCents: cents(item.grossCents), ...(item.discountCents === undefined ? {} : { discountCents: cents(item.discountCents) }),
    header: { freightCents: cents(allocated.freightCents), insuranceCents: cents(allocated.insuranceCents), otherCents: cents(allocated.otherCents), discountCents: cents(allocated.discountCents) }, onTop: onTopOfSnapshot(item) };
}

/** O IPI e o ICMS-ST que a nota cobrou na linha. */
export function onTopOfSnapshot(item: Pick<SnapshotItem, 'taxes'>): OnTopAmounts {
  return Object.fromEntries(OTHER_ON_TOP_TAXES.flatMap((kind) => {
    const line = item.taxes.find((entry) => entry.taxKind === kind && !entry.informative);
    return line ? [[kind, line.amountCents]] : [];
  }));
}

/** As partes da linha que saiu com o preço composto (o desconto é o que falta para o líquido gravado na composição) e o que o cliente pagou por ela. */
export function composedOfSnapshot(item: SnapshotItem & { payableCents?: unknown }, netCents: number): { parts: NonNullable<ReturnOriginalItem['composed']>; payableCents: number } {
  const allocated = (item.allocated ?? {}) as Record<string, unknown>;
  const [productCents, freightCents, insuranceCents, otherCents] = [cents(item.grossCents), cents(allocated.freightCents), cents(allocated.insuranceCents), cents(allocated.otherCents)];
  return { parts: { productCents, freightCents, insuranceCents, otherCents, discountCents: productCents + freightCents + insuranceCents + otherCents - netCents }, payableCents: cents(item.payableCents) };
}

/** ICMS, PIS e COFINS do item da nota emitida pelo DZ23, como o cálculo dela gravou. Imposto repetido no item: `null`. */
export function taxesOfSnapshot(item: Pick<SnapshotItem, 'taxes'>): NonNullable<ReturnOriginalItem['taxes']> | null {
  const found = item.taxes.filter((line) => COPIED_TAX_KINDS.includes(line.taxKind));
  if (new Set(found.map((line) => line.taxKind)).size !== found.length) return null;
  return {
    pisCofins: true,
    lines: found.map((line) => {
      const { baseReductionPpm, interstateRatePpm } = (line as { detail?: { baseReductionPpm?: number; interstateRatePpm?: number } }).detail ?? {};
      const detail = { ...(baseReductionPpm === undefined ? {} : { baseReductionPpm }), ...(interstateRatePpm === undefined ? {} : { interstateRatePpm }) };
      return { taxKind: line.taxKind as OriginalTaxLine['taxKind'], baseCents: line.baseCents, ratePpm: line.ratePpm, amountCents: line.amountCents, informative: line.informative,
        ...(Object.keys(detail).length > 0 ? { detail } : {}) };
    }),
  };
}

/** Por item, o ICMS, o PIS e a COFINS que uma devolução já emitida copiou da original. */
export function mirroredTaxesOf(taxes: readonly TaxCalculationTaxLine[]): MirroredTaxes {
  return taxes.filter((line) => line.ruleId.startsWith(ORIGINAL_NOTE_RULE_PREFIX) && COPIED_TAX_KINDS.includes(line.taxKind))
    .map((line) => ({ taxKind: line.taxKind as OriginalTaxLine['taxKind'], baseCents: line.baseCents }));
}

/** Por item, a CBS e o IBS que uma devolução já emitida levou da original (só as que copiaram dela). */
export function mirroredPartsOf(items: ReadonlyArray<Pick<SnapshotItem, 'itemId' | 'taxes'>>): Map<string, MirroredPart> {
  const out = new Map<string, MirroredPart>();
  for (const item of items) {
    const lines = item.taxes.filter((line) => line.ruleId.startsWith(ORIGINAL_NOTE_RULE_PREFIX) && isReform(line.taxKind));
    if (lines.length === 0) continue;
    const amountOf = (kind: string) => lines.find((line) => line.taxKind === kind)?.amountCents ?? 0;
    out.set(item.itemId, { baseCents: lines[0]!.baseCents, amounts: { cbs: amountOf('cbs'), ibs_uf: amountOf('ibs_uf'), ibs_mun: amountOf('ibs_mun') } });
  }
  return out;
}

const partOf = (accessKey: string, original: OriginalReform, informative: boolean, baseCents: number, amountOf: (index: number) => number): OriginalIbsCbs => ({
  accessKey, baseCents,
  lines: original.lines.map((line, index) => ({ taxKind: line.taxKind, ratePpm: line.ratePpm, amountCents: amountOf(index), informative: line.informative ?? informative,
    ...(line.nominalRatePpm !== undefined && line.rateReductionPpm !== undefined ? { nominalRatePpm: line.nominalRatePpm, rateReductionPpm: line.rateReductionPpm } : {}) })),
});

/**
 * Centavo permitido para a nota fechar sozinha: a no máximo 1 centavo de base × alíquota, sem negativo. `rounded`: conta a partir do valor já
 * arredondado em centavos, como o emissor confere a tolerância da NT 2025.002.
 */
function withinOneCent(amountCents: number, baseCents: number, ratePpm: number, rounded: boolean): number {
  if (rounded) {
    const due = taxOf(baseCents, ratePpm);
    return Math.max(0, due - 1, Math.min(due + 1, amountCents));
  }
  const exact = BigInt(baseCents) * BigInt(ratePpm);
  const most = Number(exact / PPM) + 1;
  const least = Number((exact + PPM - 1n) / PPM) - 1;
  return Math.max(0, least, Math.min(most, amountCents));
}

/** `invoiced`, `before` (devolvido antes) e `requested` em décimos de milésimo. */
interface Units {
  invoiced: number;
  before: number;
  requested: number;
}

/** A base que esta devolução leva (`baseCents`) e as acumuladas que a explicam; `mirrored` = o que as devoluções vivas já copiaram dela. */
function returnedBase(originalCents: number, units: Units, mirrored: ReadonlyArray<{ units: number; baseCents: number }>) {
  const after = units.before + units.requested;
  const recalculated = Math.max(0, units.before - mirrored.reduce((sum, entry) => sum + entry.units, 0));
  const cumulativeBase = share(originalCents, after, units.invoiced);
  const recalculatedBase = share(originalCents, recalculated, units.invoiced);
  return { last: after >= units.invoiced, cumulativeBase, recalculatedBase,
    baseCents: Math.max(0, cumulativeBase - recalculatedBase - mirrored.reduce((sum, entry) => sum + entry.baseCents, 0)) };
}

/** CBS e IBS da devolução; `mirrored` = devoluções vivas que copiaram da original. */
export function mirroredReturnPart(accessKey: string, original: OriginalReform, units: Units,
  mirrored: ReadonlyArray<{ units: number; part: MirroredPart }>, informative: boolean): OriginalIbsCbs {
  const { last, cumulativeBase, recalculatedBase, baseCents } = returnedBase(original.baseCents, units, mirrored.map((entry) => ({ units: entry.units, baseCents: entry.part.baseCents })));
  return partOf(accessKey, original, informative, baseCents, (index) => {
    const line = original.lines[index]!;
    if (last && units.before === 0) return line.amountCents;
    // O centavo que a composição do preço pôs no tributo volta na primeira parte: deixado para a última, podia não caber nela.
    const adjusted = line.amountCents - taxOf(original.baseCents, line.ratePpm);
    const cumulative = last ? line.amountCents : taxOf(cumulativeBase, line.ratePpm) + adjusted;
    const taken = taxOf(recalculatedBase, line.ratePpm) + mirrored.reduce((sum, entry) => sum + entry.part.amounts[line.taxKind], 0);
    return withinOneCent(cumulative - taken, baseCents, line.ratePpm, last || adjusted !== 0);
  });
}

/**
 * ICMS, PIS e COFINS da devolução, cada um com a base e a alíquota dele na original. As bases das parciais somam a da original; o valor é
 * sempre base × alíquota exato, porque o contrato do open_notas_br não aceita 1 centavo de diferença nestes impostos (só na CBS e no IBS).
 */
export function mirroredTaxesPart(accessKey: string, original: NonNullable<ReturnOriginalItem['taxes']>, units: Units,
  mirrored: ReadonlyArray<{ units: number; taxes: MirroredTaxes }>): OriginalTaxes {
  return { accessKey, pisCofins: original.pisCofins, lines: original.lines.map((line) => {
    const { baseCents } = returnedBase(line.baseCents, units, mirrored.flatMap((entry) =>
      entry.taxes.filter((tax) => tax.taxKind === line.taxKind).map((tax) => ({ units: entry.units, baseCents: tax.baseCents }))));
    return { ...line, baseCents, amountCents: taxOf(baseCents, line.ratePpm) };
  }) };
}

/** O complemento de preço leva base na mesma proporção da original e as alíquotas dela. Original sem valor da operação: `null`. */
export function mirroredComplementPart(accessKey: string, original: OriginalReform, amountCents: number, informative: boolean): OriginalIbsCbs | null {
  if (original.valueCents === null || original.valueCents <= 0) return null;
  const baseCents = share(original.baseCents, amountCents, original.valueCents);
  return partOf(accessKey, original, informative, baseCents, (index) => taxOf(baseCents, original.lines[index]!.ratePpm));
}
