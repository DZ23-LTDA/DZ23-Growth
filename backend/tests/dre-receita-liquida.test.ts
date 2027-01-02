import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { buildDreReport, withSaleTaxes } from '../api/src/finance/dre/dre-layout.js';
import { DEFAULT_DRE_LINES } from '../api/src/finance/dre/default-layout.js';
import { DreService, inMemoryDreBackend, saleTaxesSince } from '../api/src/finance/dre/dre.service.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId, financeSystemCategoryId } from '../api/src/finance/setup/index.js';
import { saleTaxesNotes } from '../api/src/reports/library/dre.report.js';
import { NET_REVENUE_SINCE, netRevenuePeriod } from '../api/src/reports/library/sales-taxes.reader.js';

import type { InMemoryDreBackend } from '../api/src/finance/dre/dre.service.js';
import type { DreAggregateRow } from '../api/src/finance/dre/dre.types.js';

/* A DRE gerencial tira da receita o ICMS, o PIS e a Cofins das notas de venda, uma vez só. */
const scope = { tenantId: randomUUID(), companyId: randomUUID() };
const id = (key: string) => defaultCategoryId(scope, key);
const row = (key: string, month: string, amountCents: number, dreGroup: DreAggregateRow['dreGroup']): DreAggregateRow => ({ categoryId: id(key), month, amountCents, dreGroup });
const JANUARY = [{ month: '2027-01', cents: 38_378 }];
const SALE = row('vendas_produtos', '2027-01', 150_000, 'receita_bruta');
const added = (rows: DreAggregateRow[], months: Array<{ month: string; cents: number }> = JANUARY, purchaseCredits: Array<{ month: string; cents: number }> = [], from = '2027-01') =>
  withSaleTaxes(scope, from, rows, { months, purchaseCredits }).added;

describe('DRE: receita líquida dos impostos da venda', () => {
  it('sem nada lançado à mão, o imposto das notas entra inteiro nas deduções do mês', () => {
    const { rows } = withSaleTaxes(scope, '2027-01', [SALE], { months: JANUARY, purchaseCredits: [] });
    expect(rows).toEqual([SALE, { categoryId: id('impostos_vendas'), month: '2027-01', amountCents: -38_378, dreGroup: 'deducoes' }]);
    const report = buildDreReport({ basis: 'competencia', from: '2027-01', to: '2027-01', layoutId: randomUUID(), lines: DEFAULT_DRE_LINES, rows, ledgerResultCents: 150_000 - 38_378, partial: false,
      categories: [{ id: id('vendas_produtos'), name: 'Vendas', kind: 'receita', dreGroup: 'receita_bruta' }, { id: id('impostos_vendas'), name: 'Impostos', kind: 'despesa', dreGroup: 'deducoes' }] });
    const total = (key: string) => report.lines.find((line) => line.key === key)?.totalCents;
    expect([total('receita_bruta'), total('receita_liquida'), total('lucro_liquido')]).toEqual([150_000, 111_622, 111_622]);
    expect(report.ledgerCheck.differenceCents).toBe(0);
  });

  it('o que a empresa já lançou como imposto sobre vendas não é descontado de novo: entra só o que falta', () => {
    expect(added([SALE, row('impostos_vendas', '2027-01', -30_000, 'deducoes')])).toEqual({ '2027-01': 8_378 });
    for (const posted of [-38_378, -50_000]) expect(added([SALE, row('impostos_vendas', '2027-01', posted, 'deducoes')])).toEqual({});
    // Estorno que passou do lançado não aumenta o imposto das notas.
    expect(added([SALE, row('impostos_vendas', '2027-01', 5_000, 'deducoes')])).toEqual({ '2027-01': 38_378 });
    // Categoria criada pela empresa no grupo das deduções também conta.
    expect(added([SALE, { categoryId: randomUUID(), month: '2027-01', amountCents: -8_378, dreGroup: 'deducoes' }])).toEqual({ '2027-01': 30_000 });
  });

  it('devolução, despesa e imposto cobrado do cliente não são imposto sobre a venda', () => {
    expect(added([SALE, row('devolucoes', '2027-01', -20_000, 'deducoes'),
      { categoryId: financeSystemCategoryId(scope, 'devolucoes_notas'), month: '2027-01', amountCents: -30_000, dreGroup: 'deducoes' }, row('aluguel', '2027-01', -9_000, 'despesas_operacionais'),
      { categoryId: randomUUID(), month: '2027-01', amountCents: -5_000, dreGroup: 'tributos_cobrados' }])).toEqual({ '2027-01': 38_378 });
  });

  it('o mês em que a devolução passou da venda devolve imposto', () => {
    expect(added([SALE], [...JANUARY, { month: '2027-02', cents: -1_800 }, { month: '2027-03', cents: 0 }])).toEqual({ '2027-01': 38_378, '2027-02': -1_800 });
  });

  it('a regra vale para venda de 2027 em diante: 2026 continua como foi publicado', () => {
    expect(NET_REVENUE_SINCE).toBe('2027-01-01');
    expect(netRevenuePeriod({ from: '2026-11-01', to: '2026-12-31' })).toBeNull();
    expect(netRevenuePeriod({ from: '2026-12-01', to: '2027-01-31' })).toEqual({ from: '2027-01-01', to: '2027-01-31' });
    expect(netRevenuePeriod({ from: '2027-02-01', to: '2027-02-28' })).toEqual({ from: '2027-02-01', to: '2027-02-28' });
  });
});

