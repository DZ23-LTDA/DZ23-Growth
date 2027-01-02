/**
 * F4-M2 (REQ-F4-108; adendo DEC-69, Parte M): ICMS da prestação de transporte e IBS/CBS do CT-e, do CT-e OS e do CT-e
 * Simplificado — só com fonte. Puro: sem banco, sem relógio, sem ano no código; `factDate` e `knownAt` vêm do insumo, o
 * resolvedor da C1 (bi-temporal) e a consulta das tabelas oficiais entram por parâmetro.
 *
 * ICMS (reúso das funções da C3 — `resolveIcmsRate`, `lookupRule`, `rateOf`, `CalculationLog` —, sem duplicar regra):
 * - local e alcance pela LC 87/1996 (`transport-place.ts`): UF de início (art. 11, II, "a"); interna × interestadual pela
 *   UF de início × UF de fim; mesmo município não é fato gerador (art. 12, V); base = preço do serviço (art. 13, III);
 * - alíquota interna = configuração da empresa validada pelo contador (regra de operação ou regra da empresa com UF de
 *   origem e destino iguais); interestadual = regra nacional da Resolução do Senado 22/1989 (`nacional.icms.interestadual.*`
 *   do `nacionais.json`); regra nacional nunca vale para prestação interna (a C3 recusa);
 * - grupo do leiaute pelo CST da regra de operação (`transport-cst.ts`); Simples (CRT 1 e 4) → ICMSSN sem destaque;
 *   início fora da UF do emitente → ICMSOutraUF, só com regra da EMPRESA para a UF de início (RICMS/convênio informado
 *   pelo contador); ICMS-ST do transporte (CST 60) só com regra da EMPRESA `icms_st` (idem). Crédito presumido (vCred),
 *   partilha ICMSUFFim (tomador não contribuinte em outra UF) e fim no exterior: recusa com o motivo.
 * - PIS/COFINS da prestação (C3, `resolvePisCofinsRate`), sobre o preço sem o ICMS destacado: o CT-e não tem grupo de PIS/COFINS, mas o montante sai da base do
 *   IBS/CBS (LC 214/2025, art. 12, § 2º, V); vai só para o snapshot.
 *
 * IBS/CBS (reúso da C4 — `classifyIbsCbsItem`, `checkedRule`, `effectiveRatePpm`, `baseOf`, `gapOf` — e das regras do
 * `reforma.json`): alíquota sempre da regra vigente na data do fato (vigência decide o período: ano-teste, transição, ou
 * `pendente_fonte` → recusa); cClassTrib da regra de operação conferida pelo indicador `ind_cte`/`ind_cte_os` da tabela
 * oficial (NT CT-e 2025.001 v1.14b, regra 004-a); base = vTPrest − ICMS − PIS − COFINS (LC 214, art. 12, § 2º, V); local
 * do IBS pela LC 214, art. 11, VI/VII. No simplificado o grupo vai por entrega (`det/IBSCBS`) com o total `IBSCBSTot`.
 * vTotDFe = vTPrest + IBS + CBS a recolher (NT CT-e 2025.001 §7, regra 02; o "em 2026 não somar" sai do efeito da regra
 * `efeito:destaque-sem-recolhimento`, nunca de um ano no código).
 *
 * Imposto = `taxOf(base, ppm)` e redução = `reduceBase` (NBR 5891, A6). Lacunas juntadas: devolve TODAS (nunca parcial).
 */

import { reduceBase, taxOf } from '../../../../../shared/src/fiscal-math.js';
import { isCalendarDate } from '../../tax-rules/tax-rule.model.js';
import { taxKindLabel } from '../../tax-rules/tax-rule.resolver.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ENGINE_VERSION_REFORM, FISCAL_ROUNDING_RULE } from '../calculation.repository.js';
import { baseOf, checkedRule, classifyIbsCbsItem, effectiveRatePpm, gapOf, IBS_CBS_TAX_KINDS, outcomeForRegime, refuseImmuneCharge, ruleRef, usesReformEngine } from '../ibs-cbs.js';
import { refuseOnTopInIcmsBase } from '../icms-base.js';
import { resolveIcmsRate } from '../icms.js';
import { PIS_COFINS_BASE_REVIEW, PIS_COFINS_TAXED_CSTS, PIS_COFINS_UNTAXED_CSTS, endedPisCofins, pisCofinsAmount, pisCofinsBaseCents, pisCofinsHighlighted, resolvePisCofinsRate } from '../pis-cofins.js';
import { CalculationLog, checkCode, line, lookupRule, rateOf, refOf } from '../rule-lookup.js';
import {
  CTE_ICMS_CST_GROUP,
  CTE_ICMS_OTHER_UF_CST,
  CTE_ICMS_SN_CST,
  fitsTwoDecimals,
  icmsGroupOf,
  MOC_CTE_TIMP,
} from './transport-cst.js';
import { transportIbsPlace, transportIcmsPlace } from './transport-place.js';

import type { FiscalProfileVersion, OperationRule } from '../../profile/fiscal-profile.types.js';
import type { TaxRule, TaxRuleMatch, TaxRuleQuery } from '../../tax-rules/tax-rule.types.js';
import type { FiscalEngineVersion } from '../calculation.repository.js';
import type { BoundTaxRuleResolve, FiscalCodeLookup, ItemTaxLine, TaxGap, TaxGapCode } from '../calculation.types.js';
import type { IbsCbsItemInput, IbsCbsTaxKind, ReferenceEntry, ReformGap, ReformGapCode, ReformRuleEffect, ReformTaxLine } from '../ibs-cbs.js';
import type { RuleRef } from '../rule-lookup.js';
import type { CteIcmsGroup, TransportGap } from './transport-cst.js';
import type { TransportKind, TransportOsKind } from './transport-place.js';

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export const TRANSPORT_TAX_MODELS = ['cte', 'cteos', 'cte_simplificado'] as const;
export type TransportTaxModel = (typeof TRANSPORT_TAX_MODELS)[number];

