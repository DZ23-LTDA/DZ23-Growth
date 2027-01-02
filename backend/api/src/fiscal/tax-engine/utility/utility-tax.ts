/**
 * F4-M5/M6 (REQ-F4-112, REQ-F4-113; adendo DEC-69, Parte M): núcleo do cálculo das notas de serviço público por contrato —
 * NFCom (62) e NFGas (76) — por item: ICMS, PIS, COFINS e IBS/CBS, só com fonte. Puro: sem banco, sem relógio, sem ano no
 * código (`factDate` e `knownAt` vêm do insumo; o resolvedor da C1 e as tabelas oficiais entram por parâmetro). Reúso das
 * funções da C3 (`resolveIcmsRate`, `resolvePisCofinsRate`, `CalculationLog`) e da C4 (`classifyIbsCbsItem`,
 * `checkedRule`, `effectiveRatePpm`, `baseOf`, `gapOf`) — o mesmo caminho do transporte (M2), sem duplicar regra.
 *
 * ICMS (decisão 2 do plano: alíquota interna = configuração da empresa validada pelo contador):
 * - só operação INTERNA (UF do consumidor = UF do estabelecimento); interestadual → recusa (a partilha com a UF de destino,
 *   grupo ICMSUFDest da NFCom, ainda não é calculada; a NFGas interestadual não é o caso do gás canalizado);
 * - CST pela regra de operação: 00 (ICMS00), 20 (ICMS20, com pRedBC), 40/41 (ICMS40), 51 (ICMS51), 90 (ICMS90); outros → recusa;
 * - base = valor do item (vProd). Imposto = `taxOf(base, ppm)` e redução = `reduceBase` (NBR 5891, A6);
 * - Simples Nacional (CRT 1/4): NFCom → grupo ICMSSN (CST 90, indSN 1, NT NFCom 2026.005 v1.01), sem destaque; NFGas →
 *   recusa (o leiaute da NFGas 1.00g não tem grupo do Simples).
 * PIS/COFINS (C3): CST da regra de operação; tributado (01, 02) → base = vProd − ICMS destacado, alíquota da regra vigente; 06 a 09 → grupo
 * com zeros (CST do leiaute: MOC NFCom 1.00a Anexo I, campo 156); Simples → sem grupo.
 * IBS/CBS (C4): cClassTrib da regra de operação conferida pelo indicador da tabela oficial (`ind_nfcom`/`ind_nfgas`, IT
 * 2025.002); base = vProd − ICMS − PIS − COFINS (LC 214/2025, art. 12, § 2º, V); alíquota da regra vigente na data do fato
 * (ano-teste, transição ou `pendente_fonte` → recusa); local do IBS = município do consumidor (instalação do assinante ou
 * da unidade consumidora) [decisão DZ23 pela LC 214/2025, art. 11; o contador confirma].
 * Lacunas juntadas: devolve TODAS (nunca parcial).
 */

import { reduceBase, taxOf } from '../../../../../shared/src/fiscal-math.js';
import { isCalendarDate } from '../../tax-rules/tax-rule.model.js';
import { taxKindLabel } from '../../tax-rules/tax-rule.resolver.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ENGINE_VERSION_REFORM, FISCAL_ROUNDING_RULE } from '../calculation.repository.js';
import { baseOf, checkedRule, classifyIbsCbsItem, effectiveRatePpm, gapOf, IBS_CBS_TAX_KINDS, outcomeForRegime, refuseImmuneCharge, ruleRef, usesReformEngine } from '../ibs-cbs.js';
import { refuseOnTopInIcmsBase } from '../icms-base.js';
import { resolveIcmsRate } from '../icms.js';
import { endedPisCofins, PIS_COFINS_TAXED_CSTS, pisCofinsAmount, pisCofinsBaseCents, pisCofinsHighlighted, resolvePisCofinsRate } from '../pis-cofins.js';
import { CalculationLog, checkCode, line } from '../rule-lookup.js';

import type { FiscalProfileVersion, OperationRule } from '../../profile/fiscal-profile.types.js';
import type { TaxRule, TaxRuleMatch, TaxRuleQuery } from '../../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, FiscalCodeLookup, ItemTaxLine, TaxGap, TaxGapCode } from '../calculation.types.js';
import type { FiscalEngineVersion } from '../calculation.repository.js';
import type { IbsCbsItemInput, IbsCbsTaxKind, ReferenceEntry, ReformGap, ReformGapCode, ReformRuleEffect, ReformTaxLine } from '../ibs-cbs.js';
import type { RuleRef } from '../rule-lookup.js';

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export const UTILITY_TAX_MODELS = ['nfcom', 'nfgas'] as const;
export type UtilityTaxModel = (typeof UTILITY_TAX_MODELS)[number];

