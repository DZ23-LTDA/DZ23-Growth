/**
 * F4-E4: regras puras da devolução e da complementar (sem relógio, banco ou rede).
 *
 * - Quantidade em texto decimal de até 4 casas (F2) vira inteiro em décimos de milésimo para somar sem float.
 * - Saldo por item: faturado − devolvido com nota viva; pedir mais → 409 FISCAL_RETURN_EXCEEDS_ORIGINAL com o detalhe.
 * - Desconto do item e frete/seguro/outras/desconto do cabeçalho voltam na proporção DEVOLVIDA, por fração ACUMULADA
 *   (parte = proporção depois − o que as devoluções vivas já levaram, NBR 5891): as devoluções parciais somam exatamente o original e a
 *   última leva o resto, mesmo depois de cancelar uma do meio. O valor do produto segue a mesma conta (R27), nunca quantidade × preço. O cabeçalho pesa pelo valor já com o desconto do item, como a venda o dividiu (`allocateHeader`). Ex.: frete de R$ 9,00 em 3 devoluções de 1/3 → 3,00 + 3,00 + 3,00; desconto de 1,00 em 1/3 → 0,33 + 0,34 + 0,33.
 * - Regra de operação (C2): finalidade da nota + sentido pelo 1º dígito do CFOP (1, 2, 3 entrada; 5, 6, 7 saída — Tabela
 *   CFOP do Convênio s/nº de 1970, Ajuste SINIEF 07/01): a devolução de VENDA é entrada (ex.: 1.202/2.202), a devolução de
 *   COMPRA é saída (ex.: 5.202/6.202). Qual CFOP e qual CST ficam na regra que o contador valida (decisão 2 do plano).
 */

import { divideRoundHalfEven } from '../../../../../shared/src/rounding.js';
import { OTHER_ON_TOP_TAXES } from '../../price-composition/composition.types.js';
import { mirroredComplementPart, mirroredReturnPart, mirroredTaxesPart } from './return-mirror.js';
import { FiscalReturnError } from './return.types.js';

import type { OperationRule } from '../../profile/fiscal-profile.types.js';
import type { OriginalIbsCbs, OriginalTaxes } from '../../tax-engine/calculation.types.js';
import type { ReturnCalculationDraft } from '../../tax-engine/preview.service.js';
import type { ComplementaryInput, ReturnLine, ReturnOriginal, ReturnOriginalItem, ReturnedLine, TakenAmounts } from './return.types.js';

const SCALE = 10_000;
const QUANTITY = /^(\d{1,9})(?:\.(\d{1,4}))?$/u;

/** "2.5" → 25000; inválido → null. */
export function quantityUnits(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = QUANTITY.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * SCALE + Number((match[2] ?? '').padEnd(4, '0'));
}

/** 25000 → "2.5"; 0 → "0". */
export function formatUnits(units: number): string {
  const whole = Math.trunc(units / SCALE);
  const fraction = String(units % SCALE).padStart(4, '0').replace(/0+$/u, '');
  return fraction === '' ? String(whole) : `${whole}.${fraction}`;
}

/** Parte acumulada (NBR 5891): `total × numerador / denominador`. */
function cumulativeShare(totalCents: number, numerator: number, denominator: number): number {
  if (denominator <= 0 || totalCents === 0) return 0;
  return Number(divideRoundHalfEven(BigInt(totalCents) * BigInt(numerator), BigInt(denominator)));
}

/**
 * A parte desta devolução: o acumulado até aqui menos o que as devoluções vivas já levaram, pelos valores REAIS delas. Devolução sem o valor
 * gravado entra pela proporção. `units` e `taken[].units` em décimos de milésimo.
 */
function remainingShare(totalCents: number, units: { invoiced: number; before: number; requested: number }, taken: ReadonlyArray<{ units: number; cents: number | undefined }>): number {
  const recorded = taken.flatMap((entry) => (entry.cents === undefined ? [] : [{ units: entry.units, cents: entry.cents }]));
  const unrecorded = Math.max(0, units.before - recorded.reduce((sum, entry) => sum + entry.units, 0));
  return Math.max(0, cumulativeShare(totalCents, units.before + units.requested, units.invoiced) - cumulativeShare(totalCents, unrecorded, units.invoiced)
    - recorded.reduce((sum, entry) => sum + entry.cents, 0));
}

