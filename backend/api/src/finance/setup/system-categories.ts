import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';

import type { DreGroup } from '../../../../shared/src/finance.js';

/**
 * F4-H4 (ADR-0006 §2.2/§2.4): categorias de SISTEMA do contrato fiscal, criadas sob demanda (a primeira retenção ou a primeira
 * devolução da empresa) por `dz23_private.f4_finance_system_category` (migração 001370, SECURITY DEFINER: só o migrador grava
 * `system_key`). Ficam fora do plano padrão (`DEFAULT_CHART`) para não mudar a provisão das empresas da F3.
 *
 * - `impostos_retidos`: a competência da retenção na fonte (dedução da receita no DRE gerencial; a F8 classifica IRRF e
 *   contribuições como antecipação — a confirmar com o contador, ADR-0006 §4).
 * - `devolucoes_notas`: a competência do abatimento da devolução e a categoria do crédito do cliente (título a pagar).
 *
 * Mesma lista e mesmos ids no SQL da migração e aqui (f4-liquidacao-e-retencoes-migration.test.ts compara).
 *
 * R27 (20261228000300): imposto cobrado do cliente e repassado, fora do resultado (`SALE_TAX_CATEGORIES`; r27-tributos-cobrados-migration.test.ts).
 */
export const FINANCE_SYSTEM_CATEGORY_ID_INFO = 'dz23:f4:finance-system-category:v1';

export type FinanceSystemCategory = Readonly<{ key: string; name: string; kind: 'receita' | 'despesa'; dreGroup: DreGroup }>;

export const FINANCE_SYSTEM_CATEGORIES = Object.freeze({
  withholding: Object.freeze({ key: 'impostos_retidos', name: 'Impostos retidos na fonte', kind: 'despesa', dreGroup: 'deducoes' }),
  returns: Object.freeze({ key: 'devolucoes_notas', name: 'Devoluções de notas fiscais', kind: 'despesa', dreGroup: 'deducoes' }),
} satisfies Record<string, FinanceSystemCategory>);

export const SALE_TAX_CATEGORIES = Object.freeze({
  collected: Object.freeze({ key: 'cbs_ibs_cobrados', name: 'CBS e IBS cobrados do cliente', kind: 'receita', dreGroup: 'tributos_cobrados' }),
  paid: Object.freeze({ key: 'cbs_ibs_recolhidos', name: 'CBS e IBS recolhidos', kind: 'despesa', dreGroup: 'tributos_cobrados' }),
  otherCollected: Object.freeze({ key: 'ipi_st_cobrados', name: 'IPI e ICMS-ST cobrados do cliente', kind: 'receita', dreGroup: 'tributos_cobrados' }),
  otherPaid: Object.freeze({ key: 'ipi_st_recolhidos', name: 'IPI e ICMS-ST recolhidos', kind: 'despesa', dreGroup: 'tributos_cobrados' }),
} satisfies Record<string, FinanceSystemCategory>);

export type FinanceSystemCategoryKey = (typeof FINANCE_SYSTEM_CATEGORIES)[keyof typeof FINANCE_SYSTEM_CATEGORIES]['key']
  | (typeof SALE_TAX_CATEGORIES)[keyof typeof SALE_TAX_CATEGORIES]['key'];

export const FINANCE_SYSTEM_CATEGORY_KEYS: readonly FinanceSystemCategoryKey[] = [...Object.values(FINANCE_SYSTEM_CATEGORIES), ...Object.values(SALE_TAX_CATEGORIES)].map((entry) => entry.key);

/** Posição na lista de categorias (depois do plano padrão de 22). */
export const FINANCE_SYSTEM_CATEGORY_POSITION = 900;
/** Autor da linha criada pela função do banco (e pela memória). */
export const FINANCE_SYSTEM_CATEGORY_ACTOR = 'sistema:contrato-fiscal';

/** Id da categoria de sistema `key` da empresa (o mesmo que o banco calcula em SQL). */
export function financeSystemCategoryId(scope: { tenantId: string; companyId: string }, key: FinanceSystemCategoryKey): string {
  return deterministicUuid(FINANCE_SYSTEM_CATEGORY_ID_INFO, [scope.tenantId, scope.companyId, key]);
}

const BY_KEY: Readonly<Record<FinanceSystemCategoryKey, FinanceSystemCategory>> = Object.freeze({
  impostos_retidos: FINANCE_SYSTEM_CATEGORIES.withholding,
  devolucoes_notas: FINANCE_SYSTEM_CATEGORIES.returns,
  cbs_ibs_cobrados: SALE_TAX_CATEGORIES.collected,
  cbs_ibs_recolhidos: SALE_TAX_CATEGORIES.paid,
  ipi_st_cobrados: SALE_TAX_CATEGORIES.otherCollected,
  ipi_st_recolhidos: SALE_TAX_CATEGORIES.otherPaid,
});

export function financeSystemCategoryOf(key: FinanceSystemCategoryKey): FinanceSystemCategory {
  return BY_KEY[key];
}