/** CST de PIS/COFINS sem tributação que o leiaute aceita (MOC NFCom 1.00a Anexo I, campos 156/161). */
export const UTILITY_PIS_COFINS_UNTAXED_CSTS: readonly string[] = ['06', '07', '08', '09'];

const MODEL_LABEL: Readonly<Record<UtilityTaxModel, string>> = { nfcom: 'NFCom', nfgas: 'NFGas' };
const INDICATOR: Readonly<Record<UtilityTaxModel, { key: string; label: string }>> = {
  nfcom: { key: 'ind_nfcom', label: 'NFCom' },
  nfgas: { key: 'ind_nfgas', label: 'NFGas' },
};
const LAYOUT: Readonly<Record<UtilityTaxModel, string>> = {
  nfcom: 'MOC NFCom 1.00a Anexo I (imposto, campos 105–172)',
  nfgas: 'MOC NFGas 1.00g Anexo I (imposto, campos 129–226)',
};

export interface UtilityTaxItem {
  /** Id estável do item (linha da venda do ciclo). */
  itemId: string;
  /** Valor do item (vProd), em centavos, maior que zero. */
  valueCents: number;
}

export interface UtilityTaxInput {
  model: UtilityTaxModel;
  /** Data do fato gerador (1º dia da competência do ciclo), AAAA-MM-DD. */
  factDate: string;
  /** Instante de conhecimento (relógio injetado de quem chama). */
  knownAt: Date;
  establishment: { id: string; uf: string; cityIbge: string; profile: FiscalProfileVersion };
  /** Consumidor (assinante ou unidade consumidora): UF e município do local de consumo. */
  consumer: { uf: string; cityIbge: string };
  /** Regra por operação da C2 ("Serviço de comunicação" ou "Fornecimento de gás") na versão vigente na data do fato. */
  operation: OperationRule;
  items: UtilityTaxItem[];
}

export interface UtilityItemTaxes {
  itemId: string;
  baseCents: number;
  /** Grupo `imposto/ICMS*` com UM filho, em tag + unidade. */
  icms: Record<string, Record<string, unknown>>;
  /** `imposto/PIS` e `imposto/COFINS` (`null` = sem grupo, ex.: Simples). */
  pis: Record<string, unknown> | null;
  cofins: Record<string, unknown> | null;
  /** `imposto/IBSCBS` (`null` = não se informa no período da regra). */
  ibsCbs: Record<string, unknown> | null;
  /** Linhas do snapshot do motor (C1). */
  lines: ItemTaxLine[];
  reformLines: ReformTaxLine[];
}

export interface UtilityTaxSuccess {
  ok: true;
  items: UtilityItemTaxes[];
  /** CFOP da regra de operação (interna), `null` = sem CFOP. */
  cfop: string | null;
  rules: RuleRef[];
  warnings: string[];
  engineVersion: FiscalEngineVersion;
  roundingRule: typeof FISCAL_ROUNDING_RULE;
}

export type UtilityTaxOutcome = UtilityTaxSuccess | { ok: false; gaps: TaxGap[] };

export interface UtilityTaxDependencies {
  resolve: BoundTaxRuleResolve;
  codes: FiscalCodeLookup;
}

export class UtilityTaxInputError extends Error {
  readonly expose = true;
  readonly statusCode = 400;
  readonly code = 'TAX_CALCULATION_INPUT_INVALID';

