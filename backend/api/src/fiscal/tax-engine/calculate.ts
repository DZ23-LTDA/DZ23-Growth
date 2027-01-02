/**
 * F4-C3: cálculo do regime atual (ICMS próprio, redução, ST, DIFAL/FCP; IPI; PIS/COFINS; ISS; retenções), item a item.
 *
 * Ordem por item (ADR-0004 §2.5): valor do item → desconto do item → rateio do cabeçalho → IPI → base do ICMS (com o IPI
 * quando integra) → redução → ICMS → ST → DIFAL/FCP → PIS/COFINS (base sem o ICMS destacado); na NFS-e, ISS e PIS/COFINS; retenções no fim (a
 * dispensa olha o total da nota). Cada imposto arredonda por item (NBR 5891) e o total é a soma dos itens.
 *
 * Puro e sem relógio: `factDate`/`knownAt` vêm do insumo; regras e códigos vêm das dependências. Qualquer lacuna (regra
 * ausente, pendente de fonte, código fora de vigência, caso não suportado) é juntada e o cálculo recusa no fim com a
 * lista inteira (`TaxCalculationError`, 422) — nunca um valor inventado.
 */

import { cfopScope, expectedCfopScope, normalizeCfop } from '../../../../shared/src/fiscal-codes-ext.js';
import { taxOf } from '../../../../shared/src/fiscal-math.js';
import { MoneyError } from '../../../../shared/src/money.js';
import { isUf } from '../../../../shared/src/state-registration.js';
import { SIMPLES_REGIMES } from '../profile/fiscal-profile.types.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { cenqCstConflict } from '../../../../shared/src/ipi-cenq.js';
import { TAX_KINDS } from '../tax-rules/tax-rule.types.js';
import { allocateHeader, itemGrossCents } from './allocation.js';
import {
  FISCAL_ENGINE_VERSION,
  FISCAL_ENGINE_VERSION_REFORM,
  FISCAL_ROUNDING_RULE,
  ORIGINAL_NOTE_RULE_PREFIX,
  TaxCalculationError,
} from './calculation.types.js';
import { difalAmount, difalApplies, difalReductionUnsupported, resolveDifalRule, resolveFcpRule } from './difal.js';
import { CSOSN_BEHAVIOR, ICMS_CST_BEHAVIOR, ICMS_MONOPHASE_CSTS, MEI_RETURN_CFOPS, icmsBaseCents, icmsOwn, ipiIntegratesIcmsBase, resolveIcmsRate } from './icms.js';
import { icmsSt, resolveIcmsStRule } from './icms-st.js';
import { chargedOnTopCents, onTopInIcmsBase } from './icms-base.js';
import { refuseImmuneCharge } from './ibs-cbs.js';
import { originalIcmsConflict } from './original-taxes.js';
import { IPI_TAXED_CSTS, IPI_UNTAXED_CSTS, ipiAmount, resolveIpiRate } from './ipi.js';
import { issAmount, resolveIssRate } from './iss.js';
import { PIS_COFINS_BASE_REVIEW, PIS_COFINS_ENDED, PIS_COFINS_OTHER_CSTS, PIS_COFINS_TAXED_CSTS, PIS_COFINS_UNTAXED_CSTS, endedPisCofins, pisCofinsAmount, pisCofinsBaseCents, pisCofinsHighlighted, resolvePisCofinsRate } from './pis-cofins.js';
import { CalculationLog, checkCode, itemLabel, line } from './rule-lookup.js';
import { computeWithholdings } from './withholdings.js';
import { taxKindLabel } from '../tax-rules/tax-rule.resolver.js';

import type { CfopScope } from '../../../../shared/src/fiscal-codes-ext.js';
import type { OperationRule } from '../profile/fiscal-profile.types.js';
import type { TaxKind, TaxRuleMatch } from '../tax-rules/tax-rule.types.js';
import type {
  ItemTaxLine,
  OriginalTaxLine,
  TaxCalculationInput,
  TaxCalculationItemResult,
  TaxCalculationResult,
  TaxDocumentType,
  TaxEngineDependencies,
  TaxTotals,
} from './calculation.types.js';
import type { IcmsRate } from './icms.js';
import type { RuleRef } from './rule-lookup.js';

/* ------------------------------------------------------------------------------------------------
 * Conferência do insumo (forma; o conteúdo fiscal vira lacuna, não erro de forma)
 * ---------------------------------------------------------------------------------------------- */

