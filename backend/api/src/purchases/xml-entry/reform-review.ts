import { REFORM_UNCERTAIN_REASONS, outsideTaxesCents } from '../../../../shared/src/acquisition-reform.js';
import { composedNoteTotalCents, sumReformTaxes } from '../../fiscal/received/reform-xml.js';

import type { ReformCostRules } from '../../../../shared/src/acquisition-reform.js';
import type { NfeReformFacts } from '../../fiscal/received/reform-xml.js';
import type { XmlItem } from './xml-items.js';

/**
 * FIX-CUSTO-2027 (R-F6-35): o que a pessoa precisa ver na entrada da nota de 2027 em diante. Nada aqui muda valor: o custo e o valor
 * devido saem da nota, e a diferença ou a dúvida é mostrada.
 *
 * - `blocking: true` = conferência: a confirmação só passa com o aceite explícito (`acceptedReviewIds`), que fica na trilha.
 * - `blocking: false` = aviso: a entrada segue.
 * O id é estável (`CÓDIGO` ou `CÓDIGO:nItem`) e os valores entram no `previewHash`.
 */
export type ReformReviewCode =
  | 'TRANSICAO_ART_408' | 'PIS_COFINS_EM_2027' | 'CREDITO_SIMPLES_SEM_VALOR' | 'COMBUSTIVEL_MONOFASICO'
  | 'SOMA_CBS_DIFERENTE' | 'SOMA_IBS_DIFERENTE' | 'SOMA_MONOFASICO_DIFERENTE' | 'SOMA_IMPOSTO_SELETIVO_DIFERENTE'
  | 'TOTAL_DA_NOTA_DIFERENTE' | 'SOMA_VITEM_DIFERENTE' | 'SOMA_ITENS_DIFERENTE'
  | 'TOTAL_CALCULADO' | 'IMPOSTO_SELETIVO_NO_CUSTO' | 'REGIME_SEM_CREDITO_PRESUMIDO' | 'CREDITO_SIMPLES_NO_PRECO' | 'SEM_CBS_IBS';

export interface ReformReview {
  id: string;
  code: ReformReviewCode;
  blocking: boolean;
  xmlItem: number | null;
  message: string;
  /** Os dois lados da diferença (centavos), só para quem vê custo. */
  expectedCents?: number;
  foundCents?: number;
}

const MESSAGES: Readonly<Record<ReformReviewCode, string>> = {
  TRANSICAO_ART_408: 'O fornecedor marcou este item como ainda tributado por PIS e COFINS (transição do art. 408 da LC 214). A lei não diz se há crédito: nada foi abatido. Confirme com o contador.',
  PIS_COFINS_EM_2027: 'O item traz PIS ou COFINS numa nota de quando os dois já tinham acabado. Nada foi abatido do custo. Confirme com o fornecedor ou o contador.',
  CREDITO_SIMPLES_SEM_VALOR: 'O fornecedor é do Simples e a nota não informa o valor do crédito de CBS e IBS. Nenhum crédito foi estimado. Confirme com o contador.',
  COMBUSTIVEL_MONOFASICO: 'Combustível com CBS e IBS monofásicos: na compra para revenda a lei veda o crédito, então o imposto entrou no custo. Se a compra é para uso próprio, confirme com o contador.',
  SOMA_CBS_DIFERENTE: 'A soma da CBS dos itens é diferente do total de CBS da nota. Confira com o fornecedor.',
  SOMA_IBS_DIFERENTE: 'A soma do IBS dos itens é diferente do total de IBS da nota. Confira com o fornecedor.',
  SOMA_MONOFASICO_DIFERENTE: 'A soma do imposto monofásico dos itens é diferente do total da nota. Confira com o fornecedor.',
  SOMA_IMPOSTO_SELETIVO_DIFERENTE: 'A soma do Imposto Seletivo dos itens é diferente do total da nota. Confira com o fornecedor.',
  TOTAL_DA_NOTA_DIFERENTE: 'O total com impostos informado na nota é diferente do valor da nota mais CBS, IBS e Imposto Seletivo. A conta a pagar usa o total informado. Confira com o fornecedor.',
  SOMA_VITEM_DIFERENTE: 'A soma do valor total dos itens é diferente do total com impostos da nota. A conta a pagar usa o total da nota. Confira com o fornecedor.',
  SOMA_ITENS_DIFERENTE: 'Os itens somados com os impostos não fecham com o valor cobrado. A conta a pagar usa o valor cobrado e o custo usa os itens. Confira antes de confirmar.',
  TOTAL_CALCULADO: 'A nota não traz o total com impostos. O valor a pagar foi calculado: valor da nota mais CBS, IBS e Imposto Seletivo. Confira com o boleto ou a fatura.',
  IMPOSTO_SELETIVO_NO_CUSTO: 'O item tem Imposto Seletivo: o valor entrou no custo.',
  REGIME_SEM_CREDITO_PRESUMIDO: '',
  CREDITO_SIMPLES_NO_PRECO: 'O fornecedor é do Simples: o crédito de CBS e IBS informado já está dentro do preço. Ele ficou guardado como "a confirmar" e não foi tirado do custo.',
  SEM_CBS_IBS: 'A nota é de quando a CBS e o IBS já são cobrados e não destaca CBS nem IBS. Confira com o fornecedor se está certo.',
};