  constructor(detail: string) {
    super(`Dados do ciclo inválidos para o cálculo: ${detail}`);
    this.name = 'UtilityTaxInputError';
  }
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

const isCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const fitsTwoDecimals = (ppm: number) => Number.isSafeInteger(ppm) && ppm >= 0 && ppm % 100 === 0;
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;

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

function validate(input: UtilityTaxInput): void {
  if (!input || typeof input !== 'object') throw new UtilityTaxInputError('insumo ausente.');
  if (!(UTILITY_TAX_MODELS as readonly string[]).includes(input.model)) throw new UtilityTaxInputError('modelo deve ser nfcom ou nfgas.');
  if (!isCalendarDate(input.factDate)) throw new UtilityTaxInputError('data do fato AAAA-MM-DD.');
  if (!(input.knownAt instanceof Date) || Number.isNaN(input.knownAt.getTime())) throw new UtilityTaxInputError('instante de conhecimento inválido.');
  const { establishment, consumer, operation, items } = input;
  if (!establishment?.profile || !/^[A-Z]{2}$/u.test(establishment.uf ?? '') || !/^[0-9]{7}$/u.test(establishment.cityIbge ?? '')) {
    throw new UtilityTaxInputError('estabelecimento sem UF, município IBGE ou perfil fiscal.');
  }
  if (!consumer || !/^[A-Z]{2}$/u.test(consumer.uf ?? '') || !/^[0-9]{7}$/u.test(consumer.cityIbge ?? '')) {
    throw new UtilityTaxInputError('consumidor sem UF ou município IBGE do local de consumo.');
  }
  if (!operation || typeof operation.id !== 'string') throw new UtilityTaxInputError('regra de operação ausente.');
  if (!Array.isArray(items) || items.length === 0 || items.length > 990) throw new UtilityTaxInputError('de 1 a 990 itens.');
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item.itemId !== 'string' || !ITEM_ID.test(item.itemId) || seen.has(item.itemId)) {
      throw new UtilityTaxInputError('item com id vazio, fora do formato ou repetido.');
    }
    if (!isCents(item.valueCents) || item.valueCents === 0) throw new UtilityTaxInputError(`item ${item.itemId}: valor em centavos maior que zero.`);
    seen.add(item.itemId);
  }
}

/* ------------------------------------------------------------------------------------------------
 * ICMS
 * ---------------------------------------------------------------------------------------------- */

interface IcmsPart {
  xml: Record<string, Record<string, unknown>>;
  lines: ItemTaxLine[];
}

const ICMS_GROUP_OF_CST: Readonly<Record<string, 'ICMS00' | 'ICMS20' | 'ICMS40' | 'ICMS51' | 'ICMS90'>> = Object.freeze({
  '00': 'ICMS00', '20': 'ICMS20', '40': 'ICMS40', '41': 'ICMS40', '51': 'ICMS51', '90': 'ICMS90',
});

