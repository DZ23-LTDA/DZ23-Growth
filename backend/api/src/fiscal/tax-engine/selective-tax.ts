/**
 * F4-C4 (ADR-0004 §2.7 e §2.8; REQ-F4-027): Imposto Seletivo (IS) pela fonte oficial.
 *
 * - Incidência: bens do Anexo XVII da LC 214/2025 (art. 409), UMA vez, no fato gerador do art. 412 (primeiro
 *   fornecimento, arrematação, extração…); revenda não calcula IS (arts. 410 e 412). Quem monta o insumo diz se a operação
 *   é fato gerador (`selectiveTaxTrigger`, obrigatório: o motor não adivinha). Exportação: não incide (CF, art. 153,
 *   § 6º, I).
 * - Alíquota: só da regra `is` vigente na data do fato (`data/regras-fiscais/reforma.json`). O catálogo cobre TODO código
 *   do Anexo XVII: onde a alíquota depende da MP 1.399/2026 (TIPI × fator de conversão, provisória e não convertida) ou
 *   ainda não existe, a regra é `pendente_fonte` e o cálculo recusa; onde a MP fixa número (bens minerais reduzidos a
 *   zero, art. 6º, III, a, 3), a regra é oficial com a etiqueta `efeito:provisoria-mp` e a vigência da própria MP
 *   (efeitos de 02/02/2027, art. 19). Sem regra para o código (fora do Anexo XVII ou antes de o IS existir) = sem IS.
 * - Base (NT 2025.002, UB05-10/UB06-10): produto + frete + seguro + outras − desconto − ICMS, DIFAL, FCP, ISS, PIS e
 *   COFINS. O IS não integra a própria base (CF, art. 153, § 6º, III) e integra a do IBS/CBS (`ibs-cbs.ts`).
 *
 * Puro: sem banco e sem relógio.
 */

import { taxOf } from '../../../../shared/src/fiscal-math.js';
import {
  baseOf,
  cents,
  checkedRule,
  citation,
  failure,
  gapOf,
  itemLabel,
  ReformTaxError,
  ruleRef,
  rulesDateOf,
  sortedRefs,
} from './ibs-cbs.js';

import type { AmountTotals, BaseExcludedTaxKind, ReformContext, ReformFailure, ReformGap, ReformRuleResolve, ReformTaxLine } from './ibs-cbs.js';
import type { TaxRuleMatch, TaxRuleQuery } from '../tax-rules/tax-rule.types.js';

export type SelectiveTaxContext = Pick<ReformContext, 'documentType' | 'purpose' | 'factDate' | 'originalFactDate' | 'knownAt' | 'regime'
  | 'ufOrigin' | 'ufDestination' | 'operationId'>;

export interface SelectiveTaxItemInput {
  itemId: string;
  ncm: string | null;
  nbs: string | null;
  cfop?: string | null;
  /** A operação é fato gerador do IS para este item (LC 214/2025, art. 412)? Revenda: `false`. Obrigatório. */
  selectiveTaxTrigger: boolean;
  valueCents: number;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
  excludedTaxesCents: Partial<Record<BaseExcludedTaxKind, number>>;
}

export interface SelectiveTaxItemResult {
  itemId: string;
  /** Regra que decidiu (`null` = nenhuma regra do IS para o item na data). */
  ruleId: string | null;
  lines: ReformTaxLine[];
  notes: string[];
}

export interface SelectiveTaxResult {
  items: SelectiveTaxItemResult[];
  totals: { is: AmountTotals; provisional: boolean };
  rules: Array<{ id: string; version: number }>;
  rulesFactDate: string;
}

export type SelectiveTaxOutcome = { ok: true; result: SelectiveTaxResult } | ReformFailure;

const invalid = (detail: string) => new ReformTaxError('REFORM_INPUT_INVALID', detail);
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function assertItem(item: SelectiveTaxItemInput, seen: Set<string>): void {
  if (!item || typeof item !== 'object') throw invalid('Item ausente.');
  if (typeof item.itemId !== 'string' || !ITEM_ID.test(item.itemId)) throw invalid('itemId inválido.');
  if (seen.has(item.itemId)) throw invalid(`itemId repetido (${item.itemId}).`);
  seen.add(item.itemId);
  if (typeof item.selectiveTaxTrigger !== 'boolean') {
    throw invalid(`${itemLabel(item.itemId)}: diga se a operação é fato gerador do IS (selectiveTaxTrigger: primeiro fornecimento, extração…).`);
  }
  if (item.ncm !== null && (typeof item.ncm !== 'string' || !/^[0-9]{8}$/u.test(item.ncm))) throw invalid(`${itemLabel(item.itemId)}: NCM com 8 dígitos.`);
  if (item.nbs !== null && (typeof item.nbs !== 'string' || !/^[0-9]{9}$/u.test(item.nbs))) throw invalid(`${itemLabel(item.itemId)}: NBS com 9 dígitos.`);
}

