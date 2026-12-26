import { describe, expect, it } from 'vitest';

import { DEFAULT_DRE_LINES, defaultDreLayoutId, defaultDreLineId } from '../api/src/finance/dre/default-layout.js';
import { buildDreReport, evaluateLayout, grossRevenueCents, validateLayout } from '../api/src/finance/dre/dre-layout.js';
import { DreError, dreDateRange, dreMonths } from '../api/src/finance/dre/dre.types.js';
import { deterministicUuid } from '../shared/src/deterministic-id.js';

import type { DreCategoryInfo, DreLineDraft } from '../api/src/finance/dre/dre.types.js';

/*
 * F3-B7: o DRE gerencial sem banco — validação do layout (chave repetida, fórmula com chave que não
 * existe ou circular, categoria em duas linhas), cálculo das linhas (grupos, categorias, fórmulas,
 * título), "Não classificado" e a conferência com o razão (`differenceCents`). O cenário fixo da J2:
 * a receber de 1200,00 em 3 × 400,00 (1ª paga com 2 dias de atraso: 408,27 = 400 + multa 8 + juros
 * 0,27) e despesa de 350,00 paga, tudo em março de 2027.
 */
const CAT = {
  servicos: '00000000-0000-4000-8000-000000000001',
  juros: '00000000-0000-4000-8000-000000000002',
  aluguel: '00000000-0000-4000-8000-000000000003',
  retiradas: '00000000-0000-4000-8000-000000000004',
  custo: '00000000-0000-4000-8000-000000000005',
  nova: '00000000-0000-4000-8000-000000000006',
} as const;

const CATEGORIES: DreCategoryInfo[] = [
  { id: CAT.servicos, name: 'Prestação de serviços', kind: 'receita', dreGroup: 'receita_bruta' },
  { id: CAT.juros, name: 'Juros e multas recebidos', kind: 'receita', dreGroup: 'receitas_financeiras' },
  { id: CAT.aluguel, name: 'Aluguel', kind: 'despesa', dreGroup: 'despesas_operacionais' },
  { id: CAT.retiradas, name: 'Retirada dos sócios', kind: 'despesa', dreGroup: 'retiradas' },
  { id: CAT.custo, name: 'Custo das mercadorias', kind: 'despesa', dreGroup: 'custos' },
  { id: CAT.nova, name: 'Categoria nova', kind: 'despesa', dreGroup: 'outras_despesas' },
];

const line = (over: Partial<DreLineDraft> & Pick<DreLineDraft, 'key' | 'kind'>): DreLineDraft => ({
  label: over.key, dreGroups: null, categoryIds: null, formula: null, showPercent: false, ...over,
});
const sum = (...keys: string[]) => ({ op: 'soma' as const, terms: keys.map((key) => ({ key, sign: 1 as const })) });
const byKey = (report: { lines: Array<{ key: string; totalCents: number }> }) => Object.fromEntries(report.lines.map((row) => [row.key, row.totalCents]));

/** Competência de março/2027 do cenário fixo: receita 120000, juros/multa +827, aluguel −35000. */
const COMPETENCIA = [
  { categoryId: CAT.servicos, month: '2027-03', amountCents: 120_000 },
  { categoryId: CAT.juros, month: '2027-03', amountCents: 827 },
  { categoryId: CAT.aluguel, month: '2027-03', amountCents: -35_000 },
];
/** Caixa de março/2027: recebeu 40827 (40000 + 827) e pagou 35000. */
const CAIXA = [
  { categoryId: CAT.servicos, month: '2027-03', amountCents: 40_000 },
  { categoryId: CAT.juros, month: '2027-03', amountCents: 827 },
  { categoryId: CAT.aluguel, month: '2027-03', amountCents: -35_000 },
];

describe('F3-B7: período do DRE', () => {
  it('meses do período, inclusive, virando o ano; dia final do mês final', () => {
    expect(dreMonths('2026-11', '2027-02')).toEqual(['2026-11', '2026-12', '2027-01', '2027-02']);
    expect(dreMonths('2027-03', '2027-03')).toEqual(['2027-03']);
    expect(dreDateRange('2027-01', '2027-02')).toEqual({ fromDate: '2027-01-01', toDate: '2027-02-28' });
    expect(dreDateRange('2028-02', '2028-02')).toEqual({ fromDate: '2028-02-01', toDate: '2028-02-29' });
  });

  it('fora de ordem → DRE_RANGE_INVALID; mais de 24 meses → DRE_RANGE_TOO_LARGE', () => {
    expect(() => dreMonths('2027-03', '2027-02')).toThrow(expect.objectContaining({ code: 'DRE_RANGE_INVALID', statusCode: 422 }));
    expect(() => dreMonths('2027-13', '2027-12')).toThrow(DreError);
    expect(dreMonths('2026-01', '2027-12')).toHaveLength(24);
    expect(() => dreMonths('2026-01', '2028-01')).toThrow(expect.objectContaining({ code: 'DRE_RANGE_TOO_LARGE' }));
  });
});