async function calculateIcms(input: UtilityTaxInput, resolve: BoundTaxRuleResolve, log: CalculationLog, warnings: string[]): Promise<Map<string, IcmsPart> | null> {
  const { establishment, consumer, operation, factDate, knownAt, model } = input;
  const profile = establishment.profile;
  const out = new Map<string, IcmsPart>();
  const label = MODEL_LABEL[model];
  if (consumer.uf !== establishment.uf) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', `${label} com consumidor em ${consumer.uf} e emitente em ${establishment.uf}: o ICMS interestadual (partilha com a `
      + 'UF de destino) ainda não é calculado pelo DZ23. Fale com o contador.');
    return null;
  }
  if (profile.crt === '1' || profile.crt === '4') {
    if (model === 'nfgas') {
      log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', 'O leiaute da NFGas (MOC NFGas 1.00g Anexo I) não tem grupo de ICMS do Simples Nacional. Fale com o contador.');
      return null;
    }
    warnings.push('Simples Nacional: ICMS recolhido no DAS, sem destaque na NFCom (grupo ICMSSN, indSN = 1; NT da NFCom para o Simples Nacional).');
    for (const item of input.items) out.set(item.itemId, { xml: { ICMSSN: { CST: '90', indSN: '1' } }, lines: [] });
    return out;
  }
  const cst = operation.icms.cst;
  if (!cst) {
    log.gap('TAX_SETUP_MISSING', null, 'icms', `A regra de operação "${operation.name}" não diz o CST do ICMS. O contador completa a regra.`);
    return null;
  }
  const group = ICMS_GROUP_OF_CST[cst];
  if (!group) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', `O CST ${cst} do ICMS não é calculado pelo DZ23 na ${label} (só 00, 20, 40, 41, 51 e 90 — ${LAYOUT[model]}). `
      + 'Corrija a regra de operação.');
    return null;
  }
  if (group === 'ICMS40' || group === 'ICMS51') {
    warnings.push(`CST ${cst} (${cst === '40' ? 'isenção' : cst === '41' ? 'não tributada' : 'diferimento'}) pela regra de operação da empresa: sem ICMS destacado.`);
    for (const item of input.items) out.set(item.itemId, { xml: { [group]: { CST: cst } }, lines: [] });
    return out;
  }
  const match: TaxRuleMatch = { regime: profile.regime, ufOrigin: establishment.uf, ufDestination: consumer.uf, operationId: operation.id };
  if (operation.cfopInternal) match.cfop = operation.cfopInternal;
  const operationRef: RuleRef = { id: `operacao:${operation.id}`, version: operation.version };
  const rate = await resolveIcmsRate(resolve, {
    itemId: input.items[0]!.itemId, factDate, knownAt, ufOrigin: establishment.uf, ufDestination: consumer.uf, match, goodsOrigin: 'servico',
    operationRate: { ratePpm: operation.icms.ratePpm, baseReductionPpm: operation.icms.baseReductionPpm, ref: operationRef },
  }, log);
  if (!rate) return null;
  const reduction = operation.icms.baseReductionPpm > 0 ? operation.icms.baseReductionPpm : rate.baseReductionPpm;
  const ruleIds = [`${rate.ref.id}@v${rate.ref.version}`];
  if (group === 'ICMS00' && reduction > 0) {
    log.gap('TAX_SETUP_MISSING', null, 'icms', 'CST 00 não tem redução de base, mas a regra traz redução. Use o CST 20 ou tire a redução.', ruleIds);
    return null;
  }
  if (group === 'ICMS20' && reduction === 0) {
    log.gap('TAX_SETUP_MISSING', null, 'icms', 'CST 20 pede o percentual de redução da base (pRedBC). Informe na regra de operação ou na regra do ICMS.', ruleIds);
    return null;
  }
  if (!fitsTwoDecimals(rate.ratePpm) || !fitsTwoDecimals(reduction)) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', `A alíquota (${rate.ratePpm} ppm) ou a redução (${reduction} ppm) tem mais de 2 casas decimais e não cabe no `
      + `leiaute (percentual 3,2 — ${LAYOUT[model]}). Corrija a regra.`, ruleIds);
    return null;
  }
  log.use(rate.ref);
  for (const item of input.items) {
    const base = reduction > 0 ? reduceBase(item.valueCents, reduction) : item.valueCents;
    const amount = taxOf(base, rate.ratePpm);
    const values = group === 'ICMS20'
      ? { CST: cst, pRedBC_ppm: reduction, vBC_cents: base, pICMS_ppm: rate.ratePpm, vICMS_cents: amount }
      : { CST: cst, vBC_cents: base, pICMS_ppm: rate.ratePpm, vICMS_cents: amount };
    out.set(item.itemId, {
      xml: { [group]: values },
      lines: [line('icms', rate.ref, { cst, baseCents: base, ratePpm: rate.ratePpm, amountCents: amount, ...(reduction > 0 ? { detail: { baseReductionPpm: reduction } } : {}) })],
    });
  }
  if (group === 'ICMS90') warnings.push('CST 90 (outros): benefício ou crédito outorgado não é calculado pelo DZ23; confira com o contador.');
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * PIS/COFINS
 * ---------------------------------------------------------------------------------------------- */

interface PisCofinsPart {
  pis: Record<string, unknown> | null;
  cofins: Record<string, unknown> | null;
  lines: ItemTaxLine[];
}