/** Emitente do Simples (CRT 1 ou 2) ou MEI (CRT 4). */
const SIMPLES_CRT: ReadonlySet<string> = new Set(['1', '2', '4']);

export function buildReformReviews(input: { facts: NfeReformFacts; items: readonly XmlItem[]; rules: ReformCostRules; amountDueCents: number; amountDueSource: 'vnftot' | 'calculado'; grossCents: number }): ReformReview[] {
  const { facts, rules } = input;
  const reviews: ReformReview[] = [];
  const add = (code: ReformReviewCode, blocking: boolean, xmlItem: number | null = null, values?: { expectedCents: number; foundCents: number }, message = MESSAGES[code]) =>
    reviews.push({ id: xmlItem === null ? code : `${code}:${xmlItem}`, code, blocking, xmlItem, message, ...(values ?? {}) });
  const credits = rules.treatment === 'credito_a_confirmar';
  const sum = sumReformTaxes(facts.items);
  const pisCofins = new Map(input.items.map((item) => [item.itemNumber, item.pisCents + item.cofinsCents]));

  for (const { itemNumber, taxes } of [...facts.items].sort((left, right) => left.itemNumber - right.itemNumber)) {
    if (taxes.transition408) add('TRANSICAO_ART_408', true, itemNumber);
    else if ((pisCofins.get(itemNumber) ?? 0) > 0) add('PIS_COFINS_EM_2027', credits, itemNumber);
    if (credits && taxes.monoCbsCents + taxes.monoIbsCents > 0) add('COMBUSTIVEL_MONOFASICO', true, itemNumber);
    if (taxes.selectiveCents > 0) add('IMPOSTO_SELETIVO_NO_CUSTO', false, itemNumber);
  }

  // Fornecedor do Simples: o comprador só credita o valor que a nota informa (LC 214, art. 47, § 9º, II); sem valor, não se estima.
  // Acima do sublimite (CRT 2) a nota traz o IBS e zera a CBS (NT 2026.005): é a CBS que diz se falta o valor.
  if (facts.emitterCrt !== null && SIMPLES_CRT.has(facts.emitterCrt)) {
    if (credits && sum.simplesCbsCents + sum.simplesIbsCents > 0) add('CREDITO_SIMPLES_NO_PRECO', false);
    else if (credits && sum.cbsCents + sum.monoCbsCents === 0) add('CREDITO_SIMPLES_SEM_VALOR', true);
  } else if (outsideTaxesCents(sum) === 0 && !sum.transition408) {
    add('SEM_CBS_IBS', false);
  }
  if (REFORM_UNCERTAIN_REASONS.has(rules.reason)) add('REGIME_SEM_CREDITO_PRESUMIDO', false, null, undefined, rules.message);

  const compare = (code: ReformReviewCode, total: number | null, items: number) => { if (total !== null && total !== items) add(code, true, null, { expectedCents: total, foundCents: items }); };
  compare('SOMA_CBS_DIFERENTE', facts.totals.cbsCents, sum.cbsCents);
  compare('SOMA_IBS_DIFERENTE', facts.totals.ibsCents, sum.ibsCents);
  const mono = facts.totals.monoCbsCents === null || facts.totals.monoIbsCents === null ? null : facts.totals.monoCbsCents + facts.totals.monoIbsCents;
  compare('SOMA_MONOFASICO_DIFERENTE', mono, sum.monoCbsCents + sum.monoIbsCents);
  compare('SOMA_IMPOSTO_SELETIVO_DIFERENTE', facts.totals.selectiveCents, sum.selectiveCents);
  if (input.amountDueSource === 'calculado') add('TOTAL_CALCULADO', false);
  else compare('TOTAL_DA_NOTA_DIFERENTE', composedNoteTotalCents(facts), input.amountDueCents);
  if (facts.items.every((item) => item.itemTotalCents !== null)) {
    compare('SOMA_VITEM_DIFERENTE', input.amountDueCents, facts.items.reduce((total, item) => total + item.itemTotalCents!, 0));
  }
  compare('SOMA_ITENS_DIFERENTE', input.amountDueCents, input.grossCents);
  return reviews;
}
