/**
 * F4-C4: a Reforma (IBS, CBS e IS) no motor da C3, pelo ponto de extensão `TaxEngineDependencies.extraItemTaxes`.
 *
 * Por item, depois das linhas do regime atual:
 * 1. CST e cClassTrib do IBS/CBS: a do item ou, sem ela, a da regra de operação (C2); conferidas na tabela oficial pela
 *    data das regras (lookup da B6). O CST é o prefixo de 3 dígitos da cClassTrib (estrutura da tabela oficial).
 * 2. As regras (`is`, `cbs`, `ibs_uf`, `ibs_mun`) são buscadas antes, com o resolvedor da C3 (que pode ser assíncrono), e
 *    entregues ao cálculo puro por um resolvedor síncrono — as consultas são as mesmas que o cálculo faz.
 * 3. IS primeiro (`selective-tax.ts`); o valor dele entra na base do IBS/CBS (`ibs-cbs.ts`), que exclui ICMS, DIFAL, FCP,
 *    ISS, PIS e COFINS das linhas já calculadas (art. 12 da LC 214). Linha informativa do regime atual não sai da base.
 *
 * O que a C3 não sabe e o integrador informa (o motor não adivinha): se a operação é fato gerador do IS, a data do fato da
 * nota original (devolução/complementar) e, se quiser, outro local da operação. Sem relógio, sem banco.
 */

import { isOwnProductionCfop } from '../origins/origin-composer.js';
import { calculateIbsCbs, IBS_CBS_BASE_EXCLUDED_TAX_KINDS, ibsCbsRuleQueries, outcomeForRegime, rulesDateOf } from './ibs-cbs.js';
import { calculateSelectiveTax, selectiveTaxRuleQuery } from './selective-tax.js';
import { ORIGINAL_NOTE_RULE_PREFIX } from './calculation.types.js';

import type { BaseExcludedTaxKind, IbsCbsItemInput, ReferenceEntry, ReformContext, ReformGap, ReformGapCode, ReformTaxLine } from './ibs-cbs.js';
import type {
  ExtraItemTaxesResult,
  FiscalCodeLookup,
  ItemTaxContext,
  ItemTaxLine,
  OriginalIbsCbs,
  TaxEngineDependencies,
  TaxGap,
  TaxGapCode,
} from './calculation.types.js';
import type { ResolveOutcome, TaxRuleQuery } from '../tax-rules/tax-rule.types.js';

export interface ReformExtensionOptions {
  /** A operação é fato gerador do IS para o item (LC 214, art. 412: primeiro fornecimento, extração…)? Revenda: false. */
  selectiveTaxTrigger: (context: ItemTaxContext) => boolean;
  /** Devolução/complementar: data do fato gerador da nota original (AAAA-MM-DD). */
  originalFactDate?: (context: ItemTaxContext) => string | null;
  /** Local da operação do IBS (LC 214, art. 11). Padrão: UF e município do destinatário; exterior → `null`. */
  operationPlace?: (context: ItemTaxContext) => ReformContext['operationPlace'];
}

type ExtraItemTaxes = NonNullable<TaxEngineDependencies['extraItemTaxes']>[number];