/** Linhas pedidas: cada item da original uma vez, quantidade > 0 com até 4 casas. */
export function assertReturnLines(original: Pick<ReturnOriginal, 'items'>, lines: readonly ReturnLine[]): void {
  const known = new Set(original.items.map((item) => item.itemId));
  const seen = new Set<string>();
  const problems: Array<{ itemId: string; problem: string }> = [];
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 990) throw new FiscalReturnError('FISCAL_RETURN_LINES_INVALID');
  for (const line of lines) {
    const units = quantityUnits(line?.quantity);
    if (typeof line?.itemId !== 'string' || !known.has(line.itemId)) problems.push({ itemId: String(line?.itemId), problem: 'item que não está na nota original' });
    else if (seen.has(line.itemId)) problems.push({ itemId: line.itemId, problem: 'item repetido' });
    else if (units === null || units <= 0) problems.push({ itemId: line.itemId, problem: 'quantidade maior que zero, com até 4 casas' });
    if (typeof line?.itemId === 'string') seen.add(line.itemId);
  }
  if (problems.length > 0) throw new FiscalReturnError('FISCAL_RETURN_LINES_INVALID', undefined, { problems });
}

/** Soma por item das linhas (em décimos de milésimo). */
export function unitsByItem(lines: readonly ReturnLine[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) out.set(line.itemId, (out.get(line.itemId) ?? 0) + (quantityUnits(line.quantity) ?? 0));
  return out;
}

export interface ReturnBalanceLine {
  itemId: string;
  description: string;
  invoiced: string;
  returned: string;
  available: string;
}

export function returnBalance(original: Pick<ReturnOriginal, 'items'>, prior: readonly ReturnLine[]): ReturnBalanceLine[] {
  const returned = unitsByItem(prior);
  return original.items.map((item) => {
    const invoiced = quantityUnits(item.quantity) ?? 0;
    const used = Math.min(returned.get(item.itemId) ?? 0, invoiced);
    return { itemId: item.itemId, description: item.description, invoiced: formatUnits(invoiced), returned: formatUnits(used), available: formatUnits(invoiced - used) };
  });
}

/** Soma (devolvido antes + pedido) ≤ faturado em cada item; senão 409 com a lista. */
export function assertWithinInvoiced(original: Pick<ReturnOriginal, 'items'>, lines: readonly ReturnLine[], prior: readonly ReturnLine[]): void {
  const before = unitsByItem(prior);
  const over: Array<{ itemId: string; invoiced: string; alreadyReturned: string; requested: string }> = [];
  for (const line of lines) {
    const item = original.items.find((entry) => entry.itemId === line.itemId)!;
    const invoiced = quantityUnits(item.quantity) ?? 0;
    const already = before.get(line.itemId) ?? 0;
    const requested = quantityUnits(line.quantity) ?? 0;
    if (already + requested > invoiced) {
      over.push({ itemId: line.itemId, invoiced: formatUnits(invoiced), alreadyReturned: formatUnits(already), requested: formatUnits(requested) });
    }
  }
  if (over.length > 0) throw new FiscalReturnError('FISCAL_RETURN_EXCEEDS_ORIGINAL', undefined, { items: over });
}

/** Valor do item com o desconto dele, "acumulado" até uma quantidade: o peso com que a venda dividiu o cabeçalho. */
function netShare(item: ReturnOriginalItem, units: number): number {
  return cumulativeShare(item.grossCents - item.discountCents, units, quantityUnits(item.quantity) ?? 0);
}

/** R27-JAN: o documento sai a partir da virada → CBS e IBS vêm da original. */
export interface MirrorMode {
  /** A original é de antes da cobrança: a CBS e o IBS dela são só destaque. */
  beforeStart: boolean;
  /** O documento sai quando PIS e COFINS já acabaram: a devolução não os leva. */
  pisCofinsEnded: boolean;
}

