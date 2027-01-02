import { describe, expect, it } from 'vitest';

import { DEFAULT_DRE_LINES } from '../api/src/finance/dre/default-layout.js';
import { buildDreReport } from '../api/src/finance/dre/dre-layout.js';

import type { BuildDreReportInput } from '../api/src/finance/dre/dre-layout.js';
import type { DreCategoryInfo, DreLineDraft } from '../api/src/finance/dre/dre.types.js';

/* R27-B6 (P4): o imposto cobrado do cliente e repassado aparece no DRE, fora do resultado, sem mudar os modelos gravados. Dados SINTETICOS. */
const CATEGORIAS: DreCategoryInfo[] = [
  { id: 'vendas', name: 'Vendas de produtos', kind: 'receita', dreGroup: 'receita_bruta' },
  { id: 'aluguel', name: 'Aluguel', kind: 'despesa', dreGroup: 'despesas_operacionais' },
  { id: 'cobrados', name: 'CBS e IBS cobrados do cliente', kind: 'receita', dreGroup: 'tributos_cobrados' },
  { id: 'recolhidos', name: 'CBS e IBS recolhidos', kind: 'despesa', dreGroup: 'tributos_cobrados' },
];
const linha = (over: Partial<DreLineDraft> & Pick<DreLineDraft, 'key' | 'kind'>): DreLineDraft =>
  ({ label: over.key, dreGroups: null, categoryIds: null, formula: null, showPercent: false, ...over });
const lancamento = (categoryId: string, amountCents: number, month = '2027-01') => ({ categoryId, month, amountCents });
const V02 = [lancamento('vendas', 92_072), lancamento('cobrados', 7_928)];

function dre(rows: BuildDreReportInput['rows'], over: Partial<BuildDreReportInput> = {}) {
  const ledgerResultCents = rows.filter((row) => row.categoryId === 'vendas' || row.categoryId === 'aluguel').reduce((total, row) => total + row.amountCents, 0);
  const report = buildDreReport({ basis: 'competencia', from: '2027-01', to: '2027-01', layoutId: 'modelo', lines: DEFAULT_DRE_LINES, rows, categories: CATEGORIAS, ledgerResultCents, partial: false, ...over });
  return { report, linhas: Object.fromEntries(report.lines.map((row) => [row.key, row.totalCents])) };
}

describe('R27-B6: imposto cobrado no DRE', () => {
  it('V02: receita 920,72, resultado 920,72 e o imposto numa linha própria, fora do resultado', () => {
    const { report, linhas } = dre(V02);
    expect(linhas).toMatchObject({ receita_bruta: 92_072, receita_liquida: 92_072, lucro_liquido: 92_072, tributos_cobrados: 7_928 });
    expect(report.lines.at(-1)).toMatchObject({ label: 'Impostos cobrados do cliente (fora do resultado)', percentOfRevenueBp: null });
    expect([report.unclassified.totalCents, report.ledgerCheck.differenceCents]).toEqual([0, 0]);
  });

  it('recolher a guia zera a linha e não vira despesa', () => {
    const { report, linhas } = dre([...V02, lancamento('recolhidos', -7_928), lancamento('aluguel', -10_000)]);
    expect([linhas.tributos_cobrados, linhas.lucro_liquido, report.ledgerCheck.differenceCents]).toEqual([0, 82_072, 0]);
  });

  it('sem imposto cobrado, o relatório é o de antes: nenhuma linha a mais', () => {
    expect(dre([lancamento('vendas', 100_000)]).report.lines.map((row) => row.key)).toEqual(DEFAULT_DRE_LINES.map((row) => row.key));
  });

  it('modelo personalizado: fecha sem mudar, respeita a linha que a empresa criou e não repete chave', () => {
    const vendas = linha({ key: 'vendas', kind: 'grupos', dreGroups: ['receita_bruta'] });
    expect(dre(V02, { lines: [vendas] })).toMatchObject({ linhas: { vendas: 92_072, tributos_cobrados: 7_928 }, report: { ledgerCheck: { differenceCents: 0 } } });
    expect(dre(V02, { lines: [vendas, linha({ key: 'guias', kind: 'grupos', dreGroups: ['tributos_cobrados'] })] }).linhas).toEqual({ vendas: 92_072, guias: 7_928 });
    expect(dre(V02, { lines: [vendas, linha({ key: 'guias', kind: 'categorias', categoryIds: ['cobrados'] })] }).linhas).toEqual({ vendas: 92_072, guias: 7_928 });
    expect(dre(V02, { lines: [vendas, linha({ key: 'tributos_cobrados', kind: 'titulo' })] }).linhas).toEqual({ vendas: 92_072, tributos_cobrados: 0, tributos_cobrados_2: 7_928 });
  });

  it('período com o modelo de antes num mês fechado: uma linha só, com o valor de cada mês', () => {
    const antigo = [linha({ key: 'vendas', kind: 'grupos', dreGroups: ['receita_bruta'] })];
    const { report } = dre([...V02, lancamento('cobrados', 100, '2027-02')], { to: '2027-02', closed: [{ afterMonth: '2026-12', throughMonth: '2027-01', lines: antigo }] });
    expect(report.lines.filter((row) => row.label.startsWith('Impostos cobrados'))).toMatchObject([{ key: 'tributos_cobrados', months: { '2027-01': 7_928, '2027-02': 100 }, totalCents: 8_028 }]);
    expect(report.ledgerCheck.differenceCents).toBe(0);
  });
});