/** Id do "item" da prestação no snapshot (o CT-e tributa a prestação inteira). */
export const TRANSPORT_ITEM_ID = 'prestacao';

export interface TransportTaxInput {
  documentType: TransportTaxModel;
  /** Data do fato gerador (início da prestação, LC 87 art. 12, V), AAAA-MM-DD no fuso do estabelecimento. */
  factDate: string;
  /** Instante de conhecimento (relógio injetado de quem chama). */
  knownAt: Date;
  establishment: { id: string; uf: string; cityIbge: string; profile: FiscalProfileVersion };
  service: {
    kind: TransportKind;
    osService: TransportOsKind;
    cfop: string;
    startUf: string;
    startCityIbge: string;
    endUf: string;
    endCityIbge: string;
    serviceValueCents: number;
    /** Tomador (quem paga o frete): UF e se é contribuinte do ICMS (indIEToma 1). */
    taker: { uf: string | null; icmsContributor: boolean };
    /** Entregas do CT-e Simplificado (vazio nos outros). */
    deliveries: Array<{ deliveryId: string; valueCents: number; endCityIbge: string }>;
  };
  /** Regra por operação da C2 ("Prestação de serviço de transporte"), na versão vigente na data do fato. */
  operation: OperationRule;
}

export interface TransportIcmsResult {
  group: CteIcmsGroup;
  cst: string;
  /** UF a quem o ICMS é devido (a de início) e o alcance. */
  ufDue: string;
  scope: 'interna' | 'interestadual';
  vBC_cents: number;
  pRedBC_ppm: number | null;
  pICMS_ppm: number | null;
  vICMS_cents: number;
  /** Grupo `imp/ICMS` pronto (tag + unidade). */
  xml: Record<string, Record<string, unknown>>;
  ruleVersionIds: string[];
  basis: string[];
}

export interface TransportIbsCbsPart {
  /** `prestacao` (CT-e, CT-e OS) ou o id da entrega (simplificado). */
  partId: string;
  cst: string | null;
  cclasstrib: string | null;
  baseCents: number;
  lines: ReformTaxLine[];
  /** Grupo `IBSCBS` (TTribCTe) em tag + unidade, ou `null` quando não se informa (ex.: Simples no ano-teste). */
  xml: Record<string, unknown> | null;
  notes: string[];
  place: { uf: string; cityIbge: string; basis: string };
}

export interface TransportTaxSuccess {
  ok: true;
  icms: TransportIcmsResult;
  /** PIS/COFINS da prestação (só snapshot; saem da base do IBS/CBS). */
  pisCofins: ItemTaxLine[];
  ibsCbs: {
    parts: TransportIbsCbsPart[];
    totals: { baseCents: number; cbsCents: number; ibsUfCents: number; ibsMunCents: number; ibsCents: number; informativeCents: number; chargedCents: number };
    /** `total/IBSCBSTot` do simplificado (TIBSCBSTot). */
    totalsXml: Record<string, unknown> | null;
  };
  /** Linhas do snapshot por item (prestação + entregas do simplificado). */
  items: Array<{ itemId: string; taxes: ItemTaxLine[] }>;
  totals: { vTPrest_cents: number; vTotDFe_cents: number; withheldCents: number; expectedNetCents: number; vTotTrib_cents: number | null };
  rules: RuleRef[];
  warnings: string[];
  engineVersion: FiscalEngineVersion;
  roundingRule: typeof FISCAL_ROUNDING_RULE;
}

export type TransportTaxOutcome = TransportTaxSuccess | { ok: false; gaps: TaxGap[] };

export interface TransportTaxDependencies {
  resolve: BoundTaxRuleResolve;
  codes: FiscalCodeLookup;
}

export class TransportTaxInputError extends Error {
  readonly expose = true;
  readonly statusCode = 400;
  readonly code = 'TAX_CALCULATION_INPUT_INVALID';

