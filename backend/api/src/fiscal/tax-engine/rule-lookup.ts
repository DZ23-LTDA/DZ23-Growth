/**
 * F4-C3: apoio comum do motor — consulta de regra com registro de lacuna, consulta de código fiscal pela data do fato
 * e montagem das linhas. Puro (sem banco, sem relógio).
 */

import { taxKindLabel } from '../tax-rules/tax-rule.resolver.js';

import type { FiscalCodeType } from '../../../../shared/src/fiscal-codes.js';
import type { TaxKind, TaxRule, TaxRuleQuery } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, FiscalCodeLookup, FiscalCodeStatus, ItemTaxLine, ItemTaxLineDetail, TaxGap, TaxGapCode } from './calculation.types.js';

export interface RuleRef {
  id: string;
  version: number;
}

export const refOf = (rule: Pick<TaxRule, 'id' | 'version'>): RuleRef => ({ id: rule.id, version: rule.version });

/** Coletor de lacunas, avisos e regras usadas (o cálculo junta tudo e só recusa no fim, com a lista inteira). */
export class CalculationLog {
  readonly gaps: TaxGap[] = [];
  readonly warnings: string[] = [];
  private readonly rules = new Map<string, RuleRef>();

  gap(code: TaxGapCode, itemId: string | null, taxKind: TaxKind | null, message: string, ruleIds?: string[]): null {
    this.gaps.push(ruleIds && ruleIds.length > 0 ? { code, itemId, taxKind, message, ruleIds } : { code, itemId, taxKind, message });
    return null;
  }

  use(ref: RuleRef): RuleRef {
    this.rules.set(`${ref.id}@${ref.version}`, { id: ref.id, version: ref.version });
    return ref;
  }

  usedRules(): RuleRef[] {
    return [...this.rules.values()].sort((a, b) => (a.id === b.id ? a.version - b.version : a.id < b.id ? -1 : 1));
  }
}

export const itemLabel = (itemId: string | null) => (itemId === null ? 'Nota' : `Item ${itemId}`);

/**
 * Busca a regra do imposto. `optional`: sem regra (`TAX_RULE_NOT_FOUND`) devolve `null` sem lacuna (ex.: FCP só quando
 * a UF tem). Regra pendente de fonte ou empate sempre vira lacuna.
 */
export async function lookupRule(resolve: BoundTaxRuleResolve, query: TaxRuleQuery, log: CalculationLog,
  options: { itemId: string | null; optional?: boolean; notFound?: string }): Promise<TaxRule | null> {
  const outcome = await resolve(query);
  if (outcome.ok) return outcome.rule;
  if (outcome.code === 'TAX_RULE_NOT_FOUND') {
    if (options.optional) return null;
    return log.gap('TAX_RULE_NOT_FOUND', options.itemId, query.taxKind,
      `${itemLabel(options.itemId)}: ${options.notFound ?? outcome.missing}`);
  }
  return log.gap(outcome.code, options.itemId, query.taxKind, `${itemLabel(options.itemId)}: ${outcome.missing}`, outcome.ruleIds);
}

/** A regra achada precisa trazer alíquota; senão lacuna (regra sem número não calcula). */
export function rateOf(rule: TaxRule, log: CalculationLog, itemId: string | null): number | null {
  if (rule.ratePpm !== null) return rule.ratePpm;
  return log.gap('TAX_RULE_NOT_APPLICABLE', itemId, rule.taxKind,
    `${itemLabel(itemId)}: a regra ${rule.id}@v${rule.version} de ${taxKindLabel(rule.taxKind)} não traz alíquota. Complete a regra em Configurações fiscais.`,
    [`${rule.id}@v${rule.version}`]);
}

const CODE_LABEL: Readonly<Partial<Record<FiscalCodeType, string>>> = {
  ncm: 'NCM', cest: 'CEST', nbs: 'NBS', cfop: 'CFOP', cst_icms: 'CST do ICMS', csosn: 'CSOSN', cst_ipi: 'CST do IPI',
  cst_pis_cofins: 'CST do PIS/COFINS', lc116: 'item da LC 116', tipi: 'NCM na TIPI', cenq: 'código de enquadramento legal do IPI (cEnq)',
};

const brDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * O código existe e vale na data do fato? (B6 só avisa no cadastro; a emissão recusa aqui.) Devolve a linha da tabela
 * quando vale; senão registra a lacuna e devolve `null`.
 */
export async function checkCode(codes: FiscalCodeLookup, type: FiscalCodeType, code: string, factDate: string, log: CalculationLog,
  itemId: string | null, taxKind: TaxKind | null = null): Promise<Extract<FiscalCodeStatus, { status: 'valid' }> | null> {
  const status = await codes(type, code, factDate);
  const label = CODE_LABEL[type] ?? type;
  switch (status.status) {
    case 'valid':
      return status;
    case 'not_valid_on':
      return log.gap('FISCAL_CODE_NOT_VALID_ON', itemId, taxKind,
        `${itemLabel(itemId)}: o ${label} ${code} não vale em ${brDate(factDate)} (vigência ${brDate(status.validFrom)}`
        + `${status.validTo ? ` até ${brDate(status.validTo)}, exclusive` : ''}). Troque pelo código vigente na data do fato.`);
    case 'not_found':
      return log.gap('FISCAL_CODE_NOT_FOUND', itemId, taxKind,
        `${itemLabel(itemId)}: o ${label} ${code} não existe na tabela oficial. Confira o código no cadastro.`);
    default:
      return log.gap('FISCAL_CODE_TABLE_MISSING', itemId, taxKind,
        `${itemLabel(itemId)}: a tabela oficial de ${label} não foi carregada; não dá para conferir o código ${code}. Carregue as tabelas fiscais.`);
  }
}

export function line(taxKind: TaxKind, ref: RuleRef, values: { cst: string | null; baseCents: number; ratePpm: number; amountCents: number;
  informative?: boolean; withheld?: boolean; detail?: ItemTaxLineDetail }): ItemTaxLine {
  return {
    taxKind, cst: values.cst, baseCents: values.baseCents, ratePpm: values.ratePpm, amountCents: values.amountCents, ruleId: ref.id,
    ruleVersion: ref.version, informative: values.informative ?? false, withheld: values.withheld ?? false,
    ...(values.detail && Object.keys(values.detail).length > 0 ? { detail: { ...values.detail } } : {}),
  };
}