describe('F3-B7: validação do layout', () => {
  it('o layout padrão é válido, com as linhas do plano na ordem', () => {
    expect(validateLayout(DEFAULT_DRE_LINES)).toEqual({ ok: true });
    expect(DEFAULT_DRE_LINES.map((row) => row.key)).toEqual([
      'receita_bruta', 'deducoes', 'receita_liquida', 'custos', 'lucro_bruto', 'despesas_operacionais', 'receitas_financeiras',
      'despesas_financeiras', 'outras_receitas_despesas', 'resultado_antes_ir', 'impostos_sobre_lucro', 'lucro_liquido',
      'fora_do_resultado', 'investimentos', 'retiradas',
    ]);
    expect(DEFAULT_DRE_LINES.find((row) => row.key === 'lucro_liquido')).toMatchObject({ kind: 'formula', label: '= Lucro líquido' });
    expect(DEFAULT_DRE_LINES.find((row) => row.key === 'fora_do_resultado')).toMatchObject({ kind: 'titulo', label: 'Fora do resultado' });
  });

  it('ids do padrão por HKDF (os mesmos que o banco calcula)', () => {
    const scope = { tenantId: 't-1', companyId: 'c-1' };
    expect(defaultDreLayoutId(scope)).toBe(deterministicUuid('dz23:f3:dre-default-layout:v1', ['t-1', 'c-1']));
    expect(defaultDreLineId(scope, 'lucro_liquido')).toBe(deterministicUuid('dz23:f3:dre-default-line:v1', ['t-1', 'c-1', 'lucro_liquido']));
  });

  it('fórmula circular → FORMULA_CYCLE (direta e indireta)', () => {
    const direct = [line({ key: 'a', kind: 'formula', formula: sum('a') })];
    expect(validateLayout(direct)).toEqual({ ok: false, errors: [{ key: 'a', code: 'FORMULA_CYCLE' }] });
    const indirect = [
      line({ key: 'receita', kind: 'grupos', dreGroups: ['receita_bruta'] }),
      line({ key: 'x', kind: 'formula', formula: sum('receita', 'y') }),
      line({ key: 'y', kind: 'formula', formula: sum('x') }),
    ];
    const result = validateLayout(indirect);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors.map((error) => error.code)).toContain('FORMULA_CYCLE');
  });

  it('fórmula com chave que não existe (ou que é um título) → FORMULA_UNKNOWN_KEY', () => {
    const lines = [
      line({ key: 'titulo', kind: 'titulo' }),
      line({ key: 'x', kind: 'formula', formula: sum('nao_existe') }),
      line({ key: 'y', kind: 'formula', formula: sum('titulo') }),
    ];
    expect(validateLayout(lines)).toEqual({ ok: false, errors: [{ key: 'x', code: 'FORMULA_UNKNOWN_KEY' }, { key: 'y', code: 'FORMULA_UNKNOWN_KEY' }] });
  });

  it('chave repetida → KEY_DUPLICATE', () => {
    const lines = [line({ key: 'a', kind: 'titulo' }), line({ key: 'a', kind: 'titulo' })];
    expect(validateLayout(lines)).toEqual({ ok: false, errors: [{ key: 'a', code: 'KEY_DUPLICATE' }] });
  });

  it('a mesma categoria em duas linhas (ou o mesmo grupo) → CATEGORY_IN_TWO_LINES', () => {
    const categories = [
      line({ key: 'a', kind: 'categorias', categoryIds: [CAT.aluguel] }),
      line({ key: 'b', kind: 'categorias', categoryIds: [CAT.custo, CAT.aluguel.toUpperCase()] }),
    ];
    expect(validateLayout(categories)).toEqual({ ok: false, errors: [{ key: 'b', code: 'CATEGORY_IN_TWO_LINES' }] });
    const groups = [line({ key: 'a', kind: 'grupos', dreGroups: ['custos'] }), line({ key: 'b', kind: 'grupos', dreGroups: ['custos', 'deducoes'] })];
    expect(validateLayout(groups)).toEqual({ ok: false, errors: [{ key: 'b', code: 'CATEGORY_IN_TWO_LINES' }] });
  });
});