  constructor(detail: string) {
    super(`Dados da prestação inválidos para o cálculo do transporte: ${detail}`);
    this.name = 'TransportTaxInputError';
  }
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

const ID = TRANSPORT_ITEM_ID;
const isCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isCompanyRule = (rule: TaxRule) => rule.scope.kind === 'empresa' || rule.scope.kind === 'estabelecimento';

const REFORM_GAP: Readonly<Record<ReformGapCode, TaxGapCode>> = {
  TAX_RULE_NOT_APPLICABLE: 'TAX_RULE_NOT_APPLICABLE',
  TAX_RULE_NOT_FOUND: 'TAX_RULE_NOT_FOUND',
  TAX_RULE_PENDING_OFFICIAL_SOURCE: 'TAX_RULE_PENDING_OFFICIAL_SOURCE',
  TAX_RULE_AMBIGUOUS: 'TAX_RULE_AMBIGUOUS',
  REFORM_CLASSIFICATION_REQUIRED: 'TAX_SETUP_MISSING',
  REFORM_ORIGINAL_FACT_DATE_REQUIRED: 'TAX_SETUP_MISSING',
  REFORM_CLASSIFICATION_INVALID: 'TAX_CALCULATION_UNSUPPORTED',
  REFORM_CCLASSTRIB_NOT_ALLOWED: 'TAX_CALCULATION_UNSUPPORTED',
  REFORM_CST_NOT_SUPPORTED: 'TAX_CALCULATION_UNSUPPORTED',
  REFORM_RULE_SOURCE_NOT_OFFICIAL: 'TAX_CALCULATION_UNSUPPORTED',
  REFORM_PURPOSE_NOT_SUPPORTED: 'TAX_CALCULATION_UNSUPPORTED',
};

function fromReform(gap: ReformGap): TaxGap {
  const base: TaxGap = { code: REFORM_GAP[gap.code], itemId: gap.itemId, taxKind: gap.taxKind, message: gap.missing };
  return gap.ruleIds && gap.ruleIds.length > 0 ? { ...base, ruleIds: gap.ruleIds } : base;
}

function validate(input: TransportTaxInput): void {
  if (!input || typeof input !== 'object') throw new TransportTaxInputError('insumo ausente.');
  if (!(TRANSPORT_TAX_MODELS as readonly string[]).includes(input.documentType)) throw new TransportTaxInputError('modelo deve ser cte, cteos ou cte_simplificado.');
  if (!isCalendarDate(input.factDate)) throw new TransportTaxInputError('data do fato AAAA-MM-DD.');
  if (!(input.knownAt instanceof Date) || Number.isNaN(input.knownAt.getTime())) throw new TransportTaxInputError('instante de conhecimento inválido.');
  const { establishment, service, operation } = input;
  if (!establishment?.profile || !/^[A-Z]{2}$/u.test(establishment.uf ?? '') || !/^[0-9]{7}$/u.test(establishment.cityIbge ?? '')) {
    throw new TransportTaxInputError('estabelecimento sem UF, município IBGE ou perfil fiscal.');
  }
  if (!operation || typeof operation.id !== 'string') throw new TransportTaxInputError('regra de operação ausente.');
  if (!service || !isCents(service.serviceValueCents) || service.serviceValueCents === 0) throw new TransportTaxInputError('valor da prestação em centavos maior que zero.');
  if (!/^[0-9]{4}$/u.test(service.cfop ?? '')) throw new TransportTaxInputError('CFOP de 4 dígitos.');
  if (!Array.isArray(service.deliveries)) throw new TransportTaxInputError('entregas em lista.');
  if (input.documentType === 'cte_simplificado') {
    if (service.deliveries.length === 0) throw new TransportTaxInputError('o CT-e Simplificado precisa de ao menos uma entrega.');
    const ids = new Set<string>();
    let sum = 0;
    for (const delivery of service.deliveries) {
      if (!isCents(delivery.valueCents) || typeof delivery.deliveryId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(delivery.deliveryId)
        || ids.has(delivery.deliveryId) || !/^[0-9]{7}$/u.test(delivery.endCityIbge ?? '')) {
        throw new TransportTaxInputError('entrega com id, valor em centavos ou município de fim inválido.');
      }
      ids.add(delivery.deliveryId);
      sum += delivery.valueCents;
    }
    if (sum !== service.serviceValueCents) throw new TransportTaxInputError(`as entregas somam ${sum} e a prestação é ${service.serviceValueCents} (soma exata).`);
  }
}

/** Divide um montante pelas partes, proporcional ao valor, maior resto (soma exata) [decisão DZ23, ONB-013]. */
export function allocateByValue(amountCents: number, values: readonly number[]): number[] {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total === 0) return values.map((_, index) => (index === 0 ? amountCents : 0));
  const exact = values.map((value) => BigInt(amountCents) * BigInt(value));
  const shares = exact.map((value) => Number(value / BigInt(total)));
  let rest = amountCents - shares.reduce((sum, value) => sum + value, 0);
  const order = exact.map((value, index) => ({ index, remainder: value % BigInt(total) }))
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of order) {
    if (rest <= 0) break;
    shares[index]! += 1;
    rest -= 1;
  }
  return shares;
}

/* ------------------------------------------------------------------------------------------------
 * ICMS
 * ---------------------------------------------------------------------------------------------- */

interface IcmsComputation {
  result: TransportIcmsResult;
  lines: ItemTaxLine[];
}

