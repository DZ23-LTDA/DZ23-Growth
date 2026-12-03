import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_BANK_ACCOUNT,
  DEFAULT_CHART,
  defaultBankAccountId,
  defaultCategoryId,
} from '../api/src/finance/setup/default-chart.js';
import { FinanceSetupError, InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { deterministicUuid } from '../shared/src/deterministic-id.js';
import { DRE_GROUPS } from '../shared/src/finance.js';
import { financeSetupContract } from './helpers/finance-setup-contract.js';

/*
 * F3-B1: plano padrão (default-chart.ts) e o repositório em memória dos cadastros financeiros, com o
 * mesmo contrato do repositório do Postgres (helpers/finance-setup-contract.ts).
 */
describe('F3-B1: plano padrão do financeiro', () => {
  it('22 categorias na ordem do plano: 5 receitas e 17 despesas, grupos do DRE válidos e chaves únicas', () => {
    expect(DEFAULT_CHART).toHaveLength(22);
    expect(DEFAULT_CHART.filter((entry) => entry.kind === 'receita')).toHaveLength(5);
    expect(DEFAULT_CHART.filter((entry) => entry.kind === 'despesa')).toHaveLength(17);
    expect(DEFAULT_CHART.map((entry) => entry.position)).toEqual(DEFAULT_CHART.map((_, index) => index + 1));
    expect(new Set(DEFAULT_CHART.map((entry) => entry.key)).size).toBe(22);
    expect(new Set(DEFAULT_CHART.map((entry) => entry.name.toLowerCase())).size).toBe(22);
    for (const entry of DEFAULT_CHART) {
      expect((DRE_GROUPS as readonly string[]).includes(entry.dreGroup), entry.key).toBe(true);
      expect(entry.key, entry.key).toMatch(/^[a-z0-9_]{1,40}$/u);
    }
    expect(Object.isFrozen(DEFAULT_CHART)).toBe(true);
  });

  it('chaves de sistema do plano (as que o razão e a cobrança procuram)', () => {
    const systemKeys = Object.fromEntries(DEFAULT_CHART.filter((entry) => entry.systemKey).map((entry) => [entry.systemKey, [entry.name, entry.dreGroup]]));
    expect(systemKeys).toEqual({
      vendas_produtos: ['Vendas de produtos', 'receita_bruta'],
      servicos: ['Prestação de serviços', 'receita_bruta'],
      juros_recebidos: ['Juros e multas recebidos', 'receitas_financeiras'],
      descontos_obtidos: ['Descontos obtidos', 'receitas_financeiras'],
      descontos_concedidos: ['Descontos concedidos', 'despesas_financeiras'],
      comissoes: ['Comissões de vendas', 'despesas_operacionais'],
      tarifas: ['Tarifas bancárias', 'despesas_financeiras'],
      juros_pagos: ['Juros e multas pagos', 'despesas_financeiras'],
      retiradas: ['Retirada dos sócios', 'retiradas'],
    });
    for (const entry of DEFAULT_CHART.filter((item) => item.systemKey)) expect(entry.key).toBe(entry.systemKey);
  });

  it('ids por HKDF: estáveis, por empresa e por chave; a conta padrão é "Caixa da empresa"', () => {
    const scope = { tenantId: 'inquilino-1', companyId: 'empresa-1' };
    expect(defaultCategoryId(scope, 'tarifas')).toBe(deterministicUuid('dz23:f3:finance-default-category:v1', ['inquilino-1', 'empresa-1', 'tarifas']));
    expect(defaultCategoryId(scope, 'tarifas')).not.toBe(defaultCategoryId({ ...scope, companyId: 'empresa-2' }, 'tarifas'));
    expect(defaultBankAccountId(scope)).toBe(deterministicUuid('dz23:f3:finance-default-account:v1', ['inquilino-1', 'empresa-1', 'caixa']));
    expect(DEFAULT_BANK_ACCOUNT).toEqual({ key: 'caixa', name: 'Caixa da empresa', kind: 'caixa' });
  });

  it('erro do repositório: código estável, status HTTP e mensagem em português com próxima ação', () => {
    const error = new FinanceSetupError('FINANCE_SYSTEM_CATEGORY_LOCKED');
    expect(error).toMatchObject({ code: 'FINANCE_SYSTEM_CATEGORY_LOCKED', statusCode: 409, expose: true });
    expect(error.message).toMatch(/categoria do sistema/iu);
    expect(new FinanceSetupError('FINANCE_CATEGORY_NOT_FOUND').statusCode).toBe(404);
    expect(new FinanceSetupError('FINANCE_SETUP_INVALID', 'Nome obrigatório.').message).toBe('Nome obrigatório.');
  });
});

describe('F3-B1: FinanceSetupRepository em memória', () => {
  const repository = new InMemoryFinanceSetupRepository();
  const scopes = { a: { tenantId: randomUUID(), companyId: randomUUID() }, b: { tenantId: randomUUID(), companyId: randomUUID() } };
  financeSetupContract(() => ({
    repository,
    run: (_scope, work) => work(undefined),
    provision: (scope) => repository.provisionDefaults(scope),
  }), () => scopes);

  it('devolve cópias: mexer no objeto devolvido não muda o guardado', async () => {
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await repository.provisionDefaults(scope);
    const [first] = await repository.listCategories(undefined, scope);
    first!.name = 'Alterado fora';
    const [again] = await repository.listCategories(undefined, scope);
    expect(again!.name).toBe(DEFAULT_CHART[0]!.name);
  });
});