describe('F3-B7: cálculo do layout', () => {
  it('cenário fixo da J2 por competência: receita bruta 120000, despesa operacional −35000, financeiras +827, lucro líquido 85827', () => {
    const report = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines: DEFAULT_DRE_LINES,
      rows: COMPETENCIA, categories: CATEGORIES, ledgerResultCents: 85_827, partial: false });
    const totals = byKey(report);
    expect(totals).toMatchObject({ receita_bruta: 120_000, deducoes: 0, receita_liquida: 120_000, custos: 0, lucro_bruto: 120_000,
      despesas_operacionais: -35_000, receitas_financeiras: 827, despesas_financeiras: 0, resultado_antes_ir: 85_827, lucro_liquido: 85_827 });
    expect(report.lines.find((row) => row.key === 'lucro_liquido')!.months).toEqual({ '2027-03': 85_827 });
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: 85_827, reportResultCents: 85_827, differenceCents: 0 });
    expect(report.unclassified).toMatchObject({ key: 'nao_classificado', label: 'Não classificado', totalCents: 0 });
  });

  it('cenário fixo da J2 por caixa: receita 40000, despesas −35000, financeiras +827, lucro 5827', () => {
    const report = buildDreReport({ basis: 'caixa', from: '2027-03', to: '2027-03', layoutId: 'l', lines: DEFAULT_DRE_LINES,
      rows: CAIXA, categories: CATEGORIES, ledgerResultCents: 5_827, partial: false });
    expect(byKey(report)).toMatchObject({ receita_bruta: 40_000, despesas_operacionais: -35_000, receitas_financeiras: 827, lucro_liquido: 5_827 });
    expect(report.ledgerCheck.differenceCents).toBe(0);
  });

  it('percentual sobre a receita bruta em pontos-base, só nas linhas com showPercent', () => {
    const report = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines: DEFAULT_DRE_LINES,
      rows: COMPETENCIA, categories: CATEGORIES, ledgerResultCents: 85_827, partial: false });
    const percent = Object.fromEntries(report.lines.map((row) => [row.key, row.percentOfRevenueBp]));
    expect(percent.receita_bruta).toBe(10_000);
    expect(percent.despesas_operacionais).toBe(-2_917); // −35000 / 120000 = −29,1666…% → −2917 bp
    expect(percent.lucro_liquido).toBe(7_152); // 85827 / 120000 = 71,5225% → 7152 bp
    expect(percent.fora_do_resultado).toBeNull();
    const empty = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines: DEFAULT_DRE_LINES,
      rows: [], categories: CATEGORIES, ledgerResultCents: 0, partial: false });
    expect(empty.lines.every((row) => row.percentOfRevenueBp === null)).toBe(true);
  });

  it('R-DIN-05: mês fechado usa as linhas de antes; o período com as duas versões mostra as linhas das duas e soma cada mês com a sua', () => {
    const { receita, aluguel } = { receita: COMPETENCIA[0]!.categoryId, aluguel: CAT.aluguel };
    const rows = ['2027-02', '2027-03'].flatMap((month) => [{ categoryId: receita, month, amountCents: 10_001 }, { categoryId: aluguel, month, amountCents: -4_000 }]);
    const before = [line({ key: 'receita_bruta', kind: 'grupos', dreGroups: ['receita_bruta'], showPercent: true }), line({ key: 'despesas', kind: 'grupos', dreGroups: ['despesas_operacionais'], showPercent: true }),
      line({ key: 'lucro_liquido', kind: 'formula', formula: sum('receita_bruta', 'despesas') })];
    const after = [line({ key: 'receita_bruta', label: 'Receita nova', kind: 'grupos', dreGroups: ['receita_bruta'], showPercent: true }), line({ key: 'aluguel', kind: 'categorias', categoryIds: [aluguel] }),
      line({ key: 'lucro_liquido', kind: 'formula', formula: sum('receita_bruta', 'aluguel') })];
    const closed = [{ afterMonth: '0000-00', throughMonth: '2027-02', lines: before }];
    const build = (from: string, to: string, count: number) => buildDreReport({ basis: 'competencia', from, to, layoutId: 'l', lines: after, closed, rows, categories: CATEGORIES, ledgerResultCents: 6_001 * count, partial: false });
    const old = buildDreReport({ basis: 'competencia', from: '2027-02', to: '2027-02', layoutId: 'l', lines: before, rows, categories: CATEGORIES, ledgerResultCents: 6_001, partial: false });
    expect(build('2027-02', '2027-02', 1)).toEqual({ ...old, closedLayoutMonths: ['2027-02'] });
    expect(build('2027-03', '2027-03', 1).lines.map((row) => [row.key, row.totalCents])).toEqual([['receita_bruta', 10_001], ['aluguel', -4_000], ['lucro_liquido', 6_001]]);
    const both = build('2027-02', '2027-03', 2);
    expect(both.lines.map((row) => [row.key, row.label, row.months['2027-02'], row.months['2027-03'], row.totalCents, row.percentOfRevenueBp])).toEqual([
      ['receita_bruta', 'Receita nova', 10_001, 10_001, 20_002, 10_000], ['despesas', 'despesas', -4_000, 0, -4_000, -2_000], ['aluguel', 'aluguel', 0, -4_000, -4_000, null], ['lucro_liquido', 'lucro_liquido', 6_001, 6_001, 12_002, null]]);
    expect([both.ledgerCheck.differenceCents, both.unclassified.totalCents, both.closedLayoutMonths, grossRevenueCents(both, after, closed)]).toEqual([0, 0, ['2027-02'], 20_002]);
    // Voltou a ser igual: não há o que avisar.
    expect(buildDreReport({ basis: 'competencia', from: '2027-02', to: '2027-02', layoutId: 'l', lines: before.map((row) => ({ ...row })), closed, rows, categories: CATEGORIES, ledgerResultCents: 6_001, partial: false })).toEqual(old);
  });

  it('R-F6-86: o meio exato do percentual vai para o par (ADR-0009, NBR 5891), nos dois sinais; o dinheiro não muda', () => {
    // Base 80000: cada 8 centavos = 1 ponto-base.
    const cases: Array<[revenue: number, part: number, bp: number, old: number]> = [
      [80_000, 100, 12, 13], // 12,5 → 12 (a regra antiga dava 13)
      [80_000, 108, 14, 14], // 13,5 → 14 (as duas regras)
      [80_000, -100, -12, -13], // −12,5 → −12
      [80_000, -108, -14, -14], // −13,5 → −14
      [80_000, 4, 0, 1], // 0,5 → 0
      [80_000, 101, 13, 13], // 12,625 → 13 (não é empate)
      [80_000, 99, 12, 12], // 12,375 → 12
      [-80_000, -100, 12, 13], // receita negativa: o sinal continua o da divisão
      [-80_000, 100, -12, -13],
    ];
    for (const [revenue, part, bp, old] of cases) {
      const results = evaluateLayout([
        line({ key: 'receita', kind: 'grupos', dreGroups: ['receita_bruta'], showPercent: true }),
        line({ key: 'custos', kind: 'grupos', dreGroups: ['custos'], showPercent: true }),
      ], { byGroup: new Map([['receita_bruta', new Map([['2027-03', revenue]])], ['custos', new Map([['2027-03', part]])]]), byCategory: new Map() }, ['2027-03']);
      expect(results.map((row) => [row.totalCents, row.percentOfRevenueBp]), `${part} ÷ ${revenue} (antes ${old})`).toEqual([[revenue, 10_000], [part, bp]]);
    }
  });

  it('retirada dos sócios não entra no lucro: aparece em "Retiradas", fora do resultado e da conferência', () => {
    const rows = [...COMPETENCIA, { categoryId: CAT.retiradas, month: '2027-03', amountCents: -10_000 }];
    const report = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines: DEFAULT_DRE_LINES,
      rows, categories: CATEGORIES, ledgerResultCents: 85_827, partial: false });
    expect(byKey(report)).toMatchObject({ lucro_liquido: 85_827, retiradas: -10_000, investimentos: 0 });
    expect(report.ledgerCheck.differenceCents).toBe(0);
  });

  it('categoria numa linha "categorias" sai da linha do seu grupo (não conta duas vezes)', () => {
    const lines = [
      line({ key: 'receita', kind: 'grupos', dreGroups: ['receita_bruta'] }),
      line({ key: 'operacionais', kind: 'grupos', dreGroups: ['despesas_operacionais', 'receitas_financeiras'] }),
      line({ key: 'aluguel', kind: 'categorias', categoryIds: [CAT.aluguel] }),
      line({ key: 'lucro_liquido', kind: 'formula', formula: sum('receita', 'operacionais', 'aluguel') }),
    ];
    const report = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines, rows: COMPETENCIA,
      categories: CATEGORIES, ledgerResultCents: 85_827, partial: false });
    expect(byKey(report)).toEqual({ receita: 120_000, operacionais: 827, aluguel: -35_000, lucro_liquido: 85_827 });
    expect(report.ledgerCheck.differenceCents).toBe(0);
  });

  it('categoria nova sem linha vai para "Não classificado" e a conferência continua zerada', () => {
    const lines = [
      line({ key: 'receita', kind: 'grupos', dreGroups: ['receita_bruta', 'receitas_financeiras'] }),
      line({ key: 'despesas', kind: 'categorias', categoryIds: [CAT.aluguel] }),
      line({ key: 'lucro_liquido', kind: 'formula', formula: sum('receita', 'despesas') }),
    ];
    const rows = [...COMPETENCIA, { categoryId: CAT.nova, month: '2027-03', amountCents: -1_234 }, { categoryId: CAT.retiradas, month: '2027-03', amountCents: -500 }];
    const report = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines, rows,
      categories: CATEGORIES, ledgerResultCents: 85_827 - 1_234, partial: false });
    expect(report.unclassified.totalCents).toBe(-1_734);
    expect(report.unclassified.months).toEqual({ '2027-03': -1_734 });
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: 84_593, reportResultCents: 84_593, differenceCents: 0 });
  });

  it('layout que não fecha (fórmula sem uma linha de resultado) mostra a diferença em vez de esconder', () => {
    const lines = [
      line({ key: 'receita', kind: 'grupos', dreGroups: ['receita_bruta'] }),
      line({ key: 'despesas', kind: 'grupos', dreGroups: ['despesas_operacionais'] }),
      line({ key: 'financeiras', kind: 'grupos', dreGroups: ['receitas_financeiras'] }),
      line({ key: 'lucro_liquido', kind: 'formula', formula: sum('receita', 'despesas') }),
    ];
    const report = buildDreReport({ basis: 'competencia', from: '2027-03', to: '2027-03', layoutId: 'l', lines, rows: COMPETENCIA,
      categories: CATEGORIES, ledgerResultCents: 85_827, partial: false });
    expect(report.ledgerCheck).toEqual({ ledgerResultCents: 85_827, reportResultCents: 85_000, differenceCents: 827 });
  });

  it('fórmula com sinal −1; vários meses com zero onde não houve lançamento; título zerado', () => {
    const lines = [
      line({ key: 'receita', kind: 'grupos', dreGroups: ['receita_bruta'] }),
      line({ key: 'aluguel', kind: 'categorias', categoryIds: [CAT.aluguel] }),
      line({ key: 'cabecalho', kind: 'titulo' }),
      line({ key: 'dif', kind: 'formula', formula: { op: 'soma', terms: [{ key: 'receita', sign: 1 }, { key: 'aluguel', sign: -1 }] } }),
    ];
    const months = ['2027-02', '2027-03', '2027-04'];
    const byCategory = new Map([[CAT.aluguel, new Map([['2027-03', -35_000]])]]);
    const byGroup = new Map([['receita_bruta', new Map([['2027-03', 120_000], ['2027-04', 1]])]]);
    const results = evaluateLayout(lines, { byGroup, byCategory }, months);
    const dif = results.find((row) => row.key === 'dif')!;
    expect(dif.months).toEqual({ '2027-02': 0, '2027-03': 155_000, '2027-04': 1 });
    expect(dif.totalCents).toBe(155_001);
    expect(results.find((row) => row.key === 'cabecalho')).toMatchObject({ totalCents: 0, months: { '2027-02': 0, '2027-03': 0, '2027-04': 0 } });
  });

  it('layout inválido no cálculo → DRE_LAYOUT_INVALID com os erros', () => {
    const lines = [line({ key: 'a', kind: 'formula', formula: sum('a') })];
    expect(() => buildDreReport({ basis: 'caixa', from: '2027-03', to: '2027-03', layoutId: 'l', lines, rows: [], categories: CATEGORIES,
      ledgerResultCents: 0, partial: false })).toThrow(expect.objectContaining({ code: 'DRE_LAYOUT_INVALID', details: { errors: [{ key: 'a', code: 'FORMULA_CYCLE' }] } }));
  });

  it('partial passa adiante; layoutId e período no relatório', () => {
    const report = buildDreReport({ basis: 'caixa', from: '2027-02', to: '2027-03', layoutId: 'meu-layout', lines: DEFAULT_DRE_LINES, rows: CAIXA,
      categories: CATEGORIES, ledgerResultCents: 5_827, partial: true });
    expect(report).toMatchObject({ basis: 'caixa', from: '2027-02', to: '2027-03', layoutId: 'meu-layout', partial: true });
    expect(report.lines.find((row) => row.key === 'lucro_liquido')!.months).toEqual({ '2027-02': 0, '2027-03': 5_827 });
  });
});