async function calculateIcms(input: TransportTaxInput, resolve: BoundTaxRuleResolve, log: CalculationLog, warnings: string[]): Promise<IcmsComputation | null> {
  const { service, establishment, operation, factDate, knownAt } = input;
  const profile = establishment.profile;
  const gaps: TransportGap[] = [];
  const place = transportIcmsPlace(service, establishment.uf, gaps);
  for (const gap of gaps) log.gap(gap.code, ID, gap.taxKind, gap.message, gap.ruleIds);
  if (!place) return null;
  const vTPrest = service.serviceValueCents;
  const simples = profile.crt === '1' || profile.crt === '4';
  const baseMatch: TaxRuleMatch = { regime: profile.regime, ufOrigin: place.icmsUf, ufDestination: service.endUf, cfop: service.cfop, operationId: operation.id };
  const empty = (group: CteIcmsGroup, cst: string): IcmsComputation => ({
    result: { group, cst, ufDue: place.icmsUf, scope: place.scope, vBC_cents: 0, pRedBC_ppm: null, pICMS_ppm: null, vICMS_cents: 0,
      xml: icmsGroupOf({ group, cst, baseCents: 0, ratePpm: null, reductionPpm: null, amountCents: 0 }), ruleVersionIds: [], basis: place.basis },
    lines: [],
  });

  // Simples Nacional (CRT 1 e 4): ICMS no DAS, grupo ICMSSN sem destaque (MOC CT-e 4.00 Anexo I, campos 231–233).
  if (simples) {
    warnings.push('Simples Nacional: ICMS recolhido no DAS, sem destaque no CT-e (grupo ICMSSN, indSN = 1).');
    return empty('ICMSSN', CTE_ICMS_SN_CST);
  }

  const taxedLine = (group: CteIcmsGroup, cst: string, ref: RuleRef, ratePpm: number, reductionPpm: number, ruleIds: string[],
    kind: 'icms' | 'icms_st' = 'icms'): IcmsComputation | null => {
    if (!fitsTwoDecimals(ratePpm) || !fitsTwoDecimals(reductionPpm)) {
      log.gap('TAX_CALCULATION_UNSUPPORTED', ID, kind, `A alíquota (${ratePpm} ppm) ou a redução (${reductionPpm} ppm) tem mais de 2 casas decimais e não cabe no `
        + `leiaute do CT-e (percentual 3,2 — ${MOC_CTE_TIMP}). Corrija a regra.`, ruleIds);
      return null;
    }
    const base = reductionPpm > 0 ? reduceBase(vTPrest, reductionPpm) : vTPrest;
    const amount = taxOf(base, ratePpm);
    log.use(ref);
    const withheld = kind === 'icms_st';
    return {
      result: { group, cst, ufDue: place.icmsUf, scope: place.scope, vBC_cents: base, pRedBC_ppm: reductionPpm > 0 ? reductionPpm : null, pICMS_ppm: ratePpm,
        vICMS_cents: amount, xml: icmsGroupOf({ group, cst, baseCents: base, ratePpm, reductionPpm: reductionPpm > 0 ? reductionPpm : null, amountCents: amount }),
        ruleVersionIds: ruleIds, basis: place.basis },
      lines: [line(kind, ref, { cst, baseCents: base, ratePpm, amountCents: amount, withheld })],
    };
  };

  // Início fora da UF do emitente: ICMSOutraUF, só com a regra da EMPRESA para a UF de início.
  if (place.otherUf) {
    const missing = `Cadastre a regra da empresa de ICMS devido a ${place.icmsUf} (UF de origem ${place.icmsUf}, destino ${service.endUf}, com o ato do `
      + `RICMS/convênio que o contador informar): a prestação começa em ${place.icmsUf} e o emitente é de ${establishment.uf} (LC 87/1996, art. 11, II, "a"; `
      + 'grupo ICMSOutraUF do CT-e).';
    const rule = await lookupRule(resolve, { taxKind: 'icms', factDate, knownAt, match: baseMatch, jurisdiction: { uf: place.icmsUf } }, log,
      { itemId: ID, notFound: missing });
    if (!rule) return null;
    const id = `${rule.id}@v${rule.version}`;
    if (!isCompanyRule(rule) || rule.match.ufOrigin !== place.icmsUf) {
      log.gap('TAX_SETUP_MISSING', ID, 'icms', `${missing} A regra ${id} não é da empresa para ${place.icmsUf}.`, [id]);
      return null;
    }
    const rate = rateOf(rule, log, ID);
    if (rate === null) return null;
    warnings.push(`ICMS devido a ${place.icmsUf} (UF de início, diferente da UF do emitente): confira a inscrição/recolhimento na UF de início com o contador.`);
    return taxedLine('ICMSOutraUF', CTE_ICMS_OTHER_UF_CST, refOf(rule), rate, rule.baseReductionPpm, [id]);
  }

  const cst = operation.icms.cst;
  if (!cst) {
    log.gap('TAX_SETUP_MISSING', ID, 'icms', `A regra de operação "${operation.name}" não diz o CST do ICMS do transporte. O contador completa a regra.`);
    return null;
  }
  const group = CTE_ICMS_CST_GROUP[cst];
  if (!group) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', ID, 'icms', `O CST ${cst} não existe no CT-e (só 00, 20, 40, 41, 51, 60 e 90 — ${MOC_CTE_TIMP}). Corrija a regra de operação.`);
    return null;
  }
  if (group === 'ICMS45') {
    warnings.push(`CST ${cst} (${cst === '40' ? 'isenção' : cst === '41' ? 'não tributada' : 'diferimento'}) pela regra de operação da empresa: sem ICMS no CT-e (grupo ICMS45).`);
    return empty('ICMS45', cst);
  }
  if (place.scope === 'interestadual' && !input.service.taker.icmsContributor) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', ID, 'icms_difal', 'Prestação interestadual para tomador não contribuinte do ICMS: a partilha com a UF de término '
      + '(grupo ICMSUFFim — CF, art. 155, § 2º, VII e VIII; MOC CT-e 4.00 Anexo I, campos 236–243) ainda não é calculada pelo DZ23. Fale com o contador.');
    return null;
  }

  if (group === 'ICMS60') {
    const missing = `Cadastre a regra da empresa de ICMS-ST do transporte para ${place.icmsUf} (alíquota e redução, com o convênio/RICMS que atribui a `
      + 'responsabilidade ao tomador, informado pelo contador): o CST 60 do CT-e exige a base e o ICMS retido (grupo ICMS60).';
    const rule = await lookupRule(resolve, { taxKind: 'icms_st', factDate, knownAt, match: baseMatch, jurisdiction: { uf: place.icmsUf } }, log,
      { itemId: ID, notFound: missing });
    if (!rule) return null;
    const id = `${rule.id}@v${rule.version}`;
    if (!isCompanyRule(rule)) {
      log.gap('TAX_SETUP_MISSING', ID, 'icms_st', `${missing} A regra ${id} não é da empresa.`, [id]);
      return null;
    }
    const rate = rateOf(rule, log, ID);
    if (rate === null) return null;
    warnings.push('ICMS por substituição tributária: o tomador retém e recolhe o ICMS da prestação (grupo ICMS60); o crédito outorgado (vCred) não é calculado.');
    return taxedLine('ICMS60', cst, refOf(rule), rate, rule.baseReductionPpm, [id], 'icms_st');
  }

  // ICMS00, ICMS20 e ICMS90: alíquota interna (empresa) ou interestadual (RSF 22/1989), pela função da C3.
  const operationRef: RuleRef = { id: `operacao:${operation.id}`, version: operation.version };
  const rate = await resolveIcmsRate(resolve, {
    itemId: ID, factDate, knownAt, ufOrigin: place.icmsUf, ufDestination: service.endUf, match: baseMatch, goodsOrigin: 'servico',
    operationRate: { ratePpm: operation.icms.ratePpm, baseReductionPpm: operation.icms.baseReductionPpm, ref: operationRef },
  }, log);
  if (!rate) return null;
  const reduction = operation.icms.baseReductionPpm > 0 ? operation.icms.baseReductionPpm : rate.baseReductionPpm;
  const ruleIds = [`${rate.ref.id}@v${rate.ref.version}`];
  if (group === 'ICMS00' && reduction > 0) {
    log.gap('TAX_SETUP_MISSING', ID, 'icms', 'CST 00 não tem redução de base, mas a regra traz redução. Use o CST 20 ou tire a redução.', ruleIds);
    return null;
  }
  if (group === 'ICMS20' && reduction === 0) {
    log.gap('TAX_SETUP_MISSING', ID, 'icms', 'CST 20 pede o percentual de redução da base (pRedBC). Informe na regra de operação ou na regra do ICMS.', ruleIds);
    return null;
  }
  if (group === 'ICMS90') warnings.push('CST 90 (outros): o crédito outorgado/presumido (vCred) não é calculado pelo DZ23; confira com o contador.');
  return taxedLine(group, cst, rate.ref, rate.ratePpm, reduction, ruleIds);
}