/* Compra de 1.000,00 com ICMS de 18 % e venda de 1.500,00 com ICMS de 18 %: o lucro da DRE é a margem da venda, com a guia lançada ou não. */
describe('DRE: margem e lucro da mesma venda saem da mesma conta', () => {
  const purchase = (month: string) => row('custo_mercadorias', month, -100_000, 'custos');
  const sale = (month: string) => row('vendas_produtos', month, 150_000, 'receita_bruta');
  const guide = (month: string, cents: number) => row('impostos_vendas', month, -cents, 'deducoes');
  type Case = { name: string; tax: number; credit: number; margin: number };
  const CASES: Case[] = [
    // Real: ICMS 270,00 + PIS 20,30 + Cofins 93,48; crédito 180,00 + 13,53 + 62,32; estoque 744,15.
    { name: 'Lucro Real', tax: 38_378, credit: 25_585, margin: 150_000 - 38_378 - 74_415 },
    // Presumido: ICMS 270,00 + PIS e Cofins de 3,65 % sobre 1.230,00; crédito só do ICMS; estoque 820,00.
    { name: 'Lucro Presumido', tax: 31_490, credit: 18_000, margin: 150_000 - 31_490 - 82_000 },
    // Simples: nada destacado e nada recuperado. A guia única só conta quando lançada.
    { name: 'Simples', tax: 0, credit: 0, margin: 50_000 },
  ];
  const profits = (rows: DreAggregateRow[], tax: number, credit: number, [sold, bought]: [string, string], from = '2027-01') => {
    const all = withSaleTaxes(scope, from, rows, { months: [{ month: sold, cents: tax }], purchaseCredits: [{ month: bought, cents: credit }] }).rows;
    return (month?: string) => all.filter((item) => month === undefined || item.month === month).reduce((sum, item) => sum + item.amountCents, 0);
  };

  it('os números do exemplo: 372,07 no Real e 365,10 no Presumido', () => {
    expect(CASES.map((one) => one.margin)).toEqual([37_207, 36_510, 50_000]);
  });
  it.each(CASES)('$name: sem guia, só com parte dela e com a guia inteira, no mesmo mês', ({ tax, credit, margin }) => {
    const net = tax - credit;
    for (const paid of [0, Math.floor(net / 3), net]) expect(profits([sale('2027-01'), purchase('2027-01'), ...(paid > 0 ? [guide('2027-01', paid)] : [])], tax, credit, ['2027-01', '2027-01'])()).toBe(margin);
  });
  it.each(CASES.slice(0, 2))('$name: com o mês da venda fechado, a guia lançada no seguinte não é descontada de novo', ({ tax, credit, margin }) => {
    const rows = [sale('2027-01'), purchase('2027-01'), guide('2027-02', tax - credit)];
    const of = profits(rows, tax, credit, ['2027-01', '2027-01']);
    expect([of('2027-01'), of('2027-02')]).toEqual([margin, 0]);
    // O mês seguinte aberto sozinho mostra o mesmo.
    expect(profits(rows, tax, credit, ['2027-01', '2027-01'], '2027-02')()).toBe(0);
  });
  it.each(CASES.slice(0, 2))('$name: compra em janeiro e venda em fevereiro; o crédito passa de um mês para o outro', ({ tax, credit, margin }) => {
    for (const rows of [[], [guide('2027-02', tax - credit)], [guide('2027-03', tax - credit)]]) {
      const of = profits([purchase('2027-01'), sale('2027-02'), ...rows], tax, credit, ['2027-02', '2027-01']);
      expect([of('2027-01'), of()]).toEqual([credit - 100_000, margin]);
    }
  });
  it('a guia maior que o imposto do mês vale inteira, e a sobra não apaga o imposto do mês seguinte', () => {
    expect(added([guide('2027-01', 50_000)], [...JANUARY, { month: '2027-02', cents: 10_000 }])).toEqual({ '2027-02': 10_000 });
  });
  it('o período de um ano inteiro soma o mesmo que os meses abertos um a um', () => {
    const months = [1, 2, 3, 4].map((at) => ({ month: `2027-0${at}`, cents: at * 7_000 }));
    const credits = [{ month: '2027-01', cents: 20_000 }, { month: '2027-03', cents: 3_000 }];
    const rows = [guide('2027-02', 1_000), guide('2027-04', 30_000)];
    const whole = added(rows, months, credits);
    for (const { month } of months) expect(added(rows.filter((item) => item.month <= month), months.filter((item) => item.month <= month), credits.filter((item) => item.month <= month), month)).toEqual(whole[month] === undefined ? {} : { [month]: whole[month] });
  });
});