/** `original` ausente: antes da virada, a conta e o insumo são os de sempre. */
function draftItem(item: ReturnOriginalItem, quantity: string, unitCents: number, discountCents: number, original?: OriginalIbsCbs | null,
  originalTaxes?: OriginalTaxes | null): ReturnCalculationDraft['items'][number] {
  return {
    itemId: item.itemId, description: item.description.slice(0, 120), ncm: item.ncm, cest: item.cest, origin: item.origin, nbs: item.nbs,
    lc116: item.lc116, cclasstrib: (original && item.ibsCbs?.cclasstrib) || item.cclasstrib, indOp: item.indOp, quantity, unitCents, discountCents,
    // A devolução e o complemento de preço não são o fornecimento que é fato gerador do Imposto Seletivo.
    selectiveTaxTrigger: false,
    ...(original === undefined ? {} : { originalIbsCbs: original }),
    ...(originalTaxes === undefined ? {} : { originalTaxes }),
  };
}

/** Rascunho da prévia (C5) da devolução: itens e quantidades pedidos, descontos e cabeçalho na proporção acumulada. */
export function buildReturnDraft(original: ReturnOriginal, lines: readonly ReturnLine[], prior: readonly ReturnedLine[], operationRuleId: string,
  mirror?: MirrorMode): ReturnCalculationDraft {
  const before = unitsByItem(prior);
  const now = unitsByItem(lines);
  const totalNet = original.items.reduce((sum, item) => sum + item.grossCents - item.discountCents, 0);
  const netBefore = original.items.reduce((sum, item) => sum + netShare(item, before.get(item.itemId) ?? 0), 0);
  const netAfter = original.items.reduce((sum, item) => sum + netShare(item, (before.get(item.itemId) ?? 0) + (now.get(item.itemId) ?? 0)), 0);
  const items = lines.map((line) => {
    const item = original.items.find((entry) => entry.itemId === line.itemId)!;
    const invoiced = quantityUnits(item.quantity) ?? 0;
    const already = before.get(item.itemId) ?? 0;
    const requested = quantityUnits(line.quantity) ?? 0;
    const units = { invoiced, before: already, requested };
    const returned = prior.filter((entry) => entry.itemId === item.itemId).map((entry) => ({ ...entry, units: quantityUnits(entry.quantity) ?? 0 }));
    const mirrored = !mirror ? undefined : !item.ibsCbs ? null
      : mirroredReturnPart(original.accessKey, item.ibsCbs, units, returned.flatMap((entry) => (entry.mirrored ? [{ units: entry.units, part: entry.mirrored }] : [])), mirror.beforeStart);
    const source = item.taxes && mirror?.pisCofinsEnded ? { pisCofins: false, lines: item.taxes.lines.filter((entry) => entry.taxKind !== 'pis' && entry.taxKind !== 'cofins') } : item.taxes;
    const share = (cents: number, taken: (amounts: TakenAmounts) => number | undefined) => remainingShare(cents, units, returned.map((entry) => ({ units: entry.units, cents: entry.taken && taken(entry.taken) })));
    const gross = share(item.grossCents, (amounts) => amounts.grossCents);
    const discount = Math.min(gross, share(item.discountCents, (amounts) => amounts.discountCents));
    const { composed } = item;
    const parts = composed && { productCents: gross, discountCents: discount, freightCents: share(composed.freightCents, (amounts) => amounts.header.freightCents),
      insuranceCents: share(composed.insuranceCents, (amounts) => amounts.header.insuranceCents), otherCents: share(composed.otherCents, (amounts) => amounts.header.otherCents), adjusted: [] as [] };
    const taxes = source && mirroredTaxesPart(original.accessKey, source, units,
      returned.flatMap((entry) => (entry.mirroredTaxes ? [{ units: entry.units, taxes: entry.mirroredTaxes }] : [])));
    const onTop = item.onTop && Object.fromEntries(OTHER_ON_TOP_TAXES.flatMap((kind) => {
      const total = item.onTop?.[kind];
      return total === undefined ? [] : [[kind, share(total, (amounts) => amounts.onTop[kind] ?? 0)]];
    }));
    return { ...draftItem(item, formatUnits(requested), item.unitCents, discount, mirrored, taxes), originalGrossCents: gross, ...(item.discountCents > 0 ? { originalDiscountCents: item.discountCents } : {}), ...(parts ? { composedPrice: parts } : {}), ...(onTop ? { originalOnTop: onTop } : {}) };
  });
  const net = items.reduce((sum, item) => sum + item.originalGrossCents - item.discountCents, 0);
  const known = prior.every((line) => line.taken);
  // Sem valor nas linhas não há como repartir o cabeçalho: ele fica para a próxima parte.
  const header = (part: keyof ReturnOriginal['header']) => {
    const taken = known ? prior.reduce((sum, line) => sum + line.taken!.header[part], 0) : cumulativeShare(original.header[part], netBefore, totalNet);
    return net === 0 ? 0 : Math.max(0, cumulativeShare(original.header[part], netAfter, totalNet) - taken);
  };
  return {
    operationRuleId,
    recipient: { ...original.recipient },
    header: {
      freightCents: header('freightCents'), insuranceCents: header('insuranceCents'), otherCents: header('otherCents'),
      discountCents: Math.min(net, header('discountCents')),
    },
    originalFactDate: original.factDate,
    items,
  };
}