/* ------------------------------------------------------------------------------------------------
 * PIS/COFINS (saem da base do IBS/CBS; o CT-e não tem grupo de PIS/COFINS)
 * ---------------------------------------------------------------------------------------------- */

async function calculatePisCofins(input: TransportTaxInput, deps: TransportTaxDependencies, log: CalculationLog, icmsLines: readonly ItemTaxLine[]): Promise<{ lines: ItemTaxLine[]; ended: boolean }> {
  const { establishment, operation, factDate, knownAt, service } = input;
  const profile = establishment.profile;
  if (!pisCofinsHighlighted(profile)) return { lines: [], ended: false };
  const endedRules = await endedPisCofins(deps.resolve, { factDate, knownAt, ufOrigin: establishment.uf, regime: profile.regime }, log);
  if (endedRules) {
    endedRules.forEach((ref) => log.use(ref));
    return { lines: [], ended: true };
  }
  const none = { lines: [], ended: false };
  const cst = operation.pisCofins.cst;
  if (!cst) {
    log.gap('TAX_SETUP_MISSING', ID, 'pis', `A regra de operação "${operation.name}" não diz o CST do PIS/COFINS da prestação (o montante sai da base do IBS/CBS, `
      + 'Lei Complementar 214, art. 12, § 2º, V). O contador completa a regra.');
    return none;
  }
  if (!PIS_COFINS_TAXED_CSTS.includes(cst) && !PIS_COFINS_UNTAXED_CSTS.includes(cst)) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', ID, 'pis', `O DZ23 ainda não calcula o CST ${cst} do PIS/COFINS (só 01, 02 e 04 a 09).`);
    return none;
  }
  if (!await checkCode(deps.codes, 'cst_pis_cofins', cst, factDate, log, ID, 'pis') || !PIS_COFINS_TAXED_CSTS.includes(cst)) return none;
  const match: TaxRuleMatch = { regime: profile.regime, ufOrigin: establishment.uf, cfop: service.cfop, operationId: operation.id };
  const lines: ItemTaxLine[] = [];
  const base = pisCofinsBaseCents(service.serviceValueCents, icmsLines);
  for (const taxKind of ['pis', 'cofins'] as const) {
    const rate = await resolvePisCofinsRate(deps.resolve, { itemId: ID, taxKind, factDate, knownAt, ufOrigin: establishment.uf, match, profile }, log);
    if (rate) lines.push(line(taxKind, log.use(rate.ref), { cst, baseCents: base, ratePpm: rate.ratePpm, amountCents: pisCofinsAmount(base, rate.ratePpm) }));
  }
  return { lines, ended: false };
}

/* ------------------------------------------------------------------------------------------------
 * IBS/CBS
 * ---------------------------------------------------------------------------------------------- */

const DATE_LABEL = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** Linha oficial (cClassTrib ou CST do IBS/CBS) na data; problema vira lacuna. */
async function referenceEntry(codes: FiscalCodeLookup, type: 'cclasstrib' | 'cst_ibscbs', code: string, date: string, log: CalculationLog): Promise<ReferenceEntry | null> {
  const label = type === 'cclasstrib' ? 'cClassTrib' : 'CST do IBS/CBS';
  const status = await codes(type, code, date);
  if (status.status === 'valid') {
    return { code, validFrom: status.validFrom, validTo: status.validTo, attributes: status.attributes as ReferenceEntry['attributes'],
      parentCode: type === 'cclasstrib' ? code.slice(0, 3) : null };
  }
  if (status.status === 'not_valid_on') return log.gap('FISCAL_CODE_NOT_VALID_ON', ID, null, `A ${label} ${code} não vale em ${DATE_LABEL(date)}. Troque pelo código vigente.`);
  if (status.status === 'not_found') return log.gap('FISCAL_CODE_NOT_FOUND', ID, null, `A ${label} ${code} não existe na tabela oficial. Confira a regra de operação.`);
  return log.gap('FISCAL_CODE_TABLE_MISSING', ID, null, `A tabela oficial de ${label} não foi carregada. Carregue as tabelas fiscais.`);
}

