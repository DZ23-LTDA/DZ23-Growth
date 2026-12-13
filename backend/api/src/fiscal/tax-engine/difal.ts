/**
 * F4-C3: DIFAL (diferencial de alíquotas) na venda interestadual a consumidor final NÃO contribuinte, e FCP.
 *
 * Fonte: LC 87/1996 com a redação da LC 190/2022 (`planalto-lc-87-1996/lcp87.htm`): art. 4º, § 2º, II (o remetente
 * recolhe quando o destinatário não é contribuinte); art. 11, V, b; art. 12, XVI; art. 13, X (base = valor da operação
 * para o imposto da origem e do destino) e § 3º (imposto do destino = diferença entre a alíquota interna do destino e a
 * interestadual). O grupo da DIFAL no leiaute só existe para `indIEDest = 9` com consumidor final (MOC 7.0): contribuinte
 * (1) recolhe ele mesmo; isento de inscrição (2) fica fora.
 *
 * O que NÃO está nas fontes da K1 e por isso é configuração validada pelo contador: a alíquota interna da UF de destino
 * (lei de cada UF) e a forma da base (Convênio ICMS 236/2021: base única ou dupla). O catálogo nacional traz a regra
 * `nacional.icms-difal.nao-contribuinte` como `pendente_fonte`: sem a regra da empresa para a UF de destino, a DIFAL
 * recusa. O DZ23 calcula a BASE ÚNICA (art. 13, X e § 3º: base = valor da operação; DIFAL = base × (interna − interestadual),
 * NBR 5891); redução de base com DIFAL fica de fora (recusa).
 *
 * FCP (Fundo de Combate à Pobreza, lei de cada UF): só quando houver regra `fcp` da UF (configuração da empresa); sem regra
 * não há FCP. Base = a do ICMS da UF a que o fundo pertence.
 */

import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { itemLabel, lookupRule, rateOf, refOf } from './rule-lookup.js';

import type { TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve } from './calculation.types.js';
import type { CalculationLog, RuleRef } from './rule-lookup.js';

/** A operação tem DIFAL recolhida pelo remetente? (interestadual, consumidor final não contribuinte) */
export function difalApplies(parts: { ufOrigin: string; ufDestination: string | 'EX'; icmsTaxpayer: '1' | '2' | '9'; finalConsumer: boolean }): boolean {
  return parts.ufDestination !== 'EX' && parts.ufOrigin !== parts.ufDestination && parts.icmsTaxpayer === '9' && parts.finalConsumer;
}

/** DIFAL de base única: base × (interna do destino − interestadual), NBR 5891; interna menor ou igual → 0. */
export function difalAmount(baseCents: number, internalDestinationPpm: number, interstatePpm: number): { ratePpm: number; amountCents: number } {
  const ratePpm = Math.max(0, internalDestinationPpm - interstatePpm);
  return { ratePpm, amountCents: taxOf(baseCents, ratePpm) };
}

/** Alíquota interna do destino para a DIFAL (regra `icms_difal`, jurisdição = UF de destino). */
export async function resolveDifalRule(resolve: BoundTaxRuleResolve, query: { itemId: string; factDate: string; knownAt: Date; ufDestination: string;
  match: TaxRuleMatch }, log: CalculationLog): Promise<{ ratePpm: number; ref: RuleRef } | null> {
  const rule = await lookupRule(resolve, {
    taxKind: 'icms_difal', factDate: query.factDate, knownAt: query.knownAt, match: query.match, jurisdiction: { uf: query.ufDestination },
  }, log, { itemId: query.itemId, notFound: `venda a consumidor final não contribuinte em ${query.ufDestination} pede a DIFAL. `
    + `Cadastre a alíquota interna de ${query.ufDestination} para a DIFAL em Configurações fiscais (o contador valida).` });
  if (!rule) return null;
  const ratePpm = rateOf(rule, log, query.itemId);
  return ratePpm === null ? null : { ratePpm, ref: refOf(rule) };
}

/** FCP da UF `uf` (opcional: sem regra, sem FCP). */
export async function resolveFcpRule(resolve: BoundTaxRuleResolve, query: { itemId: string; factDate: string; knownAt: Date; uf: string;
  match: TaxRuleMatch }, log: CalculationLog): Promise<{ ratePpm: number; ref: RuleRef } | null> {
  const rule = await lookupRule(resolve, {
    taxKind: 'fcp', factDate: query.factDate, knownAt: query.knownAt, match: query.match, jurisdiction: { uf: query.uf },
  }, log, { itemId: query.itemId, optional: true });
  if (!rule) return null;
  const ratePpm = rateOf(rule, log, query.itemId);
  return ratePpm === null ? null : { ratePpm, ref: refOf(rule) };
}

export const difalReductionUnsupported = (itemId: string) =>
  `${itemLabel(itemId)}: redução de base com DIFAL ainda não é calculada pelo DZ23 (a forma depende da lei da UF de destino). Fale com o contador.`;
