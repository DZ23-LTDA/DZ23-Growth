import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { DEFAULT_BANK_ACCOUNT, DEFAULT_CHART, defaultBankAccountId, defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { businessToday } from '../../shared/src/finance.js';

import type { FinanceScope, FinanceSetupRepository } from '../../api/src/finance/setup/index.js';

/*
 * F3-B1: contrato do FinanceSetupRepository, rodado contra o repositório em memória
 * (finance-setup-repository.test.ts) e contra o do Postgres como dz23_app
 * (f3-cadastros-financeiros.integration.test.ts). Os dois têm de se comportar igual.
 */
export type FinanceSetupHarness = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a transação é do repositório testado
  repository: FinanceSetupRepository<any>;
  /** Uma transação no escopo da empresa (no banco: withTenantScope). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- idem
  run<T>(scope: FinanceScope, work: (tx: any) => Promise<T>): Promise<T>;
  /** Roda os padrões da empresa (no banco: dz23_private.f3_provision_finance_defaults como dz23_app). */
  provision(scope: FinanceScope): Promise<void>;
};

const actor = 'usuario-b1';

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
  return 'NO_ERROR';
}

export function financeSetupContract(harness: () => FinanceSetupHarness, scopes: () => { a: FinanceScope; b: FinanceScope }): void {
  const list = (scope: FinanceScope) => harness().run(scope, (tx) => harness().repository.listCategories(tx, scope));

  it('padrões: 22 categorias (ids por HKDF), a conta "Caixa da empresa" padrão e as configurações; rodar de novo não duplica', async () => {
    const { a } = scopes();
    await harness().provision(a);
    await harness().provision(a);
    const categories = await list(a);
    expect(categories).toHaveLength(22);
    expect(categories.map((category) => category.id).sort()).toEqual(DEFAULT_CHART.map((entry) => defaultCategoryId(a, entry.key)).sort());
    for (const entry of DEFAULT_CHART) {
      const category = categories.find((item) => item.id === defaultCategoryId(a, entry.key));
      expect(category, entry.key).toMatchObject({ name: entry.name, kind: entry.kind, dreGroup: entry.dreGroup, systemKey: entry.systemKey,
        position: entry.position, parentId: null, active: true });
    }
    const accounts = await harness().run(a, (tx) => harness().repository.listBankAccounts(tx, a));
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ id: defaultBankAccountId(a), name: DEFAULT_BANK_ACCOUNT.name, kind: 'caixa', isDefault: true, active: true,
      openingBalanceCents: 0, openingDate: businessToday() });
    const settings = await harness().run(a, (tx) => harness().repository.getSettings(tx, a));
    expect(settings).toMatchObject({ defaultFineBp: 200, defaultInterestMonthlyBp: 100, posCashAccountId: null, posCardAccountId: null,
      chargesAccountId: null, paymentBatchAccountId: null });
    expect((await harness().run(a, (tx) => harness().repository.categoryBySystemKey(tx, a, 'tarifas'))).id).toBe(defaultCategoryId(a, 'tarifas'));
    expect(await codeOf(harness().run(a, (tx) => harness().repository.categoryBySystemKey(tx, a, 'nao_existe')))).toBe('FINANCE_SYSTEM_CATEGORY_MISSING');
    const income = await harness().run(a, (tx) => harness().repository.listCategories(tx, a, { kind: 'receita' }));
    expect(income.map((category) => category.name)).toEqual(DEFAULT_CHART.filter((entry) => entry.kind === 'receita').map((entry) => entry.name));
  });

  it('isolamento: a empresa B não lê nem grava categoria, centro ou conta da A', async () => {
    const { a, b } = scopes();
    await harness().provision(a);
    await harness().provision(b);
    const fromA = await harness().run(a, (tx) => harness().repository.saveCategory(tx, a, { name: 'Só da A', kind: 'despesa', dreGroup: 'despesas_operacionais' }, actor));
    const centerA = await harness().run(a, (tx) => harness().repository.saveCostCenter(tx, a, { name: 'Centro só da A' }, actor));
    const listB = await list(b);
    expect(listB.some((category) => category.id === fromA.id)).toBe(false);
    expect(listB.every((category) => DEFAULT_CHART.some((entry) => defaultCategoryId(b, entry.key) === category.id))).toBe(true);
    expect(await codeOf(harness().run(b, (tx) => harness().repository.saveCategory(tx, b, { id: fromA.id, name: 'Invadida' }, actor)))).toBe('FINANCE_CATEGORY_NOT_FOUND');
    expect(await codeOf(harness().run(b, (tx) => harness().repository.saveCategory(tx, b, { name: 'Filha', kind: 'despesa', dreGroup: 'custos', parentId: fromA.id }, actor))))
      .toBe('FINANCE_CATEGORY_PARENT_NOT_FOUND');
    expect(await codeOf(harness().run(b, (tx) => harness().repository.saveCostCenter(tx, b, { id: centerA.id, name: 'Invadido' }, actor)))).toBe('FINANCE_COST_CENTER_NOT_FOUND');
    expect(await codeOf(harness().run(b, (tx) => harness().repository.saveSettings(tx, b, { chargesAccountId: defaultBankAccountId(a) }, actor))))
      .toBe('FINANCE_SETTINGS_ACCOUNT_INVALID');
    const unknown = await harness().run(b, (tx) => harness().repository.unknownIds(tx, b, {
      categoryIds: [fromA.id, defaultCategoryId(b, 'tarifas')],
      costCenterIds: [centerA.id],
      bankAccountIds: [defaultBankAccountId(a), defaultBankAccountId(b), 'nao-e-uuid'],
    }));
    expect(unknown).toEqual([
      { field: 'categoryIds', id: fromA.id },
      { field: 'costCenterIds', id: centerA.id },
      { field: 'bankAccountIds', id: defaultBankAccountId(a) },
      { field: 'bankAccountIds', id: 'nao-e-uuid' },
    ]);
  });

  it('hierarquia: filha do mesmo tipo; ciclo A→B→A, profundidade acima de 3 e pai de outro tipo são recusados', async () => {
    const { a } = scopes();
    await harness().provision(a);
    const save = (input: Parameters<FinanceSetupHarness['repository']['saveCategory']>[2]) =>
      harness().run(a, (tx) => harness().repository.saveCategory(tx, a, input, actor));
    const level1 = await save({ name: 'Pessoal', kind: 'despesa', dreGroup: 'despesas_operacionais' });
    const level2 = await save({ name: 'Benefícios', kind: 'despesa', dreGroup: 'despesas_operacionais', parentId: level1.id });
    const level3 = await save({ name: 'Vale-transporte', kind: 'despesa', dreGroup: 'despesas_operacionais', parentId: level2.id });
    expect(level3).toMatchObject({ parentId: level2.id, createdBy: actor });
    expect(await codeOf(save({ name: 'Quarto nível', kind: 'despesa', dreGroup: 'despesas_operacionais', parentId: level3.id }))).toBe('FINANCE_CATEGORY_DEPTH');
    expect(await codeOf(save({ id: level1.id, parentId: level2.id }))).toBe('FINANCE_CATEGORY_CYCLE');
    expect(await codeOf(save({ id: level1.id, parentId: level1.id }))).toBe('FINANCE_CATEGORY_CYCLE');
    // Subárvore de 3 níveis não cabe embaixo de outra categoria.
    const other = await save({ name: 'Ocupação', kind: 'despesa', dreGroup: 'despesas_operacionais' });
    expect(await codeOf(save({ id: level1.id, parentId: other.id }))).toBe('FINANCE_CATEGORY_DEPTH');
    // Pai receita com filha despesa; e trocar o tipo do pai que tem filha.
    expect(await codeOf(save({ name: 'Despesa embaixo de receita', kind: 'despesa', dreGroup: 'custos', parentId: defaultCategoryId(a, 'servicos') })))
      .toBe('FINANCE_CATEGORY_KIND_MISMATCH');
    expect(await codeOf(save({ id: level2.id, kind: 'receita' }))).toBe('FINANCE_CATEGORY_KIND_MISMATCH');
    expect(await codeOf(save({ name: 'Pai inexistente', kind: 'despesa', dreGroup: 'custos', parentId: randomUUID() }))).toBe('FINANCE_CATEGORY_PARENT_NOT_FOUND');
    // Nome único por (empresa, pai), sem diferenciar maiúsculas e espaços; com outro pai, pode.
    expect(await codeOf(save({ name: '  pessoal ', kind: 'despesa', dreGroup: 'custos' }))).toBe('FINANCE_CATEGORY_NAME_DUPLICATE');
    expect(await save({ name: 'Pessoal', kind: 'despesa', dreGroup: 'custos', parentId: other.id })).toMatchObject({ parentId: other.id });
    expect(await codeOf(save({ name: '   ', kind: 'despesa', dreGroup: 'custos' }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(save({ name: 'Sem grupo', kind: 'despesa', dreGroup: 'nao_existe' as never }))).toBe('FINANCE_SETUP_INVALID');
    const moved = await save({ id: level3.id, parentId: null, name: 'Vale-transporte (raiz)' });
    expect(moved).toMatchObject({ parentId: null, name: 'Vale-transporte (raiz)', updatedBy: actor, createdBy: actor });
  });

  it('categoria de sistema: renomeia, mas não muda tipo, grupo do DRE nem é desativada', async () => {
    const { a } = scopes();
    await harness().provision(a);
    const id = defaultCategoryId(a, 'tarifas');
    const save = (input: Parameters<FinanceSetupHarness['repository']['saveCategory']>[2]) =>
      harness().run(a, (tx) => harness().repository.saveCategory(tx, a, input, actor));
    expect(await codeOf(save({ id, kind: 'receita' }))).toBe('FINANCE_SYSTEM_CATEGORY_LOCKED');
    expect(await codeOf(save({ id, dreGroup: 'custos' }))).toBe('FINANCE_SYSTEM_CATEGORY_LOCKED');
    expect(await codeOf(save({ id, active: false }))).toBe('FINANCE_SYSTEM_CATEGORY_LOCKED');
    expect(await save({ id, name: 'Tarifas do banco' })).toMatchObject({ id, name: 'Tarifas do banco', systemKey: 'tarifas', dreGroup: 'despesas_financeiras' });
    // Categoria comum do plano padrão pode ser desativada.
    expect(await save({ id: defaultCategoryId(a, 'marketing'), active: false })).toMatchObject({ active: false });
    expect((await harness().run(a, (tx) => harness().repository.listCategories(tx, a, { active: true }))).some((item) => item.id === defaultCategoryId(a, 'marketing'))).toBe(false);
  });

  it('centros de custo: cria, nome e código únicos, edita e desativa', async () => {
    const { a } = scopes();
    const save = (input: Parameters<FinanceSetupHarness['repository']['saveCostCenter']>[2]) =>
      harness().run(a, (tx) => harness().repository.saveCostCenter(tx, a, input, actor));
    const loja = await save({ name: 'Loja Centro', code: 'LC' });
    expect(loja).toMatchObject({ name: 'Loja Centro', code: 'LC', active: true, createdBy: actor });
    expect(await codeOf(save({ name: 'loja centro' }))).toBe('FINANCE_COST_CENTER_NAME_DUPLICATE');
    expect(await codeOf(save({ name: 'Outra loja', code: 'lc' }))).toBe('FINANCE_COST_CENTER_CODE_DUPLICATE');
    expect(await codeOf(save({ name: '' }))).toBe('FINANCE_SETUP_INVALID');
    expect(await save({ id: loja.id, name: 'Loja do Centro', active: false })).toMatchObject({ id: loja.id, name: 'Loja do Centro', active: false, updatedBy: actor });
    const active = await harness().run(a, (tx) => harness().repository.listCostCenters(tx, a, { active: true }));
    expect(active.some((center) => center.id === loja.id)).toBe(false);
    expect(await codeOf(save({ id: randomUUID(), name: 'Não existe' }))).toBe('FINANCE_COST_CENTER_NOT_FOUND');
  });

  it('contas: segunda conta padrão troca a padrão (nunca duas); a padrão não é desativada; banco com 3 dígitos; saldo em centavos seguros', async () => {
    const { a } = scopes();
    await harness().provision(a);
    const save = (input: Parameters<FinanceSetupHarness['repository']['saveBankAccount']>[2]) =>
      harness().run(a, (tx) => harness().repository.saveBankAccount(tx, a, input, actor));
    const itau = await save({ name: 'Itaú PJ', kind: 'corrente', bankCode: '341', branch: '0001', accountNumber: '12345-6',
      openingBalanceCents: -150_00, openingDate: '2027-01-01' });
    expect(itau).toMatchObject({ isDefault: false, active: true, openingBalanceCents: -15000, openingDate: '2027-01-01', bankCode: '341' });
    const promoted = await save({ id: itau.id, isDefault: true });
    expect(promoted.isDefault).toBe(true);
    const accounts = await harness().run(a, (tx) => harness().repository.listBankAccounts(tx, a));
    expect(accounts.filter((account) => account.isDefault).map((account) => account.id)).toEqual([itau.id]);
    expect(await codeOf(save({ id: itau.id, active: false }))).toBe('FINANCE_BANK_ACCOUNT_DEFAULT_INACTIVE');
    expect(await codeOf(save({ name: 'Banco ruim', kind: 'corrente', bankCode: '34', openingDate: '2027-01-01' }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(save({ name: 'Tipo ruim', kind: 'cofre' as never, openingDate: '2027-01-01' }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(save({ name: 'Data ruim', kind: 'caixa', openingDate: '2027-02-30' }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(save({ name: 'Saldo ruim', kind: 'caixa', openingDate: '2027-01-01', openingBalanceCents: 10.5 }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(save({ name: 'Saldo grande', kind: 'caixa', openingDate: '2027-01-01', openingBalanceCents: Number.MAX_SAFE_INTEGER + 2 }))).toBe('FINANCE_SETUP_INVALID');
    // A antiga padrão (Caixa) pode ser desativada agora.
    expect(await save({ id: defaultBankAccountId(a), active: false })).toMatchObject({ isDefault: false, active: false });
    expect(await codeOf(save({ id: randomUUID(), name: 'Não existe' }))).toBe('FINANCE_BANK_ACCOUNT_NOT_FOUND');
  });

  it('configurações: juros e multa de 0 a 10 %, contas só desta empresa e ativas', async () => {
    const { a } = scopes();
    await harness().provision(a);
    const saveSettings = (patch: Parameters<FinanceSetupHarness['repository']['saveSettings']>[2]) =>
      harness().run(a, (tx) => harness().repository.saveSettings(tx, a, patch, actor));
    // A Caixa pode ter sido desativada no caso anterior: usa uma conta ativa nova.
    const caixa = (await harness().run(a, (tx) => harness().repository.saveBankAccount(tx, a,
      { name: 'Caixa do PDV', kind: 'caixa', openingDate: '2027-01-01' }, actor))).id;
    const saved = await saveSettings({ defaultFineBp: 150, defaultInterestMonthlyBp: 0, posCashAccountId: caixa, chargesAccountId: caixa });
    expect(saved).toMatchObject({ defaultFineBp: 150, defaultInterestMonthlyBp: 0, posCashAccountId: caixa, chargesAccountId: caixa,
      posCardAccountId: null, paymentBatchAccountId: null, updatedBy: actor });
    expect(await harness().run(a, (tx) => harness().repository.getSettings(tx, a))).toMatchObject({ defaultFineBp: 150, posCashAccountId: caixa });
    expect(await codeOf(saveSettings({ defaultFineBp: 1001 }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(saveSettings({ defaultInterestMonthlyBp: -1 }))).toBe('FINANCE_SETUP_INVALID');
    expect(await codeOf(saveSettings({ posCardAccountId: randomUUID() }))).toBe('FINANCE_SETTINGS_ACCOUNT_INVALID');
    const inactive = await harness().run(a, (tx) => harness().repository.saveBankAccount(tx, a,
      { name: 'Conta encerrada', kind: 'corrente', openingDate: '2027-01-01', active: false }, actor));
    expect(await codeOf(saveSettings({ paymentBatchAccountId: inactive.id }))).toBe('FINANCE_SETTINGS_ACCOUNT_INVALID');
    expect(await saveSettings({ chargesAccountId: null })).toMatchObject({ chargesAccountId: null, posCashAccountId: caixa });
  });
}
