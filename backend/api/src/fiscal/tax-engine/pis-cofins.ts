/**
 * F4-C3: PIS e COFINS pelo regime do perfil fiscal (C2). Exposto para reúso pelo CT-e, NFCom e NFGas (adendo DEC-69).
 *
 * - Simples (perfil `pisCofinsRegime = 'simples'` ou CRT 1/4): recolhidos no DAS, sem destaque na nota.
 * - Cumulativo e não cumulativo: alíquota da regra (catálogo nacional com fonte, `nacionais.json`):
 *   PIS cumulativo — Lei 9.715/1998, art. 8º, I (`planalto-lei-9715-1998/l9715.htm`); COFINS cumulativa — Lei 9.718/1998,
 *   art. 8º; PIS não cumulativo — Lei 10.637/2002, art. 2º; COFINS não cumulativa — Lei 10.833/2003, art. 2º. As regras
 *   nacionais são por REGIME TRIBUTÁRIO (lucro presumido → cumulativo; lucro real → não cumulativo); empresa com outra
 *   combinação (ex.: lucro real com receita no cumulativo) precisa da regra própria (a nacional é recusada).
 * - CST (MOC 7.0 Anexo I, Q06/S06) da regra de operação: 01 e 02 calculam; 04 a 09 sem contribuição; o resto (03 por
 *   unidade, 49/99 outras) fica de fora e recusa.
 * - Base: valor do item − desconto + frete + seguro + outras despesas − o ICMS DESTACADO na própria operação (`pisCofinsBaseCents`).
 *   Lei 10.637/2002, art. 1º, § 3º, XIV, e Lei 10.833/2003, art. 1º, § 3º, XIII (Lei 14.592/2023); nos dois regimes, IN RFB 2.121/2022,
 *   art. 26, XII e parágrafo único, e STF, RE 574.706 (Tema 69). O leiaute da NF-e (MOC 7.0, Anexo I, Q07/S07) não tem campo para a
 *   exclusão: o `vBC` já sai sem o ICMS.
 */

import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { RULE_EFFECT_TAGS } from './ibs-cbs.js';
import { itemLabel, lookupRule, rateOf, refOf } from './rule-lookup.js';

import type { FiscalProfileVersion } from '../profile/fiscal-profile.types.js';
import type { TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, ItemTaxLine } from './calculation.types.js';
import type { CalculationLog, RuleRef } from './rule-lookup.js';

export const PIS_COFINS_TAXED_CSTS: readonly string[] = ['01', '02'];
export const PIS_COFINS_UNTAXED_CSTS: readonly string[] = ['04', '05', '06', '07', '08', '09'];
/** R27-JAN: outras operações (49 saída, 98 entrada). Só na devolução e na complementar de depois da extinção, sempre sem valor. */
export const PIS_COFINS_OTHER_CSTS: readonly string[] = ['49', '98'];
/** LC 214, art. 542: o PIS e a COFINS são extintos. CST com valor não tem mais alíquota. */
export const PIS_COFINS_ENDED = 'o PIS e a COFINS acabaram e não têm mais alíquota nesta data (LC 214, art. 542). O contador troca, na regra de operação, o CST do PIS/COFINS '
  + 'por um sem valor: 08, 49 ou 98.';

/**
 * R27 (LC 214, art. 542): o PIS e a COFINS acabaram na data do fato? Quem diz é a regra vigente, com a etiqueta `efeito:tributo-extinto`.
 * É perguntado ANTES de exigir CST. Uma consulta por imposto, sem os dados do item. Devolve as regras usadas ou `null` (o imposto
 * existe: segue como sempre). Os dois acabam juntos; um só extinto não vale como extinção. Regra da empresa que ainda cobra o tributo
 * extinto vira recusa em `log` (`null` na devolução e na complementar, que copiam a nota original).
 */