const GAP_CODE: Readonly<Record<ReformGapCode, TaxGapCode>> = {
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

const toGap = (gap: ReformGap, itemId: string): TaxGap => {
  const base: TaxGap = { code: GAP_CODE[gap.code], itemId: gap.itemId ?? itemId, taxKind: gap.taxKind, message: gap.missing };
  return gap.ruleIds && gap.ruleIds.length > 0 ? { ...base, ruleIds: gap.ruleIds } : base;
};

const toLine = (line: ReformTaxLine): ItemTaxLine => ({
  taxKind: line.taxKind, cst: line.cst, baseCents: line.baseCents, ratePpm: line.ratePpm, amountCents: line.amountCents, ruleId: line.ruleId,
  ruleVersion: line.ruleVersion, informative: line.informative, withheld: false,
  // gRed (NT 2025.002): alíquota cheia e pRedAliq, só quando a cClassTrib reduz a alíquota.
  ...(line.rateReductionPpm > 0 ? { detail: { nominalRatePpm: line.nominalRatePpm, rateReductionPpm: line.rateReductionPpm } } : {}),
});

const queryKey = (query: TaxRuleQuery) => JSON.stringify([query.taxKind, query.factDate, query.knownAt.toISOString(), query.match, query.jurisdiction ?? null]);

const DATE_LABEL = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

async function lookupEntry(codes: FiscalCodeLookup, type: 'cclasstrib' | 'cst_ibscbs', code: string, date: string, itemId: string, gaps: TaxGap[]): Promise<ReferenceEntry | null> {
  const label = type === 'cclasstrib' ? 'cClassTrib' : 'CST do IBS/CBS';
  const status = await codes(type, code, date);
  if (status.status === 'valid') {
    return { code, validFrom: status.validFrom, validTo: status.validTo, attributes: status.attributes as ReferenceEntry['attributes'],
      parentCode: type === 'cclasstrib' ? code.slice(0, 3) : null };
  }
  const message = status.status === 'not_valid_on'
    ? `Item ${itemId}: a ${label} ${code} não vale em ${DATE_LABEL(date)}. Troque pelo código vigente na data do fato.`
    : status.status === 'not_found'
      ? `Item ${itemId}: a ${label} ${code} não existe na tabela oficial. Confira o cadastro.`
      : `Item ${itemId}: a tabela oficial de ${label} não foi carregada. Carregue as tabelas fiscais.`;
  gaps.push({ code: status.status === 'not_valid_on' ? 'FISCAL_CODE_NOT_VALID_ON' : status.status === 'not_found' ? 'FISCAL_CODE_NOT_FOUND' : 'FISCAL_CODE_TABLE_MISSING',
    itemId, taxKind: null, message });
  return null;
}

/** R27-JAN: as linhas de CBS e IBS como vieram da nota original (base, alíquota e valor da parte), com o CST da classificação dela. */
function copiedLines(original: OriginalIbsCbs, cst: string): Pick<ExtraItemTaxesResult, 'lines' | 'rules'> {
  const rule = { id: `${ORIGINAL_NOTE_RULE_PREFIX}${original.accessKey}`, version: 1 };
  return {
    rules: [rule],
    lines: original.lines.map((line) => ({
      taxKind: line.taxKind, cst, baseCents: original.baseCents, ratePpm: line.ratePpm, amountCents: line.amountCents, ruleId: rule.id, ruleVersion: rule.version,
      informative: line.informative, withheld: false,
      ...(line.nominalRatePpm !== undefined && line.rateReductionPpm !== undefined
        ? { detail: { nominalRatePpm: line.nominalRatePpm, rateReductionPpm: line.rateReductionPpm } } : {}),
    })),
  };
}

/**
 * CBS-MARCO-5: por que a base de CBS e IBS desta operação não é conhecida, na empresa do Simples que paga os dois por fora; `null` = é conhecida.
 * O ICMS, o ISS e o IPI da operação não entram na base (LC 214, art. 12, § 2º), e essa empresa continua a pagá-los na guia única (LC 123, art. 13),
 * que é calculada sobre a receita do mês. Nenhuma norma diz quanto é a parte de uma venda. CSOSN 103 (faixa isenta) e 500 (ICMS já retido) não têm
 * ICMS na guia; o ISS retido pelo cliente tem o valor na nota.
 */
function unknownBaseReason(context: Parameters<ExtraItemTaxes>[0]): string | null {
  const inside = (tax: string) => `o ${tax} está dentro da guia única. Esse valor não entra na base de CBS e IBS (LC 214, art. 12, § 2º), e a norma ainda não diz quanto ele é em cada venda`;
  if (context.input.documentType !== 'nfe' && context.input.documentType !== 'nfce') {
    return context.lines.some((line) => line.taxKind === 'iss' && line.withheld) ? null : inside('ISS deste serviço');
  }
  const { csosn } = context.input.operation.icms;
  if (csosn === '300' || csosn === '400') return `com o CSOSN ${csosn}, a nota pede o código de atividade do Simples, e a norma ainda não diz qual usar nesta venda`;
  if (csosn !== '103' && csosn !== '500') return inside('ICMS desta venda');
  return isOwnProductionCfop(context.cfop) ? `a venda é de produção própria, e ${inside('IPI dela')}. O código de atividade também muda para quem mantém benefício da Zona Franca de Manaus` : null;
}

/** Cria a extensão para `TaxEngineDependencies.extraItemTaxes`. */
export function createReformItemTaxes(options: ReformExtensionOptions): ExtraItemTaxes {
  if (!options || typeof options.selectiveTaxTrigger !== 'function') {
    throw new TypeError('createReformItemTaxes: informe selectiveTaxTrigger (o motor não adivinha o fato gerador do IS).');
  }
  return async (context, dependencies): Promise<ExtraItemTaxesResult> => {
    const { input, item } = context;
    const recipientUf = input.recipient.uf;
    const reform: ReformContext = {
      documentType: input.documentType,
      purpose: input.purpose,
      factDate: input.factDate,
      originalFactDate: options.originalFactDate?.(context) ?? null,
      knownAt: input.knownAt,
      regime: input.emitter.profile.regime,
      ufOrigin: input.emitter.uf,
      ufDestination: recipientUf,
      operationPlace: options.operationPlace
        ? options.operationPlace(context)
        : recipientUf === 'EX' ? null : { uf: recipientUf, cityIbge: input.recipient.cityIbge },
      operationId: input.operation.id,
    };
    const gaps: TaxGap[] = [];
    const warnings: string[] = [];
    const date = rulesDateOf(reform);
    if (typeof date !== 'string') return { lines: [], rules: [], gaps: date.gaps.map((gap) => toGap(gap, item.itemId)), warnings };

    // Montantes do regime atual que saem da base (só linhas que não são mero destaque).
    const excluded: Partial<Record<BaseExcludedTaxKind, number>> = {};
    for (const current of context.lines) {
      if (current.informative || !(IBS_CBS_BASE_EXCLUDED_TAX_KINDS as readonly string[]).includes(current.taxKind)) continue;
      const kind = current.taxKind as BaseExcludedTaxKind;
      excluded[kind] = (excluded[kind] ?? 0) + current.amountCents;
    }

    // CST e cClassTrib oficiais na data das regras.
    const cclasstribCode = item.cclasstrib ?? input.operation.ibsCbs.cclasstrib ?? null;
    let classification: IbsCbsItemInput['classification'] = null;
    if (cclasstribCode !== null) {
      const cclasstrib = await lookupEntry(dependencies.codes, 'cclasstrib', cclasstribCode, date, item.itemId, gaps);
      const cst = cclasstrib ? await lookupEntry(dependencies.codes, 'cst_ibscbs', cclasstribCode.slice(0, 3), date, item.itemId, gaps) : null;
      if (cclasstrib && cst) classification = { cst, cclasstrib };
    }
    if (gaps.length > 0) return { lines: [], rules: [], gaps, warnings };

    // R27-JAN: devolução e complementar copiam da original. Quem paga pelo Simples ou é MEI não destaca CBS e IBS: segue como sempre.
    const original = item.originalIbsCbs;
    const { ibsCbsRegime, crt } = input.emitter.profile;
    const copies = original !== undefined && ibsCbsRegime !== 'simples' && crt !== '4';
    if (copies && original !== null) {
      if (original.lines.length === 0) return { lines: [], rules: [], gaps, warnings };
      // Nota de compra do ano-teste devolvida por quem optou pelo Simples por fora: com valores, a nota teria de declarar a opção
      // (tpRegimeIBSCBS, NT 2026.005, 2.1), que nesse ano ainda não existia. Sem ela a nota se contradiz: recusa.
      if (ibsCbsRegime === 'simples_hibrido' && original.lines.every((line) => line.informative)) {
        gaps.push({ code: 'TAX_SETUP_MISSING', itemId: item.itemId, taxKind: null, message: `Item ${item.itemId}: a nota original só destaca CBS e IBS, sem cobrar, e a norma não diz como a `
          + 'empresa do Simples que paga esses impostos por fora da guia única devolve essa compra. Nada foi enviado. Fale com o seu contador; se não puder esperar, emita por outro sistema autorizado.' });
        return { lines: [], rules: [], gaps, warnings };
      }
      if (!classification) {
        gaps.push({ code: 'TAX_SETUP_MISSING', itemId: item.itemId, taxKind: null, message: `Item ${item.itemId}: a nota original não diz a classificação de CBS e IBS (cClassTrib). Fale com o contador.` });
        return { lines: [], rules: [], gaps, warnings };
      }
      return { ...copiedLines(original, classification.cst.code), gaps, warnings };
    }
    if (original && !copies && original.lines.length > 0) {
      warnings.push(`Item ${item.itemId}: a nota original tem CBS e IBS destacados, e esta empresa não destaca (Simples na guia única ou MEI): a nota sai sem esses valores. Confira com o contador.`);
    }

    const common = { valueCents: context.netCents, freightCents: context.allocated.freightCents, insuranceCents: context.allocated.insuranceCents,
      otherCents: context.allocated.otherCents, discountCents: 0, excludedTaxesCents: excluded };
    const isItem = { itemId: item.itemId, ncm: item.ncm, nbs: item.nbs, cfop: context.cfop, selectiveTaxTrigger: options.selectiveTaxTrigger(context), ...common };
    const ibsItem: IbsCbsItemInput = { itemId: item.itemId, ncm: item.ncm, nbs: item.nbs, cfop: context.cfop, selectiveTaxCents: 0, classification, ...common };

    // Regras buscadas antes (resolvedor da C3), entregues ao cálculo puro por um resolvedor síncrono.
    const outcomes = new Map<string, ResolveOutcome>();
    for (const query of [selectiveTaxRuleQuery(reform, isItem, date), ...ibsCbsRuleQueries(reform, ibsItem, date).map((entry) => entry.query)]) {
      const outcome = await dependencies.resolve(query);
      if (outcomeForRegime(outcome, ibsCbsRegime) === outcome) {
        outcomes.set(queryKey(query), outcome);
        continue;
      }
      // Quem optou por pagar por fora segue as regras das outras empresas (LC 214, art. 41, § 3º): vale a regra geral, a que não depende do regime.
      const { regime: _regime, ...match } = query.match;
      outcomes.set(queryKey(query), await dependencies.resolve({ ...query, match }));
    }
    const resolve = (query: TaxRuleQuery): ResolveOutcome => {
      const outcome = outcomes.get(queryKey(query));
      if (!outcome) throw new TypeError('Consulta de regra não prevista pelo adaptador da Reforma.');
      return outcome;
    };

    const lines: ItemTaxLine[] = [];
    const rules = new Map<string, { id: string; version: number }>();
    const selective = calculateSelectiveTax(reform, [isItem], resolve);
    let selectiveCents = 0;
    let reformEffect = false;
    if (selective.ok) {
      const result = selective.result.items[0]!;
      lines.push(...result.lines.map(toLine));
      selectiveCents = selective.result.totals.is.amountCents;
      warnings.push(...result.notes.filter((note) => note.includes('provisória')).map((note) => `Item ${item.itemId}: ${note}`));
      for (const rule of selective.result.rules) rules.set(`${rule.id}@${rule.version}`, rule);
    } else {
      gaps.push(...selective.gaps.map((gap) => toGap(gap, item.itemId)));
    }

    const ibsCbs = calculateIbsCbs(reform, [{ ...ibsItem, selectiveTaxCents: selectiveCents }], resolve);
    const unknownBase = ibsCbsRegime === 'simples_hibrido' && ibsCbs.ok && ibsCbs.result.items[0]!.lines.some((line) => !line.informative) ? unknownBaseReason(context) : null;
    if (unknownBase !== null) {
      gaps.push({ code: 'TAX_CALCULATION_UNSUPPORTED', itemId: item.itemId, taxKind: 'cbs', message: `Item ${item.itemId}: a empresa é do Simples e paga CBS e IBS por fora da guia única, e ${unknownBase}. `
        + 'Nada foi calculado. Fale com o seu contador; se não puder esperar, emita por outro sistema autorizado.' });
    } else if (ibsCbs.ok) {
      lines.push(...ibsCbs.result.items[0]!.lines.map(toLine));
      for (const rule of ibsCbs.result.rules) rules.set(`${rule.id}@${rule.version}`, rule);
      reformEffect = ibsCbs.result.reformEffect;
      warnings.push(...ibsCbs.result.items[0]!.notes.filter((note) => note.includes('provisória')).map((note) => `Item ${item.itemId}: ${note}`));
    } else {
      gaps.push(...ibsCbs.gaps.map((gap) => toGap(gap, item.itemId)));
    }
    if (copies && gaps.length === 0 && lines.some((line) => line.taxKind === 'cbs' || line.taxKind === 'ibs_uf' || line.taxKind === 'ibs_mun')) {
      gaps.push({ code: 'TAX_SETUP_MISSING', itemId: item.itemId, taxKind: null, message: `Item ${item.itemId}: a nota original não traz a base e a alíquota de CBS e IBS deste item, `
        + 'e esta nota tem de copiar as dela (LC 214, art. 12, § 7º). O DZ23 não inventa a base: nada foi enviado. Fale com o seu contador; se não puder esperar, emita por outro sistema autorizado.' });
    }
    return { lines, rules: [...rules.values()], gaps, warnings, ...(reformEffect ? { reformEffect } : {}) };
  };
}