const INDICATOR: Readonly<Record<TransportTaxModel, { key: string; label: string }>> = {
  cte: { key: 'ind_cte', label: 'CT-e' },
  cte_simplificado: { key: 'ind_cte', label: 'CT-e Simplificado' },
  cteos: { key: 'ind_cte_os', label: 'CT-e OS' },
};

interface ResolvedReformRule {
  kind: IbsCbsTaxKind;
  rule: TaxRule;
  effect: ReformRuleEffect;
}

/** gRed do leiaute (NT CT-e 2025.001, campos 13–15/24–26/35–37), só quando há redução. */
const reductionGroup = (line: ReformTaxLine | undefined) => (line && line.rateReductionPpm > 0
  ? { gRed: { pRedAliq_ppm: line.rateReductionPpm, pAliqEfet_ppm: line.ratePpm } } : {});

function ibsCbsXml(cst: string, cclasstrib: string, baseCents: number, lines: ReformTaxLine[]): Record<string, unknown> {
  const of = (kind: IbsCbsTaxKind) => lines.find((entry) => entry.taxKind === kind);
  const amount = (kind: IbsCbsTaxKind) => of(kind)?.amountCents ?? 0;
  const nominal = (kind: IbsCbsTaxKind) => of(kind)?.nominalRatePpm ?? 0;
  return {
    CST: cst,
    cClassTrib: cclasstrib,
    gIBSCBS: {
      vBC_cents: baseCents,
      gIBSUF: { pIBSUF_ppm: nominal('ibs_uf'), ...reductionGroup(of('ibs_uf')), vIBSUF_cents: amount('ibs_uf') },
      gIBSMun: { pIBSMun_ppm: nominal('ibs_mun'), ...reductionGroup(of('ibs_mun')), vIBSMun_cents: amount('ibs_mun') },
      vIBS_cents: amount('ibs_uf') + amount('ibs_mun'),
      gCBS: { pCBS_ppm: nominal('cbs'), ...reductionGroup(of('cbs')), vCBS_cents: amount('cbs') },
    },
  };
}