const ENDED_WITH_CBS: ReadonlySet<TaxKind> = new Set(['pis', 'cofins', 'pis_retido', 'cofins_retido']);
const FEDERAL_WITHHOLDINGS: ReadonlySet<TaxKind> = new Set(['pis_retido', 'cofins_retido', 'csll', 'irrf', 'inss']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const IBGE = /^[0-9]{7}$/u;
const MAX_ITEMS = 990;

const invalid = (detail: string) => new TaxCalculationError('TAX_CALCULATION_INPUT_INVALID', [], detail);
const ADJUSTABLE: ReadonlySet<string> = new Set(['cbs', 'ibs_uf', 'ibs_mun']);
const isCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const optionalCode = (value: unknown, pattern: RegExp) => value === null || (typeof value === 'string' && pattern.test(value));

function validateInput(input: TaxCalculationInput): void {
  if (!input || typeof input !== 'object') throw invalid('insumo ausente.');
  if (!['nfe', 'nfce', 'nfse'].includes(input.documentType)) throw invalid('modelo (documentType) deve ser nfe, nfce ou nfse.');
  if (!isCalendarDate(input.factDate)) throw invalid('data do fato gerador (factDate) deve ser AAAA-MM-DD.');
  if (!(input.knownAt instanceof Date) || Number.isNaN(input.knownAt.getTime())) throw invalid('instante de conhecimento (knownAt) inválido.');
  const { emitter, recipient, header, operation } = input;
  if (!emitter || !UUID.test(emitter.establishmentId ?? '') || !isUf(emitter.uf) || !IBGE.test(emitter.cityIbge ?? '')) {
    throw invalid('emitente precisa de estabelecimento (uuid), UF e município IBGE de 7 dígitos.');
  }
  if (!emitter.profile || emitter.profile.establishmentId?.toLowerCase() !== emitter.establishmentId.toLowerCase()) {
    throw invalid('o perfil fiscal informado não é do estabelecimento emitente.');
  }
  if (!recipient || (recipient.uf !== 'EX' && !isUf(recipient.uf)) || !['1', '2', '9'].includes(recipient.icmsTaxpayer)
    || typeof recipient.finalConsumer !== 'boolean' || !['pj', 'pf', 'exterior'].includes(recipient.kind)
    || !(recipient.cityIbge === null || IBGE.test(recipient.cityIbge))) {
    throw invalid('destinatário precisa de tipo, UF (ou EX), município IBGE ou nulo, contribuinte (1, 2 ou 9) e consumidor final.');
  }
  if ((recipient.kind === 'exterior') !== (recipient.uf === 'EX')) throw invalid('destinatário no exterior usa UF EX (e só ele).');
  if (!operation || typeof operation.id !== 'string' || !Number.isSafeInteger(operation.version) || operation.version < 1) {
    throw invalid('regra de operação ausente.');
  }
  if (!header || !isCents(header.freightCents) || !isCents(header.insuranceCents) || !isCents(header.otherCents) || !isCents(header.discountCents)) {
    throw invalid('frete, seguro, outras despesas e desconto do cabeçalho em centavos inteiros, sem sinal.');
  }
  if (header.serviceCityIbge !== undefined && !optionalCode(header.serviceCityIbge, IBGE)) throw invalid('município de incidência do ISS inválido.');
  if (input.documentType === 'nfse' && header.freightCents + header.insuranceCents + header.otherCents > 0) {
    throw invalid('NFS-e não tem frete, seguro nem outras despesas.');
  }
  if (header.withholding !== undefined) {
    const w = header.withholding;
    if (input.documentType !== 'nfse') throw invalid('retenções federais só na NFS-e.');
    if (!w || !['nenhuma', 'pj_privada', 'orgao_federal'].includes(w.federal) || typeof w.irrf !== 'boolean' || typeof w.inss !== 'boolean') {
      throw invalid('retenções: federal (nenhuma, pj_privada, orgao_federal), irrf e inss (verdadeiro/falso).');
    }
  }
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_ITEMS) throw invalid(`de 1 a ${MAX_ITEMS} itens.`);
  const ids = new Set<string>();
  for (const item of input.items) {
    if (!item || typeof item.itemId !== 'string' || item.itemId.trim() === '' || item.itemId.length > 100) throw invalid('item sem itemId.');
    if (ids.has(item.itemId)) throw invalid(`itemId repetido (${item.itemId}).`);
    ids.add(item.itemId);
    if (!isCents(item.unitCents) || !isCents(item.discountCents) || ![item.originalGrossCents, item.originalDiscountCents, item.originalOnTop?.ipi, item.originalOnTop?.icms_st].every((cents) => cents === undefined || isCents(cents))) throw invalid(`item ${item.itemId}: preço e desconto em centavos inteiros, sem sinal.`);
    if (!optionalCode(item.ncm, /^[0-9]{8}$/u) || !optionalCode(item.cest, /^[0-9]{7}$/u) || !optionalCode(item.nbs, /^[0-9]{9}$/u)
      || !optionalCode(item.lc116, /^[0-9]{4}$/u) || !optionalCode(item.cclasstrib, /^[0-9]{6}$/u) || !optionalCode(item.indOp, /^[0-9]{6}$/u)) {
      throw invalid(`item ${item.itemId}: NCM, CEST, NBS, LC 116, cClassTrib ou indOp fora do formato canônico.`);
    }
    if (item.origin !== null && !(Number.isSafeInteger(item.origin) && item.origin >= 0 && item.origin <= 8)) throw invalid(`item ${item.itemId}: origem 0 a 8.`);
    if ((item.composedPrice === undefined) !== (input.items[0]!.composedPrice === undefined)) throw invalid('a composição do preço vale para todos os itens ou para nenhum.');
    if (item.composedPrice) {
      const { adjusted, ...parts } = item.composedPrice;
      if (!Object.values(parts).every(isCents) || new Set(adjusted).size !== adjusted.length || !adjusted.every((kind) => ADJUSTABLE.has(kind))) {
        throw invalid(`item ${item.itemId}: composição do preço em centavos inteiros, sem sinal, e no máximo 1 centavo em cada tributo.`);
      }
      if (adjusted.length > 0 && (item.originalIbsCbs !== undefined || item.originalTaxes !== undefined)) throw invalid(`item ${item.itemId}: devolução e complementar copiam a nota original, sem acertar centavo.`);
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

function operationDocument(type: OperationRule['documentType']): TaxDocumentType | null {
  if (type === 'nfe' || type === 'nfce') return type;
  if (type === 'nfse' || type === 'nfse_nacional') return 'nfse';
  return null;
}

const ST_BEFORE_WARNING = 'ICMS cobrado anteriormente por substituição tributária: sem ICMS nesta nota (informe os dados da ST retida, se o contador pedir).';

const validOn = (record: { validFrom: string; validTo: string | null }, factDate: string) =>
  record.validFrom <= factDate && (record.validTo === null || factDate < record.validTo);

/** Centavos de arredondamento que a base, o ICMS próprio e o IPI de uma parte podem somar no valor dela. */
export const RETURN_ROUNDING_CENTS = 5;

/** R-R27-B6-05: a parte do tributo da nota original, quando só o arredondamento a separa do valor recalculado; senão, o recalculado. */
const originalShare = (partCents: number | undefined, recalculatedCents: number) =>
  partCents !== undefined && Math.abs(partCents - recalculatedCents) <= RETURN_ROUNDING_CENTS ? partCents : recalculatedCents;

/** Desconto da linha: o do preço composto, quando há; senão o combinado. */
const discountOf = (item: TaxCalculationInput['items'][number]) => item.composedPrice?.discountCents ?? item.discountCents;

function buildMatch(input: TaxCalculationInput, item: TaxCalculationInput['items'][number], cfop: string | null, lc116: string | null): TaxRuleMatch {
  const match: TaxRuleMatch = {
    operationId: input.operation.id,
    regime: input.emitter.profile.regime,
    ufOrigin: input.emitter.uf,
    ufDestination: input.recipient.uf,
    recipientIcmsTaxpayer: input.recipient.icmsTaxpayer,
    finalConsumer: input.recipient.finalConsumer,
    documentType: input.documentType,
  };
  if (item.ncm) match.ncmPrefix = item.ncm;
  if (item.cest) match.cest = item.cest;
  if (item.nbs) match.nbs = item.nbs;
  if (lc116) match.lc116 = lc116;
  if (item.cclasstrib) match.cclasstrib = item.cclasstrib;
  if (cfop) match.cfop = cfop;
  return match;
}

function emptyTotals(): TaxTotals {
  const totals = Object.fromEntries(TAX_KINDS.map((kind) => [kind, { baseCents: 0, amountCents: 0 }])) as Record<TaxKind, { baseCents: number; amountCents: number }>;
  return { ...totals, productsCents: 0, documentCents: 0, withheldCents: 0, expectedNetCents: 0 };
}

/* ------------------------------------------------------------------------------------------------
 * Cálculo
 * ---------------------------------------------------------------------------------------------- */

/**
 * Calcula os impostos do regime atual (e das extensões, se houver). Lança `TaxCalculationError`:
 * `TAX_CALCULATION_INPUT_INVALID` (400) para insumo fora da forma; `TAX_CALCULATION_GAPS` (422) com todas as lacunas.
 */
export async function calculateTaxes(input: TaxCalculationInput, dependencies: TaxEngineDependencies): Promise<TaxCalculationResult> {
  validateInput(input);
  if (!dependencies || typeof dependencies.resolve !== 'function' || typeof dependencies.codes !== 'function') {
    throw invalid('o motor precisa do resolvedor de regras e da consulta de códigos fiscais.');
  }
  // CBS e IBS na base do ICMS (R-27-15): o ICMS depende da CBS e do IBS, que depois tiram o ICMS da base. Começa com zero e repete com o
  // valor que saiu, item a item, até não mudar. Cada volta muda o ICMS em cerca de 2 % da anterior: fecha em poucas. Sem inclusão, a
  // primeira conta é a resposta (é o caso de todo cálculo de 2026).
  let included = input.items.map(() => 0);
  const tried = included.map((value) => new Set([value]));
  for (;;) {
    const pass = await calculateOnce(input, dependencies, included);
    const next = pass.onTopInBase.map((value, index) => {
      const current = included[index]!;
      // O arredondamento pode deixar dois valores vizinhos se alternando, sem ponto que feche. Fica o maior: a base nunca sai menor que o devido.
      return value === current || !tried[index]!.has(value) ? value : Math.max(value, current);
    });
    if (next.every((value, index) => value === included[index])) return pass.result;
    next.forEach((value, index) => tried[index]!.add(value));
    included = next;
  }
}

/** Uma volta do cálculo. `included`: CBS e IBS que entram na base do ICMS de cada item. Devolve quanto deveria ter entrado. */
async function calculateOnce(input: TaxCalculationInput, dependencies: TaxEngineDependencies, included: readonly number[]):
  Promise<{ result: TaxCalculationResult; onTopInBase: number[] }> {
  const { resolve, codes } = dependencies;
  const { factDate, knownAt, emitter, recipient, operation, header } = input;
  const profile = emitter.profile;
  const log = new CalculationLog();
  const ufOrigin = emitter.uf;
  const ufDestination = recipient.uf;
  const goods = input.documentType !== 'nfse';
  const simples = profile.crt === '1' || profile.crt === '4';
  const operationRef: RuleRef = { id: `operacao:${operation.id}`, version: operation.version };

  // --- Perfil e regra de operação na data do fato --------------------------------------------------------------
  if (operationDocument(operation.documentType) !== input.documentType) {
    log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" é de ${operation.documentType}; a nota é ${input.documentType}. Escolha a regra certa.`);
  }
  if (operation.purpose !== input.purpose) {
    log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" é de finalidade ${operation.purpose}; a nota é ${input.purpose}.`);
  }
  if (!validOn(operation, factDate)) log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" não vale na data do fato. Use a versão vigente.`);
  if (!validOn(profile, factDate)) log.gap('TAX_SETUP_MISSING', null, null, 'O perfil fiscal informado não vale na data do fato. Recarregue o perfil da data.');
  if (log.gaps.length > 0) throw new TaxCalculationError('TAX_CALCULATION_GAPS', log.gaps);
  if (input.purpose === 'devolucao') {
    log.warnings.push(input.items.some((item) => item.originalTaxes)
      ? 'Devolução: o ICMS repete a base e a alíquota da nota original. Confira o CFOP e o CST e, se houver, o IPI e o ICMS-ST, que seguem a regra de hoje.'
      : 'Devolução: confira que alíquotas e CST são os da nota original (o cálculo usa as regras vigentes na data do fato).');
  }

  // --- CFOP (NF-e/NFC-e) -----------------------------------------------------------------------------------------
  let cfop: string | null = null;
  let scope: CfopScope | null = null;
  if (goods) {
    scope = expectedCfopScope(ufOrigin, ufDestination);
    const raw = scope === 'interna' ? operation.cfopInternal : scope === 'interestadual' ? operation.cfopInterstate : operation.cfopExport;
    const scopeLabel = scope === 'interna' ? 'interna' : scope === 'interestadual' ? 'interestadual' : 'de exportação';
    cfop = raw ? normalizeCfop(raw) : null;
    if (!cfop) {
      log.gap('TAX_SETUP_MISSING', null, null, `A regra de operação "${operation.name}" não tem CFOP para operação ${scopeLabel}. O contador completa a regra.`);
    } else if (cfopScope(cfop) !== scope) {
      log.gap('TAX_SETUP_MISSING', null, null, `O CFOP ${cfop} da regra de operação não é de operação ${scopeLabel}.`);
    } else {
      await checkCode(codes, 'cfop', cfop, factDate, log, null);
    }
  }

  // --- CST/CSOSN da regra de operação ----------------------------------------------------------------------------
  type IcmsMode = { kind: 'normal'; cst: string; behavior: (typeof ICMS_CST_BEHAVIOR)[string] }
    | { kind: 'simples'; csosn: string; behavior: (typeof CSOSN_BEHAVIOR)[string] } | null;
  let icmsMode: IcmsMode = null;
  if (goods) {
    if (simples) {
      const csosn = operation.icms.csosn;
      if (!csosn) log.gap('TAX_SETUP_MISSING', null, 'icms', `A regra de operação "${operation.name}" não diz o CSOSN (Simples Nacional). O contador completa a regra.`);
      else if (csosn === '900' && profile.crt === '4' && input.purpose === 'devolucao' && cfop !== null && MEI_RETURN_CFOPS.includes(cfop)) {
        if (await checkCode(codes, 'csosn', csosn, factDate, log, null, 'icms')) icmsMode = { kind: 'simples', csosn, behavior: 'sem_icms' };
      } else if (!CSOSN_BEHAVIOR[csosn]) log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', `O DZ23 ainda não calcula o CSOSN ${csosn}. Fale com o contador.`);
      else if (await checkCode(codes, 'csosn', csosn, factDate, log, null, 'icms')) icmsMode = { kind: 'simples', csosn, behavior: CSOSN_BEHAVIOR[csosn]! };
    } else {
      const cst = operation.icms.cst;
      if (!cst) log.gap('TAX_SETUP_MISSING', null, 'icms', `A regra de operação "${operation.name}" não diz o CST do ICMS. O contador completa a regra.`);
      else if (ICMS_MONOPHASE_CSTS.includes(cst)) {
        log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', `CST ${cst} é de ICMS monofásico de combustível: a tabela desses CST não está nas fontes `
          + 'oficiais carregadas (PEND-48) e combustível fica fora do escopo do DZ23 por enquanto.');
      } else if (!ICMS_CST_BEHAVIOR[cst]) {
        log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', `O DZ23 ainda não calcula o CST ${cst} do ICMS (só 00, 10, 20, 40, 41, 50, 60 e 70). Fale com o contador.`);
      } else if (await checkCode(codes, 'cst_icms', cst, factDate, log, null, 'icms')) {
        icmsMode = { kind: 'normal', cst, behavior: ICMS_CST_BEHAVIOR[cst]! };
      }
    }
    const taxedBehaviors = ['tributada', 'tributada_st', 'reduzida', 'reduzida_st', 'credito', 'sem_credito', 'credito_st', 'sem_credito_st'];
    if (scope === 'exterior' && icmsMode && taxedBehaviors.includes(icmsMode.behavior)) {
      log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'icms', 'Exportação com ICMS tributado não é calculada (exportação usa CST sem ICMS, como 41). Confira a regra de operação.');
      icmsMode = null;
    }
  }
  const ipiCst = operation.ipi.cst;
  let ipiOn = goods && operation.ipi.useTipi;
  if (ipiOn && ipiCst !== null) {
    if (!IPI_TAXED_CSTS.includes(ipiCst) && !IPI_UNTAXED_CSTS.includes(ipiCst)) {
      log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'ipi', `O DZ23 ainda não calcula o CST ${ipiCst} do IPI (só 50, e 51 a 55 sem destaque).`);
      ipiOn = false;
    } else if (!await checkCode(codes, 'cst_ipi', ipiCst, factDate, log, null, 'ipi')) ipiOn = false;
    else if (IPI_UNTAXED_CSTS.includes(ipiCst)) ipiOn = false;
  }
  // ONB-T13: cEnq da regra de operação (MOC 7.0 Anexo I, O06): faixa do CST (O06-10, rejeição 388) e tabela `cenq` na data do fato.
  // Sem cEnq o cálculo segue (é campo do leiaute, não do imposto): o tradutor recusa a NF-e com IPI e diz onde completar.
  const ipiCEnq = goods ? operation.ipi.cEnq ?? null : null;
  let ipiLegalFramework: string | null = null;
  if (ipiCEnq !== null) {
    const conflict = cenqCstConflict(ipiCst, ipiCEnq);
    if (conflict) log.gap('TAX_SETUP_MISSING', null, 'ipi', `${conflict} Ajuste a regra de operação "${operation.name}".`);
    else if (await checkCode(codes, 'cenq', ipiCEnq, factDate, log, null, 'ipi')) ipiLegalFramework = ipiCEnq;
  }
  // R27-JAN: devolução e complementar que copiam da original são de depois da extinção do PIS e da COFINS.
  const copiesOriginal = input.items.some((item) => item.originalIbsCbs !== undefined);
  // Complementar: o imposto é o do fato da nota original (CTN, art. 144). Só muda a conta quando a extinção do PIS e da COFINS ficou no meio.
  const originalDate = input.purpose === 'complementar' ? dependencies.originalFactDate ?? null : null;
  const crossed = originalDate !== null && (copiesOriginal || await endedPisCofins(resolve, { factDate, knownAt, ufOrigin, regime: profile.regime }, null) !== null);
  const rateDate = crossed ? originalDate : factDate;
  let pisCofinsCst: string | null = null;
  let reformEffect = false;
  // Venda depois da extinção: sem PIS, sem COFINS e sem CST. A devolução e a complementar ainda levam o CST sem valor (R27-JAN).
  const ended = pisCofinsHighlighted(profile) ? await endedPisCofins(resolve, { factDate: rateDate, knownAt, ufOrigin, regime: profile.regime }, copiesOriginal ? null : log) : null;
  if (ended && !copiesOriginal) {
    ended.forEach((ref) => log.use(ref));
    reformEffect = true;
  } else if (pisCofinsHighlighted(profile)) {
    const cst = operation.pisCofins.cst;
    if (!cst) log.gap('TAX_SETUP_MISSING', null, 'pis', `A regra de operação "${operation.name}" não diz o CST do PIS/COFINS. O contador completa a regra.`);
    else if (!PIS_COFINS_TAXED_CSTS.includes(cst) && !PIS_COFINS_UNTAXED_CSTS.includes(cst) && !(copiesOriginal && PIS_COFINS_OTHER_CSTS.includes(cst))) {
      log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'pis', `O DZ23 ainda não calcula o CST ${cst} do PIS/COFINS (só 01, 02 e 04 a 09).`);
    } else if (await checkCode(codes, 'cst_pis_cofins', cst, factDate, log, null, 'pis')) pisCofinsCst = cst;
  }

  if (copiesOriginal && input.purpose === 'devolucao' && pisCofinsHighlighted(profile)) {
    log.warnings.push('O PIS e a COFINS da nota original não voltam nesta nota: eles acabaram. O crédito da devolução (LC 214, art. 379) é apurado pelo contador, fora da nota.');
  }

  if (crossed && !ended && pisCofinsHighlighted(profile)) {
    log.warnings.push('Complementar: o ICMS, o PIS e a COFINS seguem a data da nota original, quando o PIS e a COFINS ainda existiam. Confira o CST com o contador.');
  }

  // --- Valores e rateio ------------------------------------------------------------------------------------------
  let grosses: number[];
  try {
    grosses = input.items.map((item) => item.composedPrice?.productCents ?? item.originalGrossCents ?? itemGrossCents(item.unitCents, item.quantity));
  } catch (error) {
    if (error instanceof MoneyError) throw invalid('quantidade com até 4 casas decimais (ponto) e preço em centavos.');
    throw error;
  }
  input.items.forEach((item, index) => {
    if (grosses[index]! <= 0) throw invalid(`item ${item.itemId}: quantidade e preço precisam dar valor maior que zero.`);
    if (discountOf(item) > grosses[index]!) throw invalid(`item ${item.itemId}: desconto maior que o valor do item.`);
  });
  let allocation: ReturnType<typeof allocateHeader>;
  try {
    // Com o preço composto, a parte de cada linha no frete e nas despesas já veio da composição.
    allocation = input.items[0]!.composedPrice ? input.items.map(({ composedPrice }) => ({ freightCents: composedPrice!.freightCents,
      insuranceCents: composedPrice!.insuranceCents, otherCents: composedPrice!.otherCents, discountCents: 0 })) : allocateHeader(input.items.map((item, index) => ({ grossCents: grosses[index]!, discountCents: item.discountCents })), header);
  } catch (error) {
    if (error instanceof MoneyError) throw invalid('frete, seguro, outras despesas ou desconto do cabeçalho sem item com valor para ratear (todos os itens com 100% de desconto).');
    throw error;
  }

  // --- Itens -----------------------------------------------------------------------------------------------------
  const results: TaxCalculationItemResult[] = [];
  const contexts: Array<{ itemId: string; netCents: number; match: TaxRuleMatch }> = [];
  for (const [index, item] of input.items.entries()) {
    const allocated = allocation[index]!;
    const grossCents = grosses[index]!;
    const netCents = grossCents - discountOf(item) - allocated.discountCents;
    if (netCents < 0) throw invalid(`item ${item.itemId}: os descontos passam do valor do item.`);
    const lc116 = goods ? item.lc116 : (item.lc116 ?? operation.iss.lc116);
    const match = buildMatch(input, item, cfop, lc116);
    const lines: ItemTaxLine[] = [];
    const warnings: string[] = [];
    const id = item.itemId;
    const extras = allocated.freightCents + allocated.insuranceCents + allocated.otherCents;
    const original = item.originalTaxes;
    const copied = (taxKind: OriginalTaxLine['taxKind']) => original?.lines.find((entry) => entry.taxKind === taxKind);
    const copy = (entry: OriginalTaxLine | undefined, cst: string | null) => {
      if (entry) lines.push(line(entry.taxKind, log.use({ id: `${ORIGINAL_NOTE_RULE_PREFIX}${original!.accessKey}`, version: 1 }), { cst, baseCents: entry.baseCents,
        ratePpm: entry.ratePpm, amountCents: entry.amountCents, informative: entry.informative, ...(entry.detail ? { detail: { ...entry.detail } } : {}) }));
    };

    // Códigos do item na data do fato.
    if (goods) {
      if (!item.ncm) log.gap('TAX_SETUP_MISSING', id, null, `${itemLabel(id)}: produto sem NCM. Complete o cadastro do produto.`);
      else await checkCode(codes, 'ncm', item.ncm, factDate, log, id);
      if (item.cest) await checkCode(codes, 'cest', item.cest, factDate, log, id);
    } else {
      if (!lc116) log.gap('TAX_SETUP_MISSING', id, 'iss', `${itemLabel(id)}: serviço sem item da LC 116. Complete o cadastro do serviço ou a regra de operação.`);
      else await checkCode(codes, 'lc116', lc116, factDate, log, id, 'iss');
      if (item.nbs) await checkCode(codes, 'nbs', item.nbs, factDate, log, id);
    }

    if (goods) {
      // IPI
      let ipiCents = 0;
      if (ipiOn && item.ncm) {
        const ipi = await resolveIpiRate({ resolve, codes }, { itemId: id, ncm: item.ncm, factDate: rateDate, knownAt, ufOrigin, match }, log);
        if (ipi?.kind === 'nt') {
          log.use(ipi.ref);
          warnings.push(`NCM ${item.ncm} é "NT" na TIPI: IPI não tributado, sem destaque${ipiCst === '50' ? ' (confira o CST 50 da regra de operação)' : ''}.`);
        } else if (ipi) {
          const base = netCents + extras;
          ipiCents = originalShare(item.originalOnTop?.ipi, ipiAmount(base, ipi.ratePpm));
          lines.push(line('ipi', log.use(ipi.ref), { cst: ipiCst ?? '50', baseCents: base, ratePpm: ipi.ratePpm, amountCents: ipiCents,
            ...(ipiLegalFramework !== null ? { detail: { legalFrameworkCode: ipiLegalFramework } } : {}) }));
        }
      }

      // ICMS, ST, DIFAL e FCP
      if (icmsMode && scope !== 'exterior') {
        const base0 = icmsBaseCents({ netCents, freightCents: allocated.freightCents, insuranceCents: allocated.insuranceCents,
          otherCents: allocated.otherCents, ipiCents, includeIpi: ipiIntegratesIcmsBase(recipient) }) + included[index]!;
        const interstate = ufOrigin !== ufDestination;
        let ownRate: IcmsRate | null | undefined;
        const ownRateOnce = async (operationRate: boolean) => {
          if (ownRate === undefined) {
            ownRate = await resolveIcmsRate(resolve, { itemId: id, factDate: rateDate, knownAt, ufOrigin, ufDestination, match, goodsOrigin: item.origin,
              operationRate: operationRate ? { ratePpm: operation.icms.ratePpm, baseReductionPpm: operation.icms.baseReductionPpm, ref: operationRef } : null }, log);
          }
          return ownRate;
        };
        const behavior = icmsMode.behavior;
        const withSt = behavior === 'tributada_st' || behavior === 'reduzida_st' || behavior === 'credito_st' || behavior === 'sem_credito_st';
        let ownIcmsCents: number | null = null;
        let reducedBase = false;
        let difalOk = false;

        if (original !== undefined) {
          const code = icmsMode.kind === 'normal' ? icmsMode.cst : icmsMode.csosn;
          const conflict = originalIcmsConflict(original, behavior, code, id);
          if (conflict.gap) log.gap('TAX_SETUP_MISSING', id, 'icms', conflict.gap);
          if (conflict.warning) warnings.push(conflict.warning);
          if (behavior === 'st_anterior') warnings.push(ST_BEFORE_WARNING);
          const highlights = ['tributada', 'tributada_st', 'reduzida', 'reduzida_st'].includes(behavior);
          if (!conflict.gap && (highlights || behavior === 'credito' || behavior === 'credito_st')) copy(copied('icms'), code);
          if (highlights) {
            ownIcmsCents = copied('icms')?.amountCents ?? null;
            if (!copied('icms_difal')) copy(copied('fcp'), null);
          } else if (withSt) {
            const rate = await ownRateOnce(false);
            if (rate) {
              log.use(rate.ref);
              ownIcmsCents = taxOf(base0, rate.ratePpm);
            }
          }
        } else if (icmsMode.kind === 'normal' && ['tributada', 'tributada_st', 'reduzida', 'reduzida_st'].includes(behavior)) {
          const rate = await ownRateOnce(true);
          if (rate) {
            log.use(rate.ref);
            reducedBase = behavior === 'reduzida' || behavior === 'reduzida_st';
            const reduction = operation.icms.baseReductionPpm > 0 ? operation.icms.baseReductionPpm : rate.baseReductionPpm;
            if (reducedBase && reduction === 0) {
              log.gap('TAX_SETUP_MISSING', id, 'icms', `${itemLabel(id)}: CST ${icmsMode.cst} pede o percentual de redução da base. Informe na regra de operação ou na regra do ICMS.`);
            } else if (!reducedBase && reduction > 0) {
              log.gap('TAX_SETUP_MISSING', id, 'icms', `${itemLabel(id)}: CST ${icmsMode.cst} não tem redução de base, mas a regra traz redução. Use o CST 20 (ou 70) ou tire a redução.`);
            } else {
              const own = icmsOwn(base0, rate.ratePpm, reducedBase ? reduction : 0);
              ownIcmsCents = own.amountCents;
              lines.push(line('icms', rate.ref, { cst: icmsMode.cst, baseCents: own.baseCents, ratePpm: rate.ratePpm, amountCents: own.amountCents,
                ...(reducedBase ? { detail: { baseReductionPpm: reduction } } : {}) }));
              difalOk = true;
              if (!interstate) {
                const fcp = await resolveFcpRule(resolve, { itemId: id, factDate: rateDate, knownAt, uf: ufOrigin, match }, log);
                if (fcp) lines.push(line('fcp', log.use(fcp.ref), { cst: null, baseCents: own.baseCents, ratePpm: fcp.ratePpm, amountCents: taxOf(own.baseCents, fcp.ratePpm) }));
              }
            }
          }
        } else if (icmsMode.kind === 'simples' && ['credito', 'sem_credito', 'credito_st', 'sem_credito_st'].includes(behavior)) {
          difalOk = true;
          if (behavior === 'credito' || behavior === 'credito_st') {
            const credit = operation.icms.ratePpm;
            if (credit === null) {
              log.gap('TAX_SETUP_MISSING', id, 'icms', `${itemLabel(id)}: CSOSN ${icmsMode.csosn} pede a alíquota do crédito do Simples (pCredSN) na regra de operação. O contador informa.`);
            } else {
              lines.push(line('icms', log.use(operationRef), { cst: icmsMode.csosn, baseCents: base0, ratePpm: credit, amountCents: taxOf(base0, credit), informative: true }));
            }
          }
          if (withSt) {
            const rate = await ownRateOnce(false);
            if (rate) {
              log.use(rate.ref);
              ownIcmsCents = taxOf(base0, rate.ratePpm);
            }
          }
        } else if (behavior === 'st_anterior') {
          warnings.push(ST_BEFORE_WARNING);
        }

        if (withSt && ownIcmsCents !== null) {
          const st = await resolveIcmsStRule(resolve, { itemId: id, factDate: rateDate, knownAt, ufDestination, match }, log);
          if (st) {
            log.use(st.ref);
            const value = icmsSt({ baseBeforeMvaCents: netCents + extras + ipiCents, mvaPpm: st.mvaPpm, baseReductionPpm: st.baseReductionPpm,
              ratePpm: st.ratePpm, ownIcmsCents });
            lines.push(line('icms_st', st.ref, { cst: icmsMode.kind === 'normal' ? icmsMode.cst : icmsMode.csosn, baseCents: value.baseCents,
              ratePpm: st.ratePpm, amountCents: originalShare(item.originalOnTop?.icms_st, value.amountCents),
              detail: { mvaPpm: st.mvaPpm, ...(st.baseReductionPpm > 0 ? { stBaseReductionPpm: st.baseReductionPpm } : {}) } }));
            const fcpSt = await resolveFcpRule(resolve, { itemId: id, factDate: rateDate, knownAt, uf: ufDestination, match }, log);
            if (fcpSt) {
              log.gap('TAX_CALCULATION_UNSUPPORTED', id, 'fcp', `${itemLabel(id)}: há FCP de ${ufDestination} para o item e a operação tem ST; o FCP sobre a ST ainda não é calculado pelo DZ23. Fale com o contador.`,
                [`${fcpSt.ref.id}@v${fcpSt.ref.version}`]);
            }
          }
        }

        if (copied('icms_difal') && !['sem_icms', 'st_anterior'].includes(behavior)) {
          copy(copied('icms_difal'), null);
          copy(copied('fcp'), null);
        }
        if (difalOk && difalApplies({ ufOrigin, ufDestination, icmsTaxpayer: recipient.icmsTaxpayer, finalConsumer: recipient.finalConsumer })) {
          if (reducedBase) {
            log.gap('TAX_CALCULATION_UNSUPPORTED', id, 'icms_difal', difalReductionUnsupported(id));
          } else {
            const interstateRate = await ownRateOnce(icmsMode.kind === 'normal');
            const difal = await resolveDifalRule(resolve, { itemId: id, factDate: rateDate, knownAt, ufDestination, match }, log);
            if (interstateRate && difal) {
              log.use(interstateRate.ref);
              const value = difalAmount(base0, difal.ratePpm, interstateRate.ratePpm);
              lines.push(line('icms_difal', log.use(difal.ref), { cst: null, baseCents: base0, ratePpm: value.ratePpm, amountCents: value.amountCents,
                detail: { interstateRatePpm: interstateRate.ratePpm } }));
              const fcp = await resolveFcpRule(resolve, { itemId: id, factDate: rateDate, knownAt, uf: ufDestination, match }, log);
              if (fcp) lines.push(line('fcp', log.use(fcp.ref), { cst: null, baseCents: base0, ratePpm: fcp.ratePpm, amountCents: taxOf(base0, fcp.ratePpm) }));
            }
          }
        }
      }
    } else {
      // ISS
      if (lc116) {
        const city = header.serviceCityIbge ?? emitter.cityIbge;
        let iss: { ratePpm: number; ref: RuleRef } | null;
        if (operation.iss.ratePpm !== null) {
          iss = { ratePpm: operation.iss.ratePpm, ref: operationRef };
          if (city !== emitter.cityIbge) warnings.push(`ISS em município diferente do estabelecimento (${city}) com a alíquota da regra de operação: confira com o contador.`);
        } else {
          iss = await resolveIssRate(resolve, { itemId: id, factDate: rateDate, knownAt, ufOrigin, cityIbge: city, lc116, match }, log);
        }
        if (iss) {
          const retained = operation.iss.retained ?? profile.issRetentionDefault;
          lines.push(line('iss', log.use(iss.ref), { cst: null, baseCents: netCents, ratePpm: iss.ratePpm, amountCents: issAmount(netCents, iss.ratePpm),
            informative: simples && !retained, withheld: retained }));
        }
      }
    }

    // PIS e COFINS
    if (pisCofinsCst !== null && PIS_COFINS_TAXED_CSTS.includes(pisCofinsCst) && original?.pisCofins && !copiesOriginal) {
      for (const taxKind of ['pis', 'cofins'] as const) {
        copy(copied(taxKind), pisCofinsCst);
        if (!copied(taxKind)) {
          log.gap('TAX_SETUP_MISSING', id, taxKind, `${itemLabel(id)}: a nota original não destacou ${taxKind === 'pis' ? 'PIS' : 'COFINS'}, e a regra de devolução usa o CST ${pisCofinsCst}, que destaca. Escolha uma regra de devolução com CST sem destaque (o contador valida).`);
        }
      }
    } else if (pisCofinsCst !== null && PIS_COFINS_TAXED_CSTS.includes(pisCofinsCst)) {
      const base = pisCofinsBaseCents(netCents + extras, lines);
      if (!ended && (icmsMode?.behavior === 'st_anterior' || lines.some((entry) => entry.taxKind === 'icms_difal' || entry.taxKind === 'fcp'))) warnings.push(PIS_COFINS_BASE_REVIEW);
      for (const taxKind of ['pis', 'cofins'] as const) {
        if (ended) {
          log.gap('TAX_RULE_NOT_FOUND', id, taxKind, `${itemLabel(id)}: ${PIS_COFINS_ENDED}`);
          continue;
        }
        const rate = await resolvePisCofinsRate(resolve, { itemId: id, taxKind, factDate: rateDate, knownAt, ufOrigin, match, profile }, log, copiesOriginal && !crossed ? { notFound: PIS_COFINS_ENDED } : {});
        if (rate) lines.push(line(taxKind, log.use(rate.ref), { cst: pisCofinsCst, baseCents: base, ratePpm: rate.ratePpm, amountCents: pisCofinsAmount(base, rate.ratePpm) }));
      }
    }

    results.push({ itemId: id, description: item.description, cfop, grossCents, ...(item.originalDiscountCents === undefined ? {} : { discountCents: discountOf(item) }), allocated, taxes: lines, warnings });
    contexts.push({ itemId: id, netCents, match });
  }

  // --- Retenções (NFS-e) -----------------------------------------------------------------------------------------
  if (!goods && header.withholding) {
    const withheld = await computeWithholdings(resolve, { factDate: rateDate, knownAt, ufOrigin, withholding: header.withholding,
      simplesProvider: simples || (SIMPLES_REGIMES as readonly string[]).includes(profile.regime), items: contexts }, log);
    for (const result of results) result.taxes.push(...(withheld.get(result.itemId) ?? []));
  }

  // --- Extensões (C4: IBS/CBS/IS) --------------------------------------------------------------------------------
  for (const extension of dependencies.extraItemTaxes ?? []) {
    for (const [index, result] of results.entries()) {
      const context = contexts[index]!;
      const extra = await extension({ input, item: input.items[index]!, index, netCents: context.netCents, allocated: result.allocated, cfop,
        match: context.match, lines: [...result.taxes] }, { resolve, codes });
      for (const ref of extra.rules) log.use(ref);
      log.gaps.push(...extra.gaps);
      result.warnings.push(...extra.warnings);
      result.taxes.push(...extra.lines);
      reformEffect ||= extra.reformEffect === true;
    }
  }

  // --- CBS e IBS cobrados: PIS/COFINS junto e base do ICMS ---------------------------------------------------------
  const onTopInBase: number[] = [];
  for (const [index, result] of results.entries()) {
    const item = input.items[index]!;
    if (!copiesOriginal && chargedOnTopCents(result.taxes) > 0) {
      // Segunda defesa (a primeira é a busca da regra): PIS e COFINS, destacados ou retidos, não convivem com a CBS cobrada.
      for (const tax of result.taxes.filter((entry) => ENDED_WITH_CBS.has(entry.taxKind) && !entry.informative)) {
        log.gap('TAX_RULE_NOT_APPLICABLE', item.itemId, tax.taxKind, `${itemLabel(item.itemId)}: a regra ${tax.ruleId}@v${tax.ruleVersion} ainda cobra ${taxKindLabel(tax.taxKind)}, `
          + 'mas a operação já paga CBS (LC 214, art. 542). Encerre a regra da empresa no último dia do tributo.', [`${tax.ruleId}@v${tax.ruleVersion}`]);
      }
    }
    if (chargedOnTopCents(result.taxes) > 0 && result.taxes.some((entry) => entry.taxKind === 'is' && !entry.informative && entry.amountCents > 0)) {
      log.gap('TAX_CALCULATION_UNSUPPORTED', item.itemId, 'is', `${itemLabel(item.itemId)}: há Imposto Seletivo a cobrar, e o DZ23 ainda não soma esse imposto no total que o cliente paga. Fale com o contador.`);
    }
    if (!copiesOriginal) refuseImmuneCharge({ itemId: item.itemId, chargedCents: chargedOnTopCents(result.taxes), regime: profile.regime, ufDestination, service: !goods }, log);
    // Quem copia o ICMS da nota original copia a base dela também.
    onTopInBase.push(item.originalTaxes !== undefined ? 0
      : await onTopInIcmsBase(resolve, { itemId: item.itemId, factDate: rateDate, knownAt, ufOrigin, ufDestination, lines: result.taxes }, log) ?? 0);
  }

  // O centavo que faz a linha dar o preço combinado entra depois de tudo que depende do imposto (base do ICMS, avisos, retenção).
  results.forEach((result, index) => {
    for (const kind of input.items[index]!.composedPrice?.adjusted ?? []) {
      const charged = result.taxes.findIndex((entry) => entry.taxKind === kind && !entry.informative && entry.ratePpm > 0);
      if (charged < 0) throw invalid(`item ${result.itemId}: a composição do preço acerta um tributo que a linha não cobra.`);
      result.taxes[charged] = { ...result.taxes[charged]!, amountCents: result.taxes[charged]!.amountCents + 1 };
    }
  });

  if (!copiesOriginal && results.some((result) => chargedOnTopCents(result.taxes) > 0 && result.taxes.some((entry) => entry.taxKind === 'iss'))) {
    log.warnings.push('O ISS foi calculado sem a CBS e o IBS na base: nenhum ato publicado manda somar. Confirme com o contador.');
  }

  // Retenção federal com CBS e IBS cobrados: o motivo de verdade vem sozinho. Regra de retenção que falte não resolveria.
  if (!copiesOriginal && results.some((result) => chargedOnTopCents(result.taxes) > 0)) {
    const publicBuyer = header.withholding?.federal === 'orgao_federal';
    // Pela marca, e não pela linha: a dispensa de até R$ 10,00 também depende da base.
    const mark = header.withholding;
    const withheld = mark ? [...(mark.federal === 'pj_privada' ? ['csll' as const] : []), ...(mark.irrf ? ['irrf' as const] : []), ...(mark.inss ? ['inss' as const] : [])] : [];
    if (publicBuyer || withheld.length > 0) log.gaps.splice(0, log.gaps.length, ...log.gaps.filter((gap) => gap.taxKind === null || !FEDERAL_WITHHOLDINGS.has(gap.taxKind)));
    if (publicBuyer) {
      // LC 214, arts. 472 e 473: compra pública tem redutor e destina o tributo ao ente que compra. Sem essa conta, não se cobra a alíquota cheia.
      log.gap('TAX_CALCULATION_UNSUPPORTED', null, 'cbs', 'Nota: o comprador está marcado como órgão público federal. Compra pública tem redução na CBS e no IBS, e o DZ23 ainda não faz essa conta. '
        + 'Nada foi calculado. Fale com o contador.');
    } else if (withheld.length > 0) {
      // IN RFB 2.356/2026, arts. 3º e 6º; Decreto 9.580/2018, art. 714; IN RFB 2.110/2022, art. 110: falam em valor pago ou valor bruto, sem citar CBS e IBS.
      log.gap('TAX_CALCULATION_UNSUPPORTED', null, withheld[0]!, `Nota: a venda tem retenção de ${withheld.map((kind) => kind.toUpperCase()).join(', ')}, e nenhum ato publicado diz se a CBS e o IBS entram no valor sobre o qual ela é calculada. `
        + 'O DZ23 não escolhe por você e não calculou nada. Se o cliente não retém, tire a marca de retenção; se retém, fale com o contador.');
    }
  }

  if (log.gaps.length > 0) throw new TaxCalculationError('TAX_CALCULATION_GAPS', log.gaps);

  // --- Totais (soma dos itens) -----------------------------------------------------------------------------------
  const totals = emptyTotals();
  const taxesOnTopCents = results.reduce((sum, result) => sum + chargedOnTopCents(result.taxes), 0);
  let documentCents = 0;
  for (const result of results) {
    const context = contexts.find((entry) => entry.itemId === result.itemId)!;
    totals.productsCents += result.grossCents;
    let itemCents = context.netCents;
    if (goods) itemCents += result.allocated.freightCents + result.allocated.insuranceCents + result.allocated.otherCents;
    for (const tax of result.taxes) {
      totals[tax.taxKind].baseCents += tax.baseCents;
      totals[tax.taxKind].amountCents += tax.amountCents;
      if (tax.withheld) totals.withheldCents += tax.amountCents;
      // Por fora do preço (MOC 7.0, vNF): IPI e ICMS-ST somam no total da nota.
      if (goods && !tax.informative && (tax.taxKind === 'ipi' || tax.taxKind === 'icms_st')) itemCents += tax.amountCents;
    }
    documentCents += itemCents;
    if (taxesOnTopCents > 0) result.payableCents = itemCents + chargedOnTopCents(result.taxes);
  }
  totals.documentCents = documentCents;
  if (taxesOnTopCents > 0) {
    totals.taxesOnTopCents = taxesOnTopCents;
    totals.payableCents = documentCents + taxesOnTopCents;
  }
  totals.expectedNetCents = documentCents + taxesOnTopCents - totals.withheldCents;

  return {
    onTopInBase,
    result: {
      items: results,
      totals,
      rules: log.usedRules(),
      warnings: log.warnings,
      engineVersion: reformEffect || taxesOnTopCents > 0 ? FISCAL_ENGINE_VERSION_REFORM : FISCAL_ENGINE_VERSION,
      roundingRule: FISCAL_ROUNDING_RULE,
      ...(ended && !copiesOriginal ? { endedTaxes: ['pis', 'cofins'] as const } : {}),
    },
  };
}