export async function endedPisCofins(resolve: BoundTaxRuleResolve, query: { factDate: string; knownAt: Date; ufOrigin: string; regime: FiscalProfileVersion['regime'] },
  log: CalculationLog | null): Promise<RuleRef[] | null> {
  const refs: RuleRef[] = [];
  for (const taxKind of ['pis', 'cofins'] as const) {
    const outcome = await resolve({ taxKind, factDate: query.factDate, knownAt: query.knownAt, match: { regime: query.regime }, jurisdiction: { uf: query.ufOrigin } });
    if (!outcome.ok && outcome.code === 'TAX_RULE_NOT_APPLICABLE') {
      log?.gap(outcome.code, null, taxKind, `Nota: ${outcome.missing}`, outcome.ruleIds);
      continue;
    }
    if (!outcome.ok || outcome.rule.ratePpm !== null || !outcome.rule.scenarios.includes(RULE_EFFECT_TAGS.ended)) return null;
    refs.push(refOf(outcome.rule));
  }
  return refs;
}

/** O perfil destaca PIS/COFINS na nota? (Simples recolhe no DAS.) */
export function pisCofinsHighlighted(profile: Pick<FiscalProfileVersion, 'pisCofinsRegime' | 'crt'>): boolean {
  return profile.pisCofinsRegime !== 'simples' && profile.crt !== '1' && profile.crt !== '4';
}

/** Combinação regime × apuração que as regras NACIONAIS cobrem. */
const NATIONAL_PAIRING: Readonly<Record<string, string>> = { lucro_real: 'nao_cumulativo', lucro_presumido: 'cumulativo' };

/**
 * Base do PIS e da COFINS de um item: a receita sem o ICMS próprio destacado nele (o destacado, não o recolhido). Linha só informativa (crédito
 * do Simples) e ICMS-ST não entram na conta: o ST do substituto já não faz parte da receita. DIFAL, FCP e o ICMS-ST pago antes, na compra,
 * não têm regra escrita pela Receita: ficam na base, e a nota leva `PIS_COFINS_BASE_REVIEW`.
 */
export function pisCofinsBaseCents(revenueCents: number, lines: readonly Pick<ItemTaxLine, 'taxKind' | 'informative' | 'amountCents'>[]): number {
  return lines.reduce((base, entry) => (entry.taxKind === 'icms' && !entry.informative ? base - entry.amountCents : base), revenueCents);
}

export const PIS_COFINS_BASE_REVIEW = 'PIS e COFINS: o ICMS destacado saiu da base. O DIFAL, o FCP e o ICMS-ST pago antes, na compra, continuam nela, porque a Receita '
  + 'não tem regra escrita para eles. Confira com o contador.';

export function pisCofinsAmount(baseCents: number, ratePpm: number): number {
  return taxOf(baseCents, ratePpm);
}

/** Alíquota de PIS ou COFINS do item pela regra vigente na data do fato. */
export async function resolvePisCofinsRate(resolve: BoundTaxRuleResolve, query: { itemId: string; taxKind: 'pis' | 'cofins'; factDate: string;
  knownAt: Date; ufOrigin: string; match: TaxRuleMatch; profile: Pick<FiscalProfileVersion, 'regime' | 'pisCofinsRegime'> }, log: CalculationLog,
  options: { notFound?: string } = {}):
  Promise<{ ratePpm: number; ref: RuleRef } | null> {
  const label = query.taxKind === 'pis' ? 'PIS' : 'COFINS';
  const rule = await lookupRule(resolve, {
    taxKind: query.taxKind, factDate: query.factDate, knownAt: query.knownAt, match: { ...query.match, regime: query.profile.regime },
    jurisdiction: { uf: query.ufOrigin },
  }, log, { itemId: query.itemId, ...options });
  if (!rule) return null;
  if (rule.scope.kind === 'nacional' && NATIONAL_PAIRING[query.profile.regime] !== query.profile.pisCofinsRegime) {
    return log.gap('TAX_RULE_NOT_APPLICABLE', query.itemId, query.taxKind,
      `${itemLabel(query.itemId)}: a regra nacional de ${label} (${rule.id}) vale para o regime ${query.profile.regime} na apuração `
      + `${NATIONAL_PAIRING[query.profile.regime] ?? 'padrão'}, mas o perfil diz ${query.profile.pisCofinsRegime}. Cadastre a regra de ${label} da empresa (o contador valida).`,
      [`${rule.id}@v${rule.version}`]);
  }
  const ratePpm = rateOf(rule, log, query.itemId);
  return ratePpm === null ? null : { ratePpm, ref: refOf(rule) };
}