async function calculateIbsCbs(input: TransportTaxInput, deps: TransportTaxDependencies, excluded: { icms: number; pis: number; cofins: number },
  log: CalculationLog, warnings: string[]): Promise<{ parts: TransportIbsCbsPart[]; rules: RuleRef[]; reformEffect: boolean }> {
  const { service, establishment, operation, factDate, knownAt, documentType } = input;
  const profile = establishment.profile;
  const reformGaps: ReformGap[] = [];
  const used = new Map<string, RuleRef>();
  if (operation.purpose !== 'normal') {
    log.gap('TAX_CALCULATION_UNSUPPORTED', ID, null, `CT-e de finalidade ${operation.purpose}: o cálculo automático do transporte cobre só a prestação normal. O contador informa os valores.`);
    return { parts: [], rules: [], reformEffect: false };
  }

  // Partes: a prestação inteira, ou cada entrega do simplificado (det/IBSCBS), com a base rateada.
  const raw = documentType === 'cte_simplificado'
    ? service.deliveries.map((delivery) => ({ partId: delivery.deliveryId, valueCents: delivery.valueCents, endCityIbge: delivery.endCityIbge }))
    : [{ partId: ID, valueCents: service.serviceValueCents, endCityIbge: service.endCityIbge }];
  const values = raw.map((part) => part.valueCents);
  const shares = { icms: allocateByValue(excluded.icms, values), pis: allocateByValue(excluded.pis, values), cofins: allocateByValue(excluded.cofins, values) };

  // Classificação oficial (uma para a prestação).
  const code = operation.ibsCbs.cclasstrib;
  let classification: IbsCbsItemInput['classification'] = null;
  if (code !== null) {
    if (operation.ibsCbs.cstIbsCbs !== null && operation.ibsCbs.cstIbsCbs !== code.slice(0, 3)) {
      log.gap('TAX_SETUP_MISSING', ID, null, `A regra de operação diz o CST ${operation.ibsCbs.cstIbsCbs} do IBS/CBS, mas a cClassTrib ${code} é do CST ${code.slice(0, 3)}. Corrija a regra.`);
    } else {
      const cclasstrib = await referenceEntry(deps.codes, 'cclasstrib', code, factDate, log);
      const cst = cclasstrib ? await referenceEntry(deps.codes, 'cst_ibscbs', code.slice(0, 3), factDate, log) : null;
      if (cclasstrib && cst) classification = { cst, cclasstrib };
    }
  }

  const parts: TransportIbsCbsPart[] = [];
  let reformEffect = false;
  for (const [index, part] of raw.entries()) {
    const ibsPlace = transportIbsPlace(service.kind, service.osService, { uf: service.startUf, cityIbge: service.startCityIbge },
      { uf: service.endUf, cityIbge: part.endCityIbge });
    if (ibsPlace.assumed && index === 0) warnings.push(`Local do IBS: ${ibsPlace.basis} [decisão DZ23 para este tipo de CT-e OS; o contador confirma].`);
    const baseCents = baseOf({ valueCents: part.valueCents, freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0,
      excludedTaxesCents: { icms: shares.icms[index]!, pis: shares.pis[index]!, cofins: shares.cofins[index]! } }, `Parte ${part.partId}`);
    const match: TaxRuleMatch = { regime: profile.regime, ufOrigin: service.startUf, ufDestination: service.endUf, cfop: service.cfop, operationId: operation.id };
    if (code) match.cclasstrib = code;

    const resolved: ResolvedReformRule[] = [];
    const failed: ReformGap[] = [];
    for (const kind of IBS_CBS_TAX_KINDS) {
      const query: TaxRuleQuery = { taxKind: kind, factDate, knownAt, match: { ...match } };
      if (kind === 'ibs_uf') query.jurisdiction = { uf: ibsPlace.uf };
      if (kind === 'ibs_mun') query.jurisdiction = { uf: ibsPlace.uf, cityIbge: ibsPlace.cityIbge };
      const outcome = outcomeForRegime(await deps.resolve(query), input.establishment.profile.ibsCbsRegime);
      if (!outcome.ok) {
        failed.push(gapOf(outcome, part.partId));
        continue;
      }
      const checked = checkedRule(outcome.rule, part.partId, failed);
      if (!checked) continue;
      resolved.push({ kind, ...checked });
      reformEffect ||= usesReformEngine(checked.rule);
    }
    const notes: string[] = [];
    const withRate = resolved.filter((entry) => entry.rule.ratePpm !== null);
    for (const entry of resolved.filter((candidate) => candidate.rule.ratePpm === null)) {
      used.set(ruleRef(entry.rule), { id: entry.rule.id, version: entry.rule.version });
      notes.push(`${taxKindLabel(entry.kind)} não se aplica (${entry.rule.source.act}${entry.rule.source.article ? `, ${entry.rule.source.article}` : ''}).`);
    }
    const placeView = { uf: ibsPlace.uf, cityIbge: ibsPlace.cityIbge, basis: ibsPlace.basis };
    if (failed.length === 0 && withRate.length === 0) {
      parts.push({ partId: part.partId, cst: null, cclasstrib: null, baseCents, lines: [], xml: null, notes, place: placeView });
      continue;
    }
    const classified = classifyIbsCbsItem({ itemId: part.partId, classification }, INDICATOR[documentType], factDate, reformGaps);
    if (code === null && classification === null) {
      reformGaps.push({ itemId: part.partId, taxKind: null, code: 'REFORM_CLASSIFICATION_REQUIRED',
        missing: `Informe o CST e a cClassTrib do IBS/CBS do transporte na regra de operação "${operation.name}" (tabela oficial, indicador ${INDICATOR[documentType].key}).` });
    }
    if (classified?.kind === 'sem_destaque') {
      notes.push(`CST ${classified.cst}: sem destaque de IBS e CBS.`);
      parts.push({ partId: part.partId, cst: classified.cst, cclasstrib: classified.cclasstrib, baseCents, lines: [], notes,
        xml: { CST: classified.cst, cClassTrib: classified.cclasstrib }, place: placeView });
      continue;
    }
    if (failed.length > 0 || !classified) {
      reformGaps.push(...failed);
      continue;
    }
    const lines: ReformTaxLine[] = [];
    for (const entry of withRate) {
      const nominal = entry.rule.ratePpm!;
      const reduction = entry.kind === 'cbs' ? classified.reductionCbsPpm : classified.reductionIbsPpm;
      const rate = effectiveRatePpm(nominal, reduction);
      used.set(ruleRef(entry.rule), { id: entry.rule.id, version: entry.rule.version });
      lines.push({
        taxKind: entry.kind, cst: classified.cst, cclasstrib: classified.cclasstrib, baseCents, ratePpm: rate, nominalRatePpm: nominal, rateReductionPpm: reduction,
        amountCents: taxOf(baseCents, rate), ruleId: entry.rule.id, ruleVersion: entry.rule.version, informative: entry.effect.informative, withheld: false,
        provisional: entry.effect.provisional, source: { act: entry.rule.source.act, article: entry.rule.source.article },
      });
      if (entry.effect.provisional) notes.push(`${taxKindLabel(entry.kind)}: regra provisória (${entry.rule.source.act}).`);
    }
    if (lines.some((entry) => entry.informative)) notes.push('Destaque informativo: o recolhimento é dispensado para quem cumpre as obrigações acessórias (regra do período).');
    parts.push({ partId: part.partId, cst: classified.cst, cclasstrib: classified.cclasstrib, baseCents, lines, notes,
      xml: ibsCbsXml(classified.cst, classified.cclasstrib, baseCents, lines), place: placeView });
  }
  // Lacunas da Reforma: uma por mensagem (a mesma falta repetida em cada entrega vira uma linha só).
  const seen = new Set<string>();
  for (const gap of reformGaps.map(fromReform)) {
    const key = `${gap.code}|${gap.message.replace(/^(Item|Parte) [^:]+: /u, '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    log.gaps.push(gap);
  }
  return { parts, rules: [...used.values()], reformEffect };
}

/* ------------------------------------------------------------------------------------------------
 * Cálculo
 * ---------------------------------------------------------------------------------------------- */

/**
 * ICMS da prestação e IBS/CBS do CT-e. Lança `TransportTaxInputError` (400) para insumo malformado; recusa com todas as
 * lacunas (`{ ok: false, gaps }`) quando falta regra, fonte ou configuração.
 */
export async function calculateTransportTaxes(input: TransportTaxInput, dependencies: TransportTaxDependencies): Promise<TransportTaxOutcome> {
  validate(input);
  if (!dependencies || typeof dependencies.resolve !== 'function' || typeof dependencies.codes !== 'function') {
    throw new TransportTaxInputError('o cálculo precisa do resolvedor de regras e da consulta de códigos fiscais.');
  }
  const { operation, factDate, documentType } = input;
  const log = new CalculationLog();
  const warnings: string[] = [];

  // Regra de operação: do transporte, vigente na data do fato.
  if (!(TRANSPORT_TAX_MODELS as readonly string[]).includes(operation.documentType)) {
    log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" é de ${operation.documentType}; o documento é ${documentType}. Use a regra "Prestação de serviço de transporte".`);
  }
  if (!(operation.validFrom <= factDate && (operation.validTo === null || factDate < operation.validTo))) {
    log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" não vale na data do fato. Use a versão vigente.`);
  }
  const profile = input.establishment.profile;
  if (!(profile.validFrom <= factDate && (profile.validTo === null || factDate < profile.validTo))) {
    log.gap('TAX_SETUP_MISSING', null, null, 'O perfil fiscal informado não vale na data do fato. Recarregue o perfil da data.');
  }
  if (log.gaps.length > 0) return { ok: false, gaps: log.gaps };
  if (!operation.validatedBy) warnings.push(`A regra de operação "${operation.name}" ainda não foi validada pelo contador (PEND-31).`);

  const icms = await calculateIcms(input, dependencies.resolve, log, warnings);
  const { lines: pisCofins, ended } = await calculatePisCofins(input, dependencies, log, icms?.lines ?? []);
  if (pisCofins.length > 0 && icms?.lines.some((entry) => entry.taxKind === 'icms_st')) warnings.push(PIS_COFINS_BASE_REVIEW);
  const charged = (kind: string) => [...(icms?.lines ?? []), ...pisCofins].filter((entry) => entry.taxKind === kind && !entry.informative)
    .reduce((sum, entry) => sum + entry.amountCents, 0);
  const excluded = { icms: charged('icms') + charged('icms_st'), pis: charged('pis'), cofins: charged('cofins') };
  // Mesmo com o ICMS recusado, o IBS/CBS roda para juntar TODAS as lacunas (o valor não é usado se houver lacuna).
  const reform = await calculateIbsCbs(input, dependencies, excluded, log, warnings);
  await refuseOnTopInIcmsBase(dependencies.resolve, { itemId: ID, factDate, knownAt: input.knownAt, ufOrigin: icms?.result.ufDue ?? input.establishment.uf, ufDestination: input.service.endUf,
    lines: [...icms?.lines ?? [], ...reform.parts.flatMap((part) => part.lines)] }, log);
  const chargedCents = reform.parts.flatMap((part) => part.lines).filter((entry) => !entry.informative).reduce((total, entry) => total + entry.amountCents, 0);
  refuseImmuneCharge({ itemId: ID, chargedCents, regime: profile.regime, ufDestination: input.service.endUf, service: true }, log);
  if (log.gaps.length > 0 || !icms) return { ok: false, gaps: log.gaps };

  // Snapshot: a prestação (ICMS, ST, PIS/COFINS e, fora do simplificado, IBS/CBS) e as entregas do simplificado.
  const asLine = (entry: ReformTaxLine): ItemTaxLine => ({
    taxKind: entry.taxKind, cst: entry.cst, baseCents: entry.baseCents, ratePpm: entry.ratePpm, amountCents: entry.amountCents, ruleId: entry.ruleId,
    ruleVersion: entry.ruleVersion, informative: entry.informative, withheld: false,
  });
  const main = { itemId: ID, taxes: [...icms.lines, ...pisCofins] };
  const items = [main];
  for (const part of reform.parts) {
    if (part.partId === ID) main.taxes.push(...part.lines.map(asLine));
    else items.push({ itemId: `entrega:${part.partId}`, taxes: part.lines.map(asLine) });
  }

  const reformLines = reform.parts.flatMap((part) => part.lines);
  const sum = (kind: IbsCbsTaxKind) => reformLines.filter((entry) => entry.taxKind === kind).reduce((total, entry) => total + entry.amountCents, 0);
  const informativeCents = reformLines.filter((entry) => entry.informative).reduce((total, entry) => total + entry.amountCents, 0);
  const ibsUf = sum('ibs_uf');
  const ibsMun = sum('ibs_mun');
  const cbs = sum('cbs');
  const baseCents = reform.parts.filter((part) => part.lines.length > 0).reduce((total, part) => total + part.baseCents, 0);
  const simplified = documentType === 'cte_simplificado';
  const anyGroup = reform.parts.some((part) => part.lines.length > 0);
  const totalsXml = simplified && anyGroup ? {
    vBCIBSCBS_cents: baseCents,
    gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: ibsUf }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: ibsMun },
      vIBS_cents: ibsUf + ibsMun },
    gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: cbs },
  } : null;

  const vTPrest = input.service.serviceValueCents;
  const vTotDFe = vTPrest + chargedCents;
  const withheldCents = icms.lines.filter((entry) => entry.withheld).reduce((total, entry) => total + entry.amountCents, 0);
  const rules = [...log.usedRules(), ...reform.rules].filter((ref, index, all) => all.findIndex((other) => other.id === ref.id && other.version === ref.version) === index)
    .sort((a, b) => (a.id === b.id ? a.version - b.version : a.id < b.id ? -1 : 1));
  for (const part of reform.parts) {
    for (const note of part.notes) {
      const text = simplified ? `Entrega ${part.partId}: ${note}` : note;
      if (!warnings.includes(text)) warnings.push(text);
    }
  }
  return {
    ok: true,
    icms: icms.result,
    pisCofins,
    ibsCbs: {
      parts: reform.parts,
      totals: { baseCents, cbsCents: cbs, ibsUfCents: ibsUf, ibsMunCents: ibsMun, ibsCents: ibsUf + ibsMun, informativeCents, chargedCents },
      totalsXml,
    },
    items,
    totals: { vTPrest_cents: vTPrest, vTotDFe_cents: vTotDFe, withheldCents, expectedNetCents: vTotDFe - withheldCents, vTotTrib_cents: null },
    rules,
    warnings: [...log.warnings, ...warnings],
    engineVersion: ended || reform.reformEffect || chargedCents > 0 ? FISCAL_ENGINE_VERSION_REFORM : FISCAL_ENGINE_VERSION,
    roundingRule: FISCAL_ROUNDING_RULE,
  };
}