/** Rascunho da complementar de valor: o item da original com o valor que faltou (quantidade 1, preço = complemento). */
export function buildComplementaryDraft(original: ReturnOriginal, complement: ComplementaryInput, operationRuleId: string, mirror?: MirrorMode): ReturnCalculationDraft {
  const item = original.items.find((entry) => entry.itemId === complement.itemId)!;
  const mirrored = !mirror ? undefined : !item.ibsCbs ? null : mirroredComplementPart(original.accessKey, item.ibsCbs, complement.amountCents, mirror.beforeStart);
  return {
    operationRuleId,
    recipient: { ...original.recipient },
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    originalFactDate: original.factDate,
    items: [draftItem(item, '1', complement.amountCents, 0, mirrored)],
  };
}

/* ------------------------------------------------------------------------------------------------
 * Regra de operação da nota (C2)
 * ---------------------------------------------------------------------------------------------- */

export type CfopDirection = 'entrada' | 'saida';

export function directionOfCfop(cfop: string | null): CfopDirection | null {
  const first = (cfop ?? '').replace(/\D/gu, '').charAt(0);
  if (['1', '2', '3'].includes(first)) return 'entrada';
  if (['5', '6', '7'].includes(first)) return 'saida';
  return null;
}

export function cfopOfRule(rule: Pick<OperationRule, 'cfopInternal' | 'cfopInterstate' | 'cfopExport'>, recipientUf: string, establishmentUf: string | null): string | null {
  if (recipientUf === 'EX') return rule.cfopExport;
  return recipientUf === establishmentUf ? rule.cfopInternal : rule.cfopInterstate;
}

/**
 * A regra vigente da finalidade (devolução ou complementar), de NF-e, no sentido pedido. Escolhida na tela → tem de estar
 * entre as possíveis; senão a ÚNICA possível; nenhuma → 422 com o que cadastrar; mais de uma → 422 com a lista.
 */
export function resolveFinalityRule(rules: readonly OperationRule[], input: {
  purpose: 'devolucao' | 'complementar'; direction: CfopDirection; recipientUf: string; establishmentUf: string | null; requestedId?: string | null;
}): OperationRule {
  const candidates = rules.filter((rule) => rule.purpose === input.purpose && rule.documentType === 'nfe'
    && directionOfCfop(cfopOfRule(rule, input.recipientUf, input.establishmentUf)) === input.direction);
  const label = input.purpose === 'devolucao' ? `Devolução (CFOP de ${input.direction})` : 'Complementar';
  if (input.requestedId) {
    const chosen = candidates.find((rule) => rule.id.toLowerCase() === input.requestedId!.toLowerCase());
    if (!chosen) {
      throw new FiscalReturnError('FISCAL_RETURN_OPERATION_RULE_MISSING', `A natureza de operação escolhida não serve para esta nota (${label}, NF-e). `
        + 'Escolha outra ou cadastre a regra em Configurações fiscais › Regras de operação.', { purpose: input.purpose, direction: input.direction });
    }
    return chosen;
  }
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length === 0) {
    throw new FiscalReturnError('FISCAL_RETURN_OPERATION_RULE_MISSING', `Não há regra de operação vigente de ${label} para NF-e. Cadastre em `
      + 'Configurações fiscais › Regras de operação (o contador valida o CFOP e o CST).', { purpose: input.purpose, direction: input.direction });
  }
  throw new FiscalReturnError('FISCAL_RETURN_OPERATION_RULE_AMBIGUOUS', undefined, {
    candidates: candidates.map((rule) => ({ id: rule.id, name: rule.name })),
  });
}
