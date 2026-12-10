import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';

import type { DreFormula, DreGroup, DreLineDraft, DreLineKind } from './dre.types.js';

/**
 * F3-B7: o DRE gerencial padrão de toda empresa, criado por
 * `dz23_private.f3_provision_finance_defaults` (nova versão na migração 20261203000700). A migração e
 * este arquivo usam a MESMA lista, na mesma ordem (f3-dre-gerencial-migration.test.ts compara).
 *
 * Valores com o sinal do razão (despesa negativa): as fórmulas somam tudo com +1.
 *   Receita bruta; (−) Deduções; = Receita líquida; (−) Custos; = Lucro bruto; (−) Despesas
 *   operacionais; (+) Receitas financeiras; (−) Despesas financeiras; (+/−) Outras receitas e despesas;
 *   = Resultado antes do IR; (−) IRPJ e CSLL; = Lucro líquido; "Fora do resultado": Investimentos e
 *   Retiradas (não entram no lucro).
 * Mudar a lista = migração nova com outra versão da função (os layouts que existem não mudam sozinhos).
 */
export const DEFAULT_DRE_LAYOUT_NAME = 'DRE padrão';
export const DEFAULT_DRE_LAYOUT_ID_INFO = 'dz23:f3:dre-default-layout:v1';
export const DEFAULT_DRE_LINE_ID_INFO = 'dz23:f3:dre-default-line:v1';
/** Autor do layout criado pelos padrões (o mesmo dos cadastros da B1). */
export const DRE_DEFAULTS_ACTOR = 'sistema:padroes-financeiro-f3';

const groups = (key: string, label: string, dreGroups: DreGroup[], showPercent = true): DreLineDraft =>
  Object.freeze({ key, label, kind: 'grupos' as DreLineKind, dreGroups, categoryIds: null, formula: null, showPercent });
const formula = (key: string, label: string, keys: string[]): DreLineDraft => {
  const value: DreFormula = { op: 'soma', terms: keys.map((term) => ({ key: term, sign: 1 })) };
  return Object.freeze({ key, label, kind: 'formula' as DreLineKind, dreGroups: null, categoryIds: null, formula: value, showPercent: true });
};
const title = (key: string, label: string): DreLineDraft =>
  Object.freeze({ key, label, kind: 'titulo' as DreLineKind, dreGroups: null, categoryIds: null, formula: null, showPercent: false });

export const DEFAULT_DRE_LINES: readonly DreLineDraft[] = Object.freeze([
  groups('receita_bruta', 'Receita bruta', ['receita_bruta']),
  groups('deducoes', '(−) Deduções', ['deducoes']),
  formula('receita_liquida', '= Receita líquida', ['receita_bruta', 'deducoes']),
  groups('custos', '(−) Custos', ['custos']),
  formula('lucro_bruto', '= Lucro bruto', ['receita_liquida', 'custos']),
  groups('despesas_operacionais', '(−) Despesas operacionais', ['despesas_operacionais']),
  groups('receitas_financeiras', '(+) Receitas financeiras', ['receitas_financeiras']),
  groups('despesas_financeiras', '(−) Despesas financeiras', ['despesas_financeiras']),
  groups('outras_receitas_despesas', '(+/−) Outras receitas e despesas', ['outras_receitas', 'outras_despesas']),
  formula('resultado_antes_ir', '= Resultado antes do IR', ['lucro_bruto', 'despesas_operacionais', 'receitas_financeiras', 'despesas_financeiras', 'outras_receitas_despesas']),
  groups('impostos_sobre_lucro', '(−) IRPJ e CSLL', ['impostos_sobre_lucro']),
  formula('lucro_liquido', '= Lucro líquido', ['resultado_antes_ir', 'impostos_sobre_lucro']),
  title('fora_do_resultado', 'Fora do resultado'),
  groups('investimentos', 'Investimentos', ['investimentos'], false),
  groups('retiradas', 'Retiradas', ['retiradas'], false),
]);

type Scope = { tenantId: string; companyId: string };

/** Id do layout padrão da empresa (o mesmo que o banco calcula em SQL). */
export function defaultDreLayoutId(scope: Scope): string {
  return deterministicUuid(DEFAULT_DRE_LAYOUT_ID_INFO, [scope.tenantId, scope.companyId]);
}

/** Id da linha `key` do layout padrão da empresa (o mesmo que o banco calcula em SQL). */
export function defaultDreLineId(scope: Scope, key: string): string {
  return deterministicUuid(DEFAULT_DRE_LINE_ID_INFO, [scope.tenantId, scope.companyId, key]);
}
