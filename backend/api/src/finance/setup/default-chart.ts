import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';

import type { DreGroup } from '../../../../shared/src/finance.js';

/**
 * F3-B1: plano padrão de categorias de toda empresa, criado por
 * `dz23_private.f3_provision_finance_defaults` (migração 20261203000200). A migração e este arquivo
 * usam a MESMA lista, na mesma ordem (f3-cadastros-financeiros-migration.test.ts compara).
 *
 * - `key`: identidade estável da linha no plano (entra no id por HKDF); nunca muda.
 * - `systemKey`: categoria de sistema — o razão, a cobrança e as comissões a procuram pela chave;
 *   não muda tipo, grupo do DRE nem é desativada (pode ser renomeada).
 * Mudar a lista = migração nova com outra versão da função (as empresas antigas não mudam sozinhas).
 */
export type DefaultChartEntry = Readonly<{
  key: string;
  name: string;
  kind: 'receita' | 'despesa';
  dreGroup: DreGroup;
  systemKey: string | null;
  position: number;
}>;

const entry = (position: number, key: string, name: string, kind: 'receita' | 'despesa', dreGroup: DreGroup, system = false): DefaultChartEntry =>
  Object.freeze({ key, name, kind, dreGroup, systemKey: system ? key : null, position });

export const DEFAULT_CHART: readonly DefaultChartEntry[] = Object.freeze([
  entry(1, 'vendas_produtos', 'Vendas de produtos', 'receita', 'receita_bruta', true),
  entry(2, 'servicos', 'Prestação de serviços', 'receita', 'receita_bruta', true),
  entry(3, 'juros_recebidos', 'Juros e multas recebidos', 'receita', 'receitas_financeiras', true),
  entry(4, 'descontos_obtidos', 'Descontos obtidos', 'receita', 'receitas_financeiras', true),
  entry(5, 'outras_receitas', 'Outras receitas', 'receita', 'outras_receitas'),
  entry(6, 'impostos_vendas', 'Impostos sobre vendas', 'despesa', 'deducoes'),
  entry(7, 'devolucoes', 'Devoluções e cancelamentos', 'despesa', 'deducoes'),
  entry(8, 'descontos_concedidos', 'Descontos concedidos', 'despesa', 'despesas_financeiras', true),
  entry(9, 'custo_mercadorias', 'Custo das mercadorias', 'despesa', 'custos'),
  entry(10, 'fornecedores_insumos', 'Fornecedores e insumos', 'despesa', 'custos'),
  entry(11, 'salarios_encargos', 'Salários e encargos', 'despesa', 'despesas_operacionais'),
  entry(12, 'pro_labore', 'Pró-labore', 'despesa', 'despesas_operacionais'),
  entry(13, 'aluguel', 'Aluguel', 'despesa', 'despesas_operacionais'),
  entry(14, 'agua_luz_internet', 'Água, luz e internet', 'despesa', 'despesas_operacionais'),
  entry(15, 'marketing', 'Marketing', 'despesa', 'despesas_operacionais'),
  entry(16, 'comissoes', 'Comissões de vendas', 'despesa', 'despesas_operacionais', true),
  entry(17, 'sistemas_assinaturas', 'Sistemas e assinaturas', 'despesa', 'despesas_operacionais'),
  entry(18, 'tarifas', 'Tarifas bancárias', 'despesa', 'despesas_financeiras', true),
  entry(19, 'juros_pagos', 'Juros e multas pagos', 'despesa', 'despesas_financeiras', true),
  entry(20, 'irpj_csll', 'IRPJ e CSLL', 'despesa', 'impostos_sobre_lucro'),
  entry(21, 'compra_equipamentos', 'Compra de equipamentos', 'despesa', 'investimentos'),
  entry(22, 'retiradas', 'Retirada dos sócios', 'despesa', 'retiradas', true),
]);

/** Conta que toda empresa ganha: "Caixa da empresa", padrão, saldo inicial 0, aberta no dia da empresa (fuso dela). */
export const DEFAULT_BANK_ACCOUNT = Object.freeze({ key: 'caixa', name: 'Caixa da empresa', kind: 'caixa' as const });

export const DEFAULT_CATEGORY_ID_INFO = 'dz23:f3:finance-default-category:v1';
export const DEFAULT_ACCOUNT_ID_INFO = 'dz23:f3:finance-default-account:v1';

/** Autor das linhas criadas pelos padrões (no banco e na memória). */
export const FINANCE_DEFAULTS_ACTOR = 'sistema:padroes-financeiro-f3';

type Scope = { tenantId: string; companyId: string };

/** Id da categoria padrão `key` da empresa (o mesmo que o banco calcula em SQL). */
export function defaultCategoryId(scope: Scope, key: string): string {
  return deterministicUuid(DEFAULT_CATEGORY_ID_INFO, [scope.tenantId, scope.companyId, key]);
}

/** Id da conta "Caixa da empresa" da empresa (o mesmo que o banco calcula em SQL). */
export function defaultBankAccountId(scope: Scope): string {
  return deterministicUuid(DEFAULT_ACCOUNT_ID_INFO, [scope.tenantId, scope.companyId, DEFAULT_BANK_ACCOUNT.key]);
}