async function calculatePisCofins(input: UtilityTaxInput, deps: UtilityTaxDependencies, log: CalculationLog,
  icms: ReadonlyMap<string, IcmsPart> | null): Promise<{ parts: Map<string, PisCofinsPart>; ended: boolean }> {
  const { establishment, operation, factDate, knownAt } = input;
  const out = new Map<string, PisCofinsPart>();
  const none = (over = false) => { for (const item of input.items) out.set(item.itemId, { pis: null, cofins: null, lines: [] }); return { parts: out, ended: over }; };
  const profile = establishment.profile;
  if (!pisCofinsHighlighted(profile)) return none();
  // LC 214, art. 542: extintos na data do fato, sem grupo e sem exigir CST (mesma regra da NF-e).
  const ended = await endedPisCofins(deps.resolve, { factDate, knownAt, ufOrigin: establishment.uf, regime: profile.regime }, log);
  if (ended) {
    ended.forEach((ref) => log.use(ref));
    return none(true);
  }
  const cst = operation.pisCofins.cst;
  if (!cst) {
    log.gap('TAX_SETUP_MISSING', null, 'pis', `A regra de operação "${operation.name}" não diz o CST do PIS/COFINS. O contador completa a regra.`);
    return none();
  }
  if (!PIS_COFINS_TAXED_CSTS.includes(cst) && !UTILITY_PIS_COFINS_UNTAXED_CSTS.includes(cst)) {
    log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'pis', `O CST ${cst} do PIS/COFINS não existe no leiaute da ${MODEL_LABEL[input.model]} calculado pelo DZ23 `
      + '(só 01, 02, 06, 07, 08 e 09). Corrija a regra de operação.');
    return none();
  }
  if (!await checkCode(deps.codes, 'cst_pis_cofins', cst, factDate, log, null, 'pis')) return none();
  if (!PIS_COFINS_TAXED_CSTS.includes(cst)) {
    for (const item of input.items) {
      out.set(item.itemId, { pis: { CST: cst, vBC_cents: 0, pPIS_ppm: 0, vPIS_cents: 0 }, cofins: { CST: cst, vBC_cents: 0, pCOFINS_ppm: 0, vCOFINS_cents: 0 }, lines: [] });
    }
    return { parts: out, ended: false };
  }
  const match: TaxRuleMatch = { regime: profile.regime, ufOrigin: establishment.uf, operationId: operation.id };
  const rates: Partial<Record<'pis' | 'cofins', { ratePpm: number; ref: RuleRef }>> = {};
  for (const taxKind of ['pis', 'cofins'] as const) {
    const rate = await resolvePisCofinsRate(deps.resolve, { itemId: input.items[0]!.itemId, taxKind, factDate, knownAt, ufOrigin: establishment.uf, match, profile }, log);
    if (rate) rates[taxKind] = { ratePpm: rate.ratePpm, ref: log.use(rate.ref) };
  }
  if (!rates.pis || !rates.cofins) return none();
  for (const item of input.items) {
    const base = pisCofinsBaseCents(item.valueCents, icms?.get(item.itemId)?.lines ?? []);
    const pis = pisCofinsAmount(base, rates.pis.ratePpm);
    const cofins = pisCofinsAmount(base, rates.cofins.ratePpm);
    out.set(item.itemId, {
      pis: { CST: cst, vBC_cents: base, pPIS_ppm: rates.pis.ratePpm, vPIS_cents: pis },
      cofins: { CST: cst, vBC_cents: base, pCOFINS_ppm: rates.cofins.ratePpm, vCOFINS_cents: cofins },
      lines: [
        line('pis', rates.pis.ref, { cst, baseCents: base, ratePpm: rates.pis.ratePpm, amountCents: pis }),
        line('cofins', rates.cofins.ref, { cst, baseCents: base, ratePpm: rates.cofins.ratePpm, amountCents: cofins }),
      ],
    });
  }
  return { parts: out, ended: false };
}

/* ------------------------------------------------------------------------------------------------
 * IBS/CBS
 * ---------------------------------------------------------------------------------------------- */

const DATE_LABEL = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

async function referenceEntry(codes: FiscalCodeLookup, type: 'cclasstrib' | 'cst_ibscbs', code: string, date: string, log: CalculationLog): Promise<ReferenceEntry | null> {
  const label = type === 'cclasstrib' ? 'cClassTrib' : 'CST do IBS/CBS';
  const status = await codes(type, code, date);
  if (status.status === 'valid') {
    return { code, validFrom: status.validFrom, validTo: status.validTo, attributes: status.attributes as ReferenceEntry['attributes'],
      parentCode: type === 'cclasstrib' ? code.slice(0, 3) : null };
  }
  if (status.status === 'not_valid_on') return log.gap('FISCAL_CODE_NOT_VALID_ON', null, null, `A ${label} ${code} não vale em ${DATE_LABEL(date)}. Troque pelo código vigente.`);
  if (status.status === 'not_found') return log.gap('FISCAL_CODE_NOT_FOUND', null, null, `A ${label} ${code} não existe na tabela oficial. Confira a regra de operação.`);
  return log.gap('FISCAL_CODE_TABLE_MISSING', null, null, `A tabela oficial de ${label} não foi carregada. Carregue as tabelas fiscais.`);
}

const reductionGroup = (entry: ReformTaxLine | undefined) => (entry && entry.rateReductionPpm > 0
  ? { gRed: { pRedAliq_ppm: entry.rateReductionPpm, pAliqEfet_ppm: entry.ratePpm } } : {});