describe('DRE: quando o imposto das notas entra', () => {
  let backend: InMemoryDreBackend;
  let dre: DreService<unknown>;
  const period = { from: '2027-01', to: '2027-01' };
  const ALL = { costCenterIds: 'all', bankAccountIds: 'all' } as const;
  beforeEach(async () => {
    const setup = new InMemoryFinanceSetupRepository({});
    await setup.provisionDefaults(scope);
    backend = inMemoryDreBackend({ setup, ledger: new InMemoryFinanceLedgerRepository({ setup }) });
    backend.memory.repository.saleTaxes = { months: JANUARY, purchaseCredits: [], salesWithoutNote: 2 };
    dre = new DreService(backend);
  });

  it('por competência, na empresa inteira: aparece na dedução, no resultado e na conferência, com quanto veio das notas', async () => {
    const report = await dre.report(scope, ALL, { ...period, basis: 'competencia' });
    expect(report.lines.find((line) => line.key === 'lucro_liquido')?.totalCents).toBe(-38_378);
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: -38_378, reportResultCents: -38_378, differenceCents: 0 });
    expect(report.saleTaxes).toEqual({ included: true, addedCents: 38_378, months: { '2027-01': 38_378 }, notesCents: 38_378, purchaseCreditCents: 0, postedCents: 0, salesWithoutNote: 2 });
  });

  it('com guia lançada, a DRE mostra de onde saiu o imposto e pede para conferir outra dedução', () => {
    const [notice] = saleTaxesNotes({ included: true, addedCents: 2_793, months: {}, notesCents: 38_378, purchaseCreditCents: 25_585, postedCents: 10_000, salesWithoutNote: 0 });
    expect(notice?.replace(/\u00a0/gu, ' ')).toBe('Confira as deduções: foram lançados R$ 100,00 de imposto sobre vendas. Pelas notas, o ICMS, o PIS e a Cofins do período são R$ 383,78, menos R$ 255,85 de crédito das compras: R$ 127,93. '
      + 'O lançado vale como esse imposto, e a DRE acertou R$ 27,93. Se no lançado há outra dedução, como o ISS, o imposto das notas ficou menor do que é.');
    expect(saleTaxesNotes({ included: true, addedCents: 0, months: {}, notesCents: 0, purchaseCreditCents: 0, postedCents: 0, salesWithoutNote: 0 })).toEqual([]);
  });

  it('a busca para trás vai até um ano, sem passar do começo da regra', () => {
    expect(['2027-01-01', '2027-03-01', '2029-03-01'].map(saleTaxesSince)).toEqual(['2027-01-01', '2027-01-01', '2028-03-01']);
  });

  it('por caixa, o imposto conta quando é pago: nada entra pelas notas', async () => {
    const report = await dre.report(scope, ALL, { ...period, basis: 'caixa' });
    expect(report.ledgerCheck.reportResultCents).toBe(0);
    expect(report).not.toHaveProperty('saleTaxes');
  });

  it('por centro de custo a nota não se reparte: o imposto fica fora, e a DRE diz isso', async () => {
    const center = randomUUID();
    for (const report of [await dre.report(scope, ALL, { ...period, basis: 'competencia', costCenterIds: [center] }), await dre.report(scope, { ...ALL, costCenterIds: [center] }, { ...period, basis: 'competencia' })]) {
      expect(report.ledgerCheck.reportResultCents).toBe(0);
      expect(report.saleTaxes).toEqual({ included: false, addedCents: 0, months: {}, notesCents: 0, purchaseCreditCents: 0, postedCents: 0, salesWithoutNote: 0 });
    }
  });

  it('período que termina em 2026 sai igual ao que sempre saiu', async () => {
    backend.memory.repository.saleTaxes = { months: [], purchaseCredits: [], salesWithoutNote: 0 };
    for (const costCenterIds of [undefined, [randomUUID()]]) expect(await dre.report(scope, ALL, { from: '2026-12', to: '2026-12', basis: 'competencia', ...(costCenterIds ? { costCenterIds } : {}) })).not.toHaveProperty('saleTaxes');
  });
});