/** A consulta do IS para um item (exportada para quem busca as regras antes, com resolvedor assíncrono). */
export function selectiveTaxRuleQuery(context: SelectiveTaxContext, item: Pick<SelectiveTaxItemInput, 'ncm' | 'nbs' | 'cfop'>, rulesDate: string): TaxRuleQuery {
  const match: TaxRuleMatch = { regime: context.regime, documentType: context.documentType, ufOrigin: context.ufOrigin, ufDestination: context.ufDestination };
  if (item.ncm) match.ncmPrefix = item.ncm;
  if (item.nbs) match.nbs = item.nbs;
  if (item.cfop) match.cfop = item.cfop;
  if (context.operationId) match.operationId = context.operationId;
  return { taxKind: 'is', factDate: rulesDate, knownAt: context.knownAt, match };
}

/**
 * IS dos itens. Devolve o resultado ou TODAS as lacunas. Lança `ReformTaxError` para insumo malformado ou regra com
 * efeito desconhecido.
 */
export function calculateSelectiveTax(context: SelectiveTaxContext, items: readonly SelectiveTaxItemInput[], resolve: ReformRuleResolve): SelectiveTaxOutcome {
  const date = rulesDateOf(context);
  if (!Array.isArray(items) || items.length === 0) throw invalid('Informe ao menos um item.');
  if (typeof resolve !== 'function') throw invalid('Resolvedor de regras ausente.');
  const seen = new Set<string>();
  for (const item of items) assertItem(item, seen);
  if (typeof date !== 'string') return date;

  const gaps: ReformGap[] = [];
  const used = new Map<string, { id: string; version: number }>();
  const results: SelectiveTaxItemResult[] = [];
  let base = 0n;
  let amount = 0n;
  let provisional = false;

  for (const item of items) {
    const label = itemLabel(item.itemId);
    const baseCents = baseOf(item, label);
    if (!item.selectiveTaxTrigger) {
      results.push({ itemId: item.itemId, ruleId: null, lines: [],
        notes: ['Sem IS: a operação não é fato gerador do Imposto Seletivo (incide uma única vez, LC 214, arts. 410 e 412).'] });
      continue;
    }
    if (context.ufDestination === 'EX') {
      results.push({ itemId: item.itemId, ruleId: null, lines: [], notes: ['Sem IS: o imposto não incide sobre exportações (CF, art. 153, § 6º, I).'] });
      continue;
    }
    const outcome = resolve(selectiveTaxRuleQuery(context, item, date));
    if (!outcome.ok) {
      if (outcome.code === 'TAX_RULE_NOT_FOUND') {
        results.push({ itemId: item.itemId, ruleId: null, lines: [],
          notes: ['Sem IS: nenhuma regra do Imposto Seletivo vale para o item na data (fora do Anexo XVII da LC 214 ou antes da cobrança).'] });
      } else {
        gaps.push(gapOf(outcome, item.itemId));
      }
      continue;
    }
    const checked = checkedRule(outcome.rule, item.itemId, gaps);
    if (!checked) continue;
    const { rule, effect } = checked;
    used.set(ruleRef(rule), { id: rule.id, version: rule.version });
    if (rule.ratePpm === null) {
      results.push({ itemId: item.itemId, ruleId: rule.id, lines: [], notes: [`Sem IS: não incide (${citation(rule)}).`] });
      continue;
    }
    const line: ReformTaxLine = {
      taxKind: 'is', cst: null, cclasstrib: null, baseCents, ratePpm: rule.ratePpm, nominalRatePpm: rule.ratePpm, rateReductionPpm: 0,
      amountCents: taxOf(baseCents, rule.ratePpm), ruleId: rule.id, ruleVersion: rule.version, informative: effect.informative, withheld: false,
      provisional: effect.provisional, source: { act: rule.source.act, article: rule.source.article },
    };
    const notes = effect.provisional ? [`IS por regra provisória (${citation(rule)}).`] : [];
    provisional ||= effect.provisional;
    base += BigInt(line.baseCents);
    amount += BigInt(line.amountCents);
    results.push({ itemId: item.itemId, ruleId: rule.id, lines: [line], notes });
  }

  if (gaps.length > 0) return failure(gaps);
  return {
    ok: true,
    result: {
      items: results,
      totals: { is: { baseCents: cents(Number(base), 'is.base'), amountCents: cents(Number(amount), 'is') }, provisional },
      rules: sortedRefs(used),
      rulesFactDate: date,
    },
  };
}
