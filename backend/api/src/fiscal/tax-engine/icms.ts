/**
 * F4-C3: ICMS próprio — base, redução, alíquota (interna × interestadual) e CST/CSOSN suportados. Exposto para reúso
 * pelo CT-e (M2), NFCom (M5) e NFGas (M6) sem duplicar regra (adendo DEC-69).
 *
 * Fontes (arquivos oficiais em `referencia/tabelas-fiscais/originais/regras-fiscais/`):
 * - LC 87/1996 (redação vigente, `planalto-lc-87-1996/lcp87.htm`, SHA-256 c49877ca…1df27): art. 13, I (base = valor da
 *   operação); § 1º, II (seguros, demais importâncias e frete cobrado integram a base; o desconto incondicional não);
 *   § 2º (o IPI NÃO integra a base quando a operação é entre contribuintes, com produto para industrialização ou
 *   comercialização — destinatário contribuinte que não é consumidor final; nos demais casos integra).
 * - Resolução do Senado 22/1989 (`senado-rsf-22-1989/…15646891.html`, SHA-256 322896e7…a6dd6): alíquota interestadual
 *   12% (art. 1º) e 7% do Sul/Sudeste para N/NE/CO e ES (parágrafo único, II) — regras `nacional.icms.interestadual.*`
 *   do `nacionais.json`, nunca número no código.
 * - Resolução do Senado 13/2012 (`senado-rsf-13-2012/…15839317.html`, SHA-256 356647a8…72d06): 4% só para importados
 *   (origem 1, 2, 3 e 8 da tabela de origem do MOC 7.0). As regras ainda não têm o critério "origem da mercadoria": a
 *   operação interestadual com item dessas origens é RECUSADA com a explicação (nunca 12% calado).
 * - Alíquota interna da UF: configuração da empresa (regra `configurada_empresa` com UF de origem = destino, ou a
 *   alíquota da regra de operação da C2), validada pelo contador. Regra NACIONAL nunca vale para operação interna.
 * - CST do ICMS (MOC 7.0 Anexo I, N12) e CSOSN (N12a). CST de ICMS monofásico de combustível (02, 15, 53, 61) não está
 *   nas fontes da K1 (PEND-48): combustível fica fora do escopo e o cálculo recusa.
 */

import { reduceBase, taxOf } from '../../../../shared/src/fiscal-math.js';
import { itemLabel, lookupRule, rateOf, refOf } from './rule-lookup.js';

import type { TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve } from './calculation.types.js';
import type { CalculationLog, RuleRef } from './rule-lookup.js';

/** CST do regime normal que o motor calcula, e o que cada um faz. */
export const ICMS_CST_BEHAVIOR: Readonly<Record<string, 'tributada' | 'tributada_st' | 'reduzida' | 'reduzida_st' | 'sem_icms' | 'st_anterior'>> = {
  '00': 'tributada',
  '10': 'tributada_st',
  '20': 'reduzida',
  '70': 'reduzida_st',
  '40': 'sem_icms',
  '41': 'sem_icms',
  '50': 'sem_icms',
  '60': 'st_anterior',
};

/** CSOSN que o motor calcula (Simples, CRT 1 e 4). */
export const CSOSN_BEHAVIOR: Readonly<Record<string, 'credito' | 'sem_credito' | 'credito_st' | 'sem_credito_st' | 'sem_icms' | 'st_anterior'>> = {
  '101': 'credito',
  '102': 'sem_credito',
  '103': 'sem_icms',
  '201': 'credito_st',
  '202': 'sem_credito_st',
  '300': 'sem_icms',
  '400': 'sem_icms',
  '500': 'st_anterior',
};

/**
 * R27-JAN: CSOSN 900 só na devolução do MEI (CRT 4), sem ICMS. NT 2024.001 v1.20: o CSOSN 102 não serve à devolução (N12a-90, rejeição
 * 337) e o CFOP de finNFe 4 do MEI é um destes (I08-140, obs. 2, rejeição 327). Fora disso o DZ23 não calcula o 900.
 */
export const MEI_RETURN_CFOPS: readonly string[] = ['1202', '1553', '2202', '2553', '5202', '6202'];

/** CST de ICMS monofásico de combustível (criados por NT depois do MOC 7.0; fora das fontes, PEND-48). */
export const ICMS_MONOPHASE_CSTS: readonly string[] = ['02', '15', '53', '61'];

/** Origens da mercadoria que caem na Resolução do Senado 13/2012 (importado ou conteúdo de importação acima de 40%). */
export const IMPORTED_ORIGINS: readonly number[] = [1, 2, 3, 8];

/** IPI entra na base do ICMS? Só não entra entre contribuintes com produto para revenda/industrialização (art. 13, § 2º). */
export function ipiIntegratesIcmsBase(recipient: { icmsTaxpayer: '1' | '2' | '9'; finalConsumer: boolean }): boolean {
  return !(recipient.icmsTaxpayer === '1' && !recipient.finalConsumer);
}

/** Base do ICMS antes da redução: valor líquido + frete + seguro + outras despesas (+ IPI quando integra). */
export function icmsBaseCents(parts: { netCents: number; freightCents: number; insuranceCents: number; otherCents: number; ipiCents: number;
  includeIpi: boolean }): number {
  return parts.netCents + parts.freightCents + parts.insuranceCents + parts.otherCents + (parts.includeIpi ? parts.ipiCents : 0);
}

