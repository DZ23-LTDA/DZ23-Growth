import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { buildDreReport, withSaleTaxes } from '../api/src/finance/dre/dre-layout.js';
import { DEFAULT_DRE_LINES } from '../api/src/finance/dre/default-layout.js';
import { DreService, inMemoryDreBackend, saleTaxesSince } from '../api/src/finance/dre/dre.service.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId, financeSystemCategoryId } from '../api/src/finance/setup/index.js';
import { saleTaxesNotes } from '../api/src/reports/library/dre.report.js';
import { NET_REVENUE_SINCE, netRevenuePeriod } from '../api/src/reports/library/sales-taxes.reader.js';
import { NO_OPEN_TAXES, nextOpenTaxes, openTaxes } from '../api/src/reports/reconciliation/raw-totals.reader.js';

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
  it('guia paga num mês em que o crédito das compras passa do imposto das vendas: 744,14 nos três meses, com a guia ou sem ela', () => {
    const sales = [sale('2027-01'), purchase('2027-01'), purchase('2027-02'), sale('2027-03')];
    const facts = { months: [{ month: '2027-01', cents: 38_378 }, { month: '2027-03', cents: 38_378 }], purchaseCredits: [{ month: '2027-01', cents: 25_585 }, { month: '2027-02', cents: 25_585 }] };
    // Sem guia, no mês da venda, no seguinte, e dois meses depois, com fevereiro sem venda no meio.
    for (const rows of [[], [guide('2027-01', 12_793)], [guide('2027-02', 12_793)], [guide('2027-03', 12_793)], [guide('2027-04', 12_793)]]) {
      const all = withSaleTaxes(scope, '2027-01', [...sales, ...rows], facts).rows;
      const of = (month?: string) => all.filter((item) => month === undefined || item.month === month).reduce((sum, item) => sum + item.amountCents, 0);
      expect([of('2027-01'), of('2027-02'), of('2027-03'), of()]).toEqual([37_207, -74_415, 111_622, 74_414]);
    }
  });
  it('em qualquer sequência de vendas, compras, devoluções e guias em atraso, cada mês desconta o imposto das notas dele, e a conferência diária chega ao mesmo', () => {
    let seed = 20_270_102;
    const draw = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * limit); };
    for (let round = 0; round < 3_000; round += 1) {
      const names = Array.from({ length: 8 }, (_, at) => `2027-0${at + 1}`);
      const notes = names.map(() => (draw(4) === 0 ? 0 : draw(60_000) - 8_000));
      const credits = names.map(() => (draw(3) === 0 ? 0 : draw(60_000)));
      // A guia de cada mês é o imposto menos o crédito que sobrou, paga de zero a três meses depois; uma parte fica sem pagar.
      const paid = names.map(() => 0);
      let credit = 0;
      notes.forEach((cents, at) => {
        const net = cents - credits[at]! - credit;
        credit = Math.max(0, -net);
        const when = at + draw(4);
        if (net > 0 && when < names.length) paid[when] = paid[when]! + (draw(5) === 0 ? Math.floor(net / 2) : net);
      });
      const months = names.map((month, at) => ({ month, cents: notes[at]! }));
      const result = added(names.map((month, at) => guide(month, paid[at]!)), months, names.map((month, at) => ({ month, cents: credits[at]! })));
      const shown = names.map((month, at) => (result[month] ?? 0) + paid[at]!);
      expect(shown).toEqual(names.map((_, at) => notes[at]! - credits[at]!));
      let open = NO_OPEN_TAXES;
      const checked = names.map((_, at) => {
        const next = nextOpenTaxes(open, { notes: BigInt(notes[at]!), credits: BigInt(credits[at]!), posted: BigInt(paid[at]!) });
        const missing = openTaxes(next) - openTaxes(open);
        open = next;
        return Number(missing) + paid[at]!;
      });
      expect(checked).toEqual(shown);
    }
  });
  it('a conferência diária tem conta própria: com a da DRE alterada, as duas deixam de bater', () => {
    const months = [{ notes: 38_378n, credits: 25_585n, posted: 0n }, { notes: 0n, credits: 25_585n, posted: 12_793n }];
    const checked = openTaxes(months.reduce(nextOpenTaxes, NO_OPEN_TAXES));
    // A DRE que esquecesse a guia de fevereiro deixaria −127,92 em aberto; a conferência deixa −255,85.
    expect(checked).toBe(-25_585n);
    expect(Object.values(added([guide('2027-02', 12_793)], [{ month: '2027-01', cents: 38_378 }], [{ month: '2027-01', cents: 25_585 }, { month: '2027-02', cents: 25_585 }])).reduce((sum, cents) => sum + cents, 0)).toBe(Number(checked));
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
  const ALL = { costCenterIds: 'all', bankAccountIds: 'all', businessUnitIds: 'all' } as const;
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

  it('CBS e IBS a recuperar das compras saem da despesa para os tributos fora do resultado, só nos meses do período, sem entrar na conta da guia', async () => {
    const supplies = defaultCategoryId(scope, 'custo_mercadorias');
    const credit = (month: string, cents: number) => ({ month, cents, categoryId: supplies, dreGroup: 'custos' as const });
    backend.memory.repository.saleTaxes = { months: JANUARY, purchaseCredits: [], reformCredits: [credit('2026-12', 999), credit('2027-01', 8_610), credit('2027-01', -4_305)], salesWithoutNote: 0 };
    const report = await dre.report(scope, ALL, { ...period, basis: 'competencia' });
    const line = (key: string) => report.lines.find((item) => item.key === key)?.totalCents;
    expect([line('tributos_cobrados'), line('lucro_liquido')]).toEqual([-4_305, -38_378 + 4_305]);
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: -34_073, reportResultCents: -34_073, differenceCents: 0 });
    expect(report.saleTaxes).toMatchObject({ addedCents: 38_378, reformCreditCents: 4_305 });
    expect(saleTaxesNotes(report.saleTaxes).map((text) => text.replace(/\u00a0/gu, ' '))).toEqual(['CBS e IBS a recuperar das compras: R$ 43,05 saíram da despesa e abatem os impostos cobrados do cliente, fora do resultado.']);
  });

  it('a contagem de vendas sem nota vai com as unidades da pessoa, e quem não vê todas fica sabendo; os valores são os mesmos', async () => {
    const asked: unknown[] = [];
    const read = backend.memory.repository.salesTaxes.bind(backend.memory.repository);
    backend.memory.repository.salesTaxes = ((...args: unknown[]) => { asked.push(args.at(-1)); return read(); }) as typeof backend.memory.repository.salesTaxes;
    const unit = randomUUID();
    const [whole, mine, none] = [await dre.report(scope, ALL, { ...period, basis: 'competencia' }), await dre.report(scope, { ...ALL, businessUnitIds: [unit] }, { ...period, basis: 'competencia' }),
      await dre.report(scope, { costCenterIds: 'all', bankAccountIds: 'all' }, { ...period, basis: 'competencia' })];
    expect(asked).toEqual(['all', [unit], []]);
    expect(whole.saleTaxes).not.toHaveProperty('salesWithoutNoteByUnit');
    for (const report of [mine, none]) expect(report).toMatchObject({ lines: whole.lines, saleTaxes: { addedCents: 38_378, salesWithoutNoteByUnit: true } });
    const notice = 'O aviso de venda sem nota autorizada conta só as vendas das unidades que o seu acesso alcança.';
    expect([saleTaxesNotes(mine.saleTaxes).at(-1), saleTaxesNotes({ ...mine.saleTaxes!, salesWithoutNote: 0 }).at(-1)]).toEqual([notice, notice]);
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
