/**
 * R27-B1 (R-27-15, R-DIN-04): a CBS e o IBS cobrados entram ou não na base do ICMS. Quem diz é o ESTADO, por ato com vigência:
 * a resposta é uma regra do catálogo (escopo `uf`). Onde o estado não publicou ato, vale a escolha da empresa para aquele estado, com
 * quem decidiu e o motivo. Este é o único lugar que lê essa resposta; trocar de opção é gravar outra versão da regra.
 *
 * - A regra é de `icms`, sem alíquota, com o critério reservado `operationId = 'base-do-icms:cbs-ibs'`. Uma consulta de alíquota
 *   leva o id da regra de operação (uuid), então nunca acha esta regra por engano.
 * - Etiqueta `efeito:cbs-ibs-na-base-do-icms`: base = valor da operação + CBS + IBS (orientação oficial da Receita do PR, Boletim 028/2026). Como a CBS e o IBS
 *   excluem o ICMS da base deles, a conta é circular: `calculate.ts` repete o cálculo até os dois lados baterem.
 * - Etiqueta `efeito:cbs-ibs-fora-da-base-do-icms`: a conta de sempre.
 * - Sem regra, com regra sem fonte ou com regra que não responde: lacuna. O motor não presume nenhum dos dois lados.
 */

import { ICMS_BASE_DECISION_CRITERION, ICMS_BASE_TAGS } from '../tax-rules/tax-rule.types.js';
import { itemLabel } from './rule-lookup.js';

import type { TaxKind } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, ItemTaxLine } from './calculation.types.js';
import type { CalculationLog } from './rule-lookup.js';

const ON_TOP_KINDS: ReadonlySet<TaxKind> = new Set(['cbs', 'ibs_uf', 'ibs_mun']);
/** Impostos calculados sobre a base do ICMS, e de qual estado é a regra de cada um. */
const ORIGIN_KINDS: ReadonlySet<TaxKind> = new Set(['icms', 'icms_st']);
const DESTINATION_KINDS: ReadonlySet<TaxKind> = new Set(['icms_difal']);

/** CBS e IBS cobrados nas linhas (o destaque informativo do ano-teste não soma). */
export function chargedOnTopCents(lines: readonly ItemTaxLine[]): number {
  return lines.reduce((sum, line) => (ON_TOP_KINDS.has(line.taxKind) && !line.informative ? sum + line.amountCents : sum), 0);
}

async function stateDecision(resolve: BoundTaxRuleResolve, uf: string, query: { itemId: string; factDate: string; knownAt: Date }, log: CalculationLog): Promise<boolean | null> {
  const outcome = await resolve({ taxKind: 'icms', factDate: query.factDate, knownAt: query.knownAt, match: { operationId: ICMS_BASE_DECISION_CRITERION, ufOrigin: uf }, jurisdiction: { uf } });
  const next = `Nada foi calculado. Em Configurações fiscais, na parte "CBS e IBS na base do ICMS", escolha a resposta para ${uf} e escreva o motivo. Confirme antes com o seu contador.`;
  const doubt = `${itemLabel(query.itemId)}: não há regra que diga se a CBS e o IBS entram na base do ICMS em ${uf}.`;
  if (!outcome.ok) return log.gap(outcome.code, query.itemId, 'icms', `${doubt} ${next}`, outcome.ruleIds);
  const { rule } = outcome;
  const refuse = (why: string) => log.gap('TAX_RULE_NOT_APPLICABLE', query.itemId, 'icms', `${doubt} A regra ${rule.id}@v${rule.version} ${why} ${next}`, [`${rule.id}@v${rule.version}`]);
  if (rule.scope.kind === 'empresa' || rule.scope.kind === 'estabelecimento') {
    if (rule.match.ufOrigin === undefined) return refuse('não diz de qual estado é.');
    if (!rule.source.validatedBy || !rule.notes) return refuse('não diz quem decidiu e por quê.');
  }
  const included = rule.scenarios.includes(ICMS_BASE_TAGS.included);
  if (rule.ratePpm !== null || included === rule.scenarios.includes(ICMS_BASE_TAGS.excluded)) {
    return refuse('vale para o item, mas não responde isso.');
  }
  log.use({ id: rule.id, version: rule.version });
  return included;
}

/**
 * Quanto da CBS e do IBS do item entra na base do ICMS: o valor cobrado, zero ou `null` com a lacuna registrada. Só pergunta
 * quando o item tem os dois lados: imposto sobre a base do ICMS cobrado e CBS ou IBS com valor.
 */
export async function onTopInIcmsBase(resolve: BoundTaxRuleResolve, query: { itemId: string; factDate: string; knownAt: Date; ufOrigin: string; ufDestination: string;
  lines: readonly ItemTaxLine[] }, log: CalculationLog): Promise<number | null> {
  const onTop = chargedOnTopCents(query.lines);
  const charged = (kinds: ReadonlySet<TaxKind>) => query.lines.some((line) => kinds.has(line.taxKind) && !line.informative && line.ratePpm > 0);
  const atOrigin = charged(ORIGIN_KINDS);
  const atDestination = charged(DESTINATION_KINDS);
  if (onTop === 0 || (!atOrigin && !atDestination)) return 0;

  const answers = new Map<string, boolean>();
  for (const uf of new Set([...(atOrigin ? [query.ufOrigin] : []), ...(atDestination ? [query.ufDestination] : [])])) {
    const answer = await stateDecision(resolve, uf, query, log);
    if (answer === null) return null;
    answers.set(uf, answer);
  }
  const included = new Set(answers.values());
  if (included.size > 1) {
    return log.gap('TAX_CALCULATION_UNSUPPORTED', query.itemId, 'icms_difal', `${itemLabel(query.itemId)}: ${query.ufOrigin} e ${query.ufDestination} têm regras diferentes sobre a CBS e o IBS na `
      + 'base do ICMS, e o DZ23 ainda não calcula o ICMS e o DIFAL com bases diferentes. Fale com o contador.');
  }
  if (!included.has(true)) return 0;
  if (charged(new Set<TaxKind>(['icms_st']))) {
    return log.gap('TAX_CALCULATION_UNSUPPORTED', query.itemId, 'icms_st', `${itemLabel(query.itemId)}: em ${query.ufOrigin} a CBS e o IBS entram na base do ICMS, e o DZ23 ainda não tem a regra dessa conta `
      + 'com substituição tributária. Fale com o contador.');
  }
  return onTop;
}

/**
 * NFCom, NFGas e CT-e: estes modelos ainda não fazem a conta com a CBS e o IBS dentro da base do ICMS. Pergunta a mesma regra e
 * recusa quando ela falta ou quando manda incluir; só segue quando a regra diz que fica fora.
 */
export async function refuseOnTopInIcmsBase(resolve: BoundTaxRuleResolve, query: Parameters<typeof onTopInIcmsBase>[1], log: CalculationLog): Promise<void> {
  if ((await onTopInIcmsBase(resolve, query, log) ?? 0) === 0) return;
  log.gap('TAX_CALCULATION_UNSUPPORTED', query.itemId, 'icms', `${itemLabel(query.itemId)}: em ${query.ufOrigin} a CBS e o IBS entram na base do ICMS, e o DZ23 ainda não faz essa conta neste tipo de nota. Fale com o contador.`);
}