/** Grupo `IBSCBS` em tag + unidade (NT NFCom 2025.001 RTC / NT NFGas 2026.002 RTC: mesmo TCIBS da NF-e). */
export function utilityIbsCbsXml(cst: string, cclasstrib: string, baseCents: number, lines: readonly ReformTaxLine[]): Record<string, unknown> {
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

interface IbsCbsPart {
  baseCents: number;
  xml: Record<string, unknown> | null;
  lines: ReformTaxLine[];
  notes: string[];
}

interface ResolvedReformRule {
  kind: IbsCbsTaxKind;
  rule: TaxRule;
  effect: ReformRuleEffect;
}

async function calculateIbsCbs(input: UtilityTaxInput, deps: UtilityTaxDependencies, excluded: (itemId: string) => { icms: number; pis: number; cofins: number },
  log: CalculationLog): Promise<{ parts: Map<string, IbsCbsPart>; rules: RuleRef[]; reformEffect: boolean }> {
  const { establishment, consumer, operation, factDate, knownAt, model } = input;
  const profile = establishment.profile;
  const parts = new Map<string, IbsCbsPart>();
  const used = new Map<string, RuleRef>();
  if (operation.purpose !== 'normal') {
    log.gap('TAX_CALCULATION_UNSUPPORTED', null, null, `${MODEL_LABEL[model]} de finalidade ${operation.purpose}: o cálculo automático cobre só a nota normal do ciclo.`);
    return { parts, rules: [], reformEffect: false };
  }
  const reformGaps: ReformGap[] = [];
  const code = operation.ibsCbs.cclasstrib;
  let classification: IbsCbsItemInput['classification'] = null;
  if (code !== null) {
    if (operation.ibsCbs.cstIbsCbs !== null && operation.ibsCbs.cstIbsCbs !== code.slice(0, 3)) {
      log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação diz o CST ${operation.ibsCbs.cstIbsCbs} do IBS/CBS, mas a cClassTrib ${code} é do CST ${code.slice(0, 3)}. Corrija a regra.`);
    } else {
      const cclasstrib = await referenceEntry(deps.codes, 'cclasstrib', code, factDate, log);
      const cst = cclasstrib ? await referenceEntry(deps.codes, 'cst_ibscbs', code.slice(0, 3), factDate, log) : null;
      if (cclasstrib && cst) classification = { cst, cclasstrib };
    }
  }
  const match: TaxRuleMatch = { regime: profile.regime, ufOrigin: establishment.uf, ufDestination: consumer.uf, operationId: operation.id };
  if (operation.cfopInternal) match.cfop = operation.cfopInternal;
  if (code) match.cclasstrib = code;

  // As regras valem para a nota (mesma data, mesmo local): uma consulta por tributo.
  const resolved: ResolvedReformRule[] = [];
  const failed: ReformGap[] = [];
  const firstId = input.items[0]!.itemId;
  for (const kind of IBS_CBS_TAX_KINDS) {
    const query: TaxRuleQuery = { taxKind: kind, factDate, knownAt, match: { ...match } };
    if (kind === 'ibs_uf') query.jurisdiction = { uf: consumer.uf };
    if (kind === 'ibs_mun') query.jurisdiction = { uf: consumer.uf, cityIbge: consumer.cityIbge };
    const outcome = outcomeForRegime(await deps.resolve(query), profile.ibsCbsRegime);
    if (!outcome.ok) {
      failed.push(gapOf(outcome, firstId));
      continue;
    }
    const checked = checkedRule(outcome.rule, firstId, failed);
    if (checked) resolved.push({ kind, ...checked });
  }
  const notes: string[] = [];
  const withRate = resolved.filter((entry) => entry.rule.ratePpm !== null);
  for (const entry of resolved.filter((candidate) => candidate.rule.ratePpm === null)) {
    used.set(ruleRef(entry.rule), { id: entry.rule.id, version: entry.rule.version });
    notes.push(`${taxKindLabel(entry.kind)} não se aplica (${entry.rule.source.act}${entry.rule.source.article ? `, ${entry.rule.source.article}` : ''}).`);
  }
  const classified = failed.length === 0 && withRate.length === 0
    ? null
    : classifyIbsCbsItem({ itemId: firstId, classification }, INDICATOR[model], factDate, reformGaps);
  if ((failed.length > 0 || withRate.length > 0) && code === null && classification === null) {
    reformGaps.push({ itemId: null, taxKind: null, code: 'REFORM_CLASSIFICATION_REQUIRED',
      missing: `Informe o CST e a cClassTrib do IBS/CBS na regra de operação "${operation.name}" (tabela oficial, indicador ${INDICATOR[model].key}).` });
  }
  for (const item of input.items) {
    const parts3 = excluded(item.itemId);
    const baseCents = baseOf({ valueCents: item.valueCents, freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0,
      excludedTaxesCents: { icms: parts3.icms, pis: parts3.pis, cofins: parts3.cofins } }, `Item ${item.itemId}`);
    if (failed.length === 0 && withRate.length === 0) {
      parts.set(item.itemId, { baseCents, xml: null, lines: [], notes });
      continue;
    }
    if (classified?.kind === 'sem_destaque') {
      parts.set(item.itemId, { baseCents, xml: { CST: classified.cst, cClassTrib: classified.cclasstrib }, lines: [],
        notes: [...notes, `CST ${classified.cst}: sem destaque de IBS e CBS.`] });
      continue;
    }
    if (failed.length > 0 || !classified) continue;
    const lines: ReformTaxLine[] = [];
    const itemNotes = [...notes];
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
      if (entry.effect.provisional) itemNotes.push(`${taxKindLabel(entry.kind)}: regra provisória (${entry.rule.source.act}).`);
    }
    if (lines.some((entry) => entry.informative)) itemNotes.push('Destaque informativo: o recolhimento é dispensado para quem cumpre as obrigações acessórias (regra do período).');
    parts.set(item.itemId, { baseCents, xml: utilityIbsCbsXml(classified.cst, classified.cclasstrib, baseCents, lines), lines, notes: itemNotes });
  }
  reformGaps.push(...failed);
  const seen = new Set<string>();
  for (const gap of reformGaps.map(fromReform)) {
    const key = `${gap.code}|${gap.message.replace(/^(Item|Parte) [^:]+: /u, '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    log.gaps.push(gap);
  }
  return { parts, rules: [...used.values()], reformEffect: resolved.some((entry) => usesReformEngine(entry.rule)) };
}

/* ------------------------------------------------------------------------------------------------
 * Cálculo
 * ---------------------------------------------------------------------------------------------- */

/**
 * ICMS, PIS, COFINS e IBS/CBS por item da NFCom ou da NFGas. Lança `UtilityTaxInputError` (400) para insumo malformado;
 * recusa com todas as lacunas (`{ ok: false, gaps }`) quando falta regra, fonte ou configuração. `extraGaps` junta as
 * lacunas do modelo (ex.: FUST/FUNTTEL e cClass da NFCom) à mesma recusa.
 */
export async function calculateUtilityTaxes(input: UtilityTaxInput, dependencies: UtilityTaxDependencies, extraGaps: readonly TaxGap[] = []): Promise<UtilityTaxOutcome> {
  validate(input);
  if (!dependencies || typeof dependencies.resolve !== 'function' || typeof dependencies.codes !== 'function') {
    throw new UtilityTaxInputError('o cálculo precisa do resolvedor de regras e da consulta de códigos fiscais.');
  }
  const { operation, factDate, model } = input;
  const log = new CalculationLog();
  const warnings: string[] = [];
  if (operation.documentType !== model) {
    log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" é de ${operation.documentType}; o documento é ${model}. `
      + `Use a regra "${model === 'nfcom' ? 'Serviço de comunicação' : 'Fornecimento de gás'}".`);
  }
  if (!(operation.validFrom <= factDate && (operation.validTo === null || factDate < operation.validTo))) {
    log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" não vale na data do fato. Use a versão vigente.`);
  }
  const profile = input.establishment.profile;
  if (!(profile.validFrom <= factDate && (profile.validTo === null || factDate < profile.validTo))) {
    log.gap('TAX_SETUP_MISSING', null, null, 'O perfil fiscal informado não vale na data do fato. Recarregue o perfil da data.');
  }
  if (log.gaps.length > 0) return { ok: false, gaps: [...log.gaps, ...extraGaps] };
  if (!operation.validatedBy) warnings.push(`A regra de operação "${operation.name}" ainda não foi validada pelo contador (PEND-31).`);

  const icms = await calculateIcms(input, dependencies.resolve, log, warnings);
  const { parts: pisCofins, ended } = await calculatePisCofins(input, dependencies, log, icms);
  const charged = (lines: readonly ItemTaxLine[], kind: string) => lines.filter((entry) => entry.taxKind === kind && !entry.informative)
    .reduce((sum, entry) => sum + entry.amountCents, 0);
  const excluded = (itemId: string) => {
    const icmsLines = icms?.get(itemId)?.lines ?? [];
    const pisLines = pisCofins.get(itemId)?.lines ?? [];
    return { icms: charged(icmsLines, 'icms'), pis: charged(pisLines, 'pis'), cofins: charged(pisLines, 'cofins') };
  };
  // Mesmo com o ICMS recusado, o IBS/CBS roda para juntar TODAS as lacunas (o valor não é usado se houver lacuna).
  const reform = await calculateIbsCbs(input, dependencies, excluded, log);
  for (const item of input.items) {
    const chargedCents = (reform.parts.get(item.itemId)?.lines ?? []).filter((entry) => !entry.informative).reduce((sum, entry) => sum + entry.amountCents, 0);
    refuseImmuneCharge({ itemId: item.itemId, chargedCents, regime: profile.regime, ufDestination: input.consumer.uf, service: true }, log);
    await refuseOnTopInIcmsBase(dependencies.resolve, { itemId: item.itemId, factDate, knownAt: input.knownAt, ufOrigin: input.establishment.uf, ufDestination: input.consumer.uf,
      lines: [...icms?.get(item.itemId)?.lines ?? [], ...reform.parts.get(item.itemId)?.lines ?? []] }, log);
  }
  const gaps = [...log.gaps, ...extraGaps];
  if (gaps.length > 0 || !icms) return { ok: false, gaps: gaps.length > 0 ? gaps : [{ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: 'icms', message: 'ICMS não calculado.' }] };

  const items: UtilityItemTaxes[] = input.items.map((item) => {
    const icmsPart = icms.get(item.itemId)!;
    const pisPart = pisCofins.get(item.itemId) ?? { pis: null, cofins: null, lines: [] };
    const reformPart = reform.parts.get(item.itemId) ?? { baseCents: 0, xml: null, lines: [], notes: [] };
    for (const note of reformPart.notes) if (!warnings.includes(note)) warnings.push(note);
    return {
      itemId: item.itemId,
      baseCents: reformPart.baseCents,
      icms: icmsPart.xml,
      pis: pisPart.pis,
      cofins: pisPart.cofins,
      ibsCbs: reformPart.xml,
      reformLines: reformPart.lines,
      lines: [...icmsPart.lines, ...pisPart.lines, ...reformPart.lines.map((entry): ItemTaxLine => ({
        taxKind: entry.taxKind, cst: entry.cst, baseCents: entry.baseCents, ratePpm: entry.ratePpm, amountCents: entry.amountCents, ruleId: entry.ruleId,
        ruleVersion: entry.ruleVersion, informative: entry.informative, withheld: false,
      }))],
    };
  });
  const rules = [...log.usedRules(), ...reform.rules].filter((ref, index, all) => all.findIndex((other) => other.id === ref.id && other.version === ref.version) === index)
    .sort((a, b) => (a.id === b.id ? a.version - b.version : a.id < b.id ? -1 : 1));
  return {
    ok: true,
    items,
    cfop: operation.cfopInternal,
    rules,
    warnings: [...log.warnings, ...warnings],
    engineVersion: ended || reform.reformEffect || chargedReformCents(items) > 0 ? FISCAL_ENGINE_VERSION_REFORM : FISCAL_ENGINE_VERSION,
    roundingRule: FISCAL_ROUNDING_RULE,
  };
}

/** Soma de um tributo nas linhas cobradas (não informativas) de todos os itens. */
export function chargedReformCents(items: readonly UtilityItemTaxes[]): number {
  return items.flatMap((item) => item.reformLines).filter((entry) => !entry.informative).reduce((sum, entry) => sum + entry.amountCents, 0);
}

/** `total/IBSCBSTot` (mesmo grupo na NFCom e na NFGas) ou `null` quando nenhum item leva o grupo com valor. */
export function utilityIbsCbsTotals(items: readonly UtilityItemTaxes[]): Record<string, unknown> | null {
  const withGroup = items.filter((item) => item.ibsCbs !== null && item.reformLines.length > 0);
  if (withGroup.length === 0) return null;
  const sum = (kind: IbsCbsTaxKind) => items.flatMap((item) => item.reformLines).filter((entry) => entry.taxKind === kind).reduce((total, entry) => total + entry.amountCents, 0);
  const ibsUf = sum('ibs_uf');
  const ibsMun = sum('ibs_mun');
  return {
    vBCIBSCBS_cents: withGroup.reduce((total, item) => total + item.baseCents, 0),
    gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: ibsUf }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: ibsMun }, vIBS_cents: ibsUf + ibsMun },
    gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: sum('cbs') },
  };
}