/** ICMS próprio: base reduzida (`reduceBase`) e imposto (`taxOf`), NBR 5891. */
export function icmsOwn(baseCents: number, ratePpm: number, reductionPpm: number): { baseCents: number; amountCents: number } {
  const base = reductionPpm > 0 ? reduceBase(baseCents, reductionPpm) : baseCents;
  return { baseCents: base, amountCents: taxOf(base, ratePpm) };
}

export interface IcmsRateQuery {
  itemId: string;
  factDate: string;
  knownAt: Date;
  ufOrigin: string;
  ufDestination: string;
  /** Critérios do item (a consulta força `ufOrigin`/`ufDestination` desta operação). */
  match: TaxRuleMatch;
  /**
   * Origem da mercadoria (para a recusa da RSF 13/2012 na interestadual). `null` = produto sem origem cadastrada (a
   * interestadual vira lacuna: sem a origem não dá para saber se é 4% ou 12%/7%); `'servico'` = prestação sem mercadoria
   * (CT-e), onde a origem não se aplica.
   */
  goodsOrigin: number | null | 'servico';
  /** Alíquota interna da regra de operação (C2), só para o regime normal; `null` = buscar a regra. */
  operationRate: { ratePpm: number | null; baseReductionPpm: number; ref: RuleRef } | null;
}

export interface IcmsRate {
  ratePpm: number;
  baseReductionPpm: number;
  ref: RuleRef;
  interstate: boolean;
}

/**
 * Alíquota do ICMS próprio da operação.
 * - Interna (origem = destino): a da regra de operação, se houver; senão a regra da empresa/estabelecimento. Regra
 *   nacional em operação interna → lacuna (a alíquota interna é configuração da empresa, nunca lei embarcada).
 * - Interestadual: a regra nacional da Resolução do Senado 22/1989 ou uma regra da empresa que diga explicitamente a
 *   UF de destino. Regra da empresa sem UF de destino (a interna) não vale para fora do estado → lacuna.
 */
export async function resolveIcmsRate(resolve: BoundTaxRuleResolve, query: IcmsRateQuery, log: CalculationLog): Promise<IcmsRate | null> {
  const interstate = query.ufOrigin !== query.ufDestination;
  const where = itemLabel(query.itemId);
  if (!interstate && query.operationRate && query.operationRate.ratePpm !== null) {
    return { ratePpm: query.operationRate.ratePpm, baseReductionPpm: query.operationRate.baseReductionPpm, ref: query.operationRate.ref, interstate };
  }
  if (interstate && query.goodsOrigin === null) {
    return log.gap('TAX_SETUP_MISSING', query.itemId, 'icms',
      `${where}: produto sem origem da mercadoria (0 a 8, tabela de origem do MOC 7.0) em operação interestadual. A origem decide entre `
      + 'a alíquota de 4% dos importados (Resolução do Senado 13/2012) e a de 12%/7% (Resolução do Senado 22/1989). Complete o cadastro do produto.');
  }
  if (interstate && typeof query.goodsOrigin === 'number' && IMPORTED_ORIGINS.includes(query.goodsOrigin)) {
    return log.gap('TAX_CALCULATION_UNSUPPORTED', query.itemId, 'icms',
      `${where}: mercadoria de origem ${query.goodsOrigin} (importada ou com conteúdo de importação) em operação interestadual cai na `
      + 'Resolução do Senado 13/2012 (4%), que depende do Conteúdo de Importação; o DZ23 ainda não calcula esse caso. Fale com o contador.');
  }
  const internalHint = `Cadastre a alíquota interna de ICMS de ${query.ufOrigin} em Configurações fiscais (regra da empresa com UF de origem e destino ${query.ufOrigin}; o contador valida).`;
  const rule = await lookupRule(resolve, {
    taxKind: 'icms', factDate: query.factDate, knownAt: query.knownAt,
    match: { ...query.match, ufOrigin: query.ufOrigin, ufDestination: query.ufDestination },
    jurisdiction: { uf: query.ufOrigin },
  }, log, { itemId: query.itemId, notFound: interstate
    ? `nenhuma regra de alíquota interestadual de ICMS de ${query.ufOrigin} para ${query.ufDestination}. Confira o catálogo nacional (Resolução do Senado 22/1989).`
    : internalHint });
  if (!rule) return null;
  const ruleId = `${rule.id}@v${rule.version}`;
  if (!interstate && rule.scope.kind === 'nacional') {
    return log.gap('TAX_RULE_NOT_APPLICABLE', query.itemId, 'icms', `${where}: a regra nacional ${ruleId} é interestadual e não vale para operação interna. ${internalHint}`, [ruleId]);
  }
  if (interstate && rule.scope.kind !== 'nacional' && rule.match.ufDestination === undefined) {
    return log.gap('TAX_RULE_NOT_APPLICABLE', query.itemId, 'icms',
      `${where}: a regra ${ruleId} da empresa não diz a UF de destino e não vale para operação interestadual (${query.ufOrigin} → ${query.ufDestination}). `
      + 'Inclua a UF de destino na regra interna (origem e destino iguais) para que a alíquota interestadual oficial seja usada.', [ruleId]);
  }
  const ratePpm = rateOf(rule, log, query.itemId);
  if (ratePpm === null) return null;
  return { ratePpm, baseReductionPpm: rule.baseReductionPpm, ref: refOf(rule), interstate };
}
