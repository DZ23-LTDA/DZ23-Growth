import { describe, expect, it } from 'vitest';

import { DEFINITION_LIMITS, parseReportDefinition, reportDefinitionSchema } from '../api/src/reports/builder/definition.schema.js';
import { ReportBuilderError } from '../api/src/reports/builder/dataset.types.js';

/*
 * F6-B3 (REQ-F6-010; ADR-0009 §2.7): a definição do relatório personalizado é JSON validado por zod estrito. Nada de SQL,
 * fórmula nem nome de campo livre: só chaves de lista fechada; valores de filtro só como texto curto/datas/listas
 * limitadas. Inválida → 400 REPORT_DEFINITION_INVALID em português, sem repetir o texto do usuário. Fixtures SINTETICO.
 */

const valida = () => ({
  dataset: 'vendas_itens',
  dimensions: ['produto'],
  measures: ['faturamento_liquido'],
  period: { from: '2026-12-01', to: '2026-12-21' },
});

function erroDe(raw: unknown): ReportBuilderError {
  try {
    parseReportDefinition(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ReportBuilderError);
    return error as ReportBuilderError;
  }
  throw new Error('a definição SINTETICO deveria ser recusada');
}

const PALAVRAS_EM_INGLES = /\b(the|is|was|not|already|required|invalid|expected|received|string|array|object)\b/iu;

describe('F6-B3 — esquema da definição do relatório personalizado', () => {
  it('definição mínima válida ganha os padrões (sem filtros, sem ordenação, sem comparação)', () => {
    const definition = parseReportDefinition(valida());
    expect(definition).toEqual({
      dataset: 'vendas_itens',
      dimensions: ['produto'],
      measures: ['faturamento_liquido'],
      filters: [],
      sort: [],
      period: { from: '2026-12-01', to: '2026-12-21' },
      comparison: 'nenhuma',
    });
  });

  it('aceita preset de período, filtros dos quatro tipos, ordenação e comparação', () => {
    const definition = parseReportDefinition({
      ...valida(),
      dimensions: ['produto', 'mes'],
      measures: ['faturamento_liquido', 'quantidade_itens'],
      period: { preset: 'mes_atual' },
      comparison: 'periodo_anterior',
      sort: [{ key: 'faturamento_liquido', direction: 'desc' }],
      filters: [
        { key: 'cliente', op: 'em_lista', values: ['3f1c9a52-6a43-4f6e-9a3c-000000000001'] },
        { key: 'origem', op: 'igual', value: 'pdv' },
        { key: 'vencimento', op: 'intervalo_data', from: '2026-12-01', to: '2026-12-31' },
        { key: 'descricao', op: 'texto_contem', text: 'cafe SINTETICO' },
      ],
    });
    expect(definition.filters).toHaveLength(4);
    expect(definition.period).toEqual({ preset: 'mes_atual' });
  });

  it('dimensão "produto; DROP TABLE x" → 400 REPORT_DEFINITION_INVALID, sem ecoar o texto', () => {
    const error = erroDe({ ...valida(), dimensions: ['produto; DROP TABLE x'] });
    expect(error.code).toBe('REPORT_DEFINITION_INVALID');
    expect(error.statusCode).toBe(400);
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain('DROP');
    expect(error.details).toEqual({ issues: [expect.objectContaining({ path: 'dimensions.0' })] });
  });

  it.each([
    ['medida com aspas e comentário', { measures: ["faturamento_liquido'--"] }],
    ['conjunto com espaço e ponto e vírgula', { dataset: 'vendas_itens; select 1' }],
    ['chave de filtro com parêntese', { filters: [{ key: 'cliente) or (1=1', op: 'igual', value: 'x' }] }],
    ['ordenação por expressão', { sort: [{ key: 'faturamento_liquido desc, 1', direction: 'asc' }] }],
    ['direção de ordenação livre', { sort: [{ key: 'faturamento_liquido', direction: 'desc; drop table x' }] }],
    ['chave maiúscula', { dimensions: ['Produto'] }],
  ])('tentativa de injeção recusada: %s', (_name, patch) => {
    expect(erroDe({ ...valida(), ...patch }).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('3 dimensões → inválido; 2 passam', () => {
    expect(erroDe({ ...valida(), dimensions: ['produto', 'cliente', 'mes'] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(parseReportDefinition({ ...valida(), dimensions: ['produto', 'cliente'] }).dimensions).toEqual(['produto', 'cliente']);
    expect(DEFINITION_LIMITS.maxDimensions).toBe(2);
  });

  it('0 medidas → inválido; 7 medidas → inválido; 6 passam', () => {
    expect(erroDe({ ...valida(), measures: [] }).code).toBe('REPORT_DEFINITION_INVALID');
    const sete = ['m_um', 'm_dois', 'm_tres', 'm_quatro', 'm_cinco', 'm_seis', 'm_sete'];
    expect(erroDe({ ...valida(), measures: sete }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(parseReportDefinition({ ...valida(), measures: sete.slice(0, 6) }).measures).toHaveLength(6);
  });

  it('campo desconhecido → inválido (estrito), também dentro do filtro, do período e da ordenação', () => {
    expect(erroDe({ ...valida(), sql: 'select 1' }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'igual', value: 'a', raw: 'x' }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), period: { from: '2026-12-01', to: '2026-12-21', tz: 'UTC' } }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), sort: [{ key: 'produto', direction: 'asc', nulls: 'first' }] }).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('operador de filtro fora da lista fechada → inválido', () => {
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'sql', value: '1=1' }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'maior_que', value: '1' }] }).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('limites dos valores: 11 filtros, lista com 101 valores, valor com 121 caracteres, texto com 81, caractere de controle', () => {
    const filtros = Array.from({ length: 11 }, (_, index) => ({ key: `filtro_${index}`, op: 'igual', value: 'x' }));
    expect(erroDe({ ...valida(), filters: filtros }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'em_lista', values: Array.from({ length: 101 }, (_, i) => `v${i}`) }] }).code)
      .toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'igual', value: 'x'.repeat(121) }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'descricao', op: 'texto_contem', text: 'x'.repeat(81) }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'descricao', op: 'texto_contem', text: 'abc\u0000def' }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'em_lista', values: [] }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'em_lista', values: [1, 2] }] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'igual', value: '   ' }] }).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('repetição recusada: medida, dimensão, filtro e ordenação', () => {
    expect(erroDe({ ...valida(), measures: ['faturamento_liquido', 'faturamento_liquido'] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), dimensions: ['produto', 'produto'] }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), filters: [{ key: 'cliente', op: 'igual', value: 'a' }, { key: 'cliente', op: 'igual', value: 'b' }] }).code)
      .toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), sort: [{ key: 'produto', direction: 'asc' }, { key: 'produto', direction: 'desc' }] }).code)
      .toBe('REPORT_DEFINITION_INVALID');
  });

  it('ordenação por coluna que não está no resultado → inválido', () => {
    const error = erroDe({ ...valida(), sort: [{ key: 'cliente', direction: 'asc' }] });
    expect(error.details).toEqual({ issues: [expect.objectContaining({ path: 'sort.0.key' })] });
  });

  it('período: preset "personalizado" sem datas, preset desconhecido, data fora do formato, preset junto com datas → inválido', () => {
    expect(erroDe({ ...valida(), period: { preset: 'personalizado' } }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), period: { preset: 'sempre' } }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), period: { from: '01/12/2026', to: '2026-12-21' } }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), period: { preset: 'mes_atual', from: '2026-12-01', to: '2026-12-21' } }).code).toBe('REPORT_DEFINITION_INVALID');
    expect(erroDe({ ...valida(), period: undefined }).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('comparação fora da lista → inválido', () => {
    expect(erroDe({ ...valida(), comparison: 'ano_retrasado' }).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('definição acima de 16 kB → inválido (mesmo limite da tabela report_definitions)', () => {
    const lista = Array.from({ length: 100 }, () => 'x'.repeat(120));
    const grande = { ...valida(), filters: [{ key: 'cliente', op: 'em_lista', values: lista }, { key: 'produto', op: 'em_lista', values: lista }],
      comparison: 'nenhuma', sort: [] };
    expect(Buffer.byteLength(JSON.stringify(grande))).toBeGreaterThan(DEFINITION_LIMITS.maxDefinitionBytes);
    expect(erroDe(grande).details).toMatchObject({ issues: [{ code: 'too_big' }] });
  });

  it('entrada que não é objeto → inválido, nunca 500', () => {
    for (const raw of [null, undefined, 'select 1', 42, [], { dataset: null }]) expect(erroDe(raw).code).toBe('REPORT_DEFINITION_INVALID');
  });

  it('mensagens em português, sem palavra em inglês e sem o texto do usuário', () => {
    const error = erroDe({ ...valida(), dimensions: ['the; is not'] });
    expect(error.message).not.toMatch(PALAVRAS_EM_INGLES);
    expect(error.message).toMatch(/Definição do relatório inválida/u);
    for (const issue of (error.details.issues as Array<{ path: string }>)) expect(issue.path).not.toContain('the; is not');
  });

  it('o esquema exportado é o mesmo que parseReportDefinition usa', () => {
    expect(reportDefinitionSchema.safeParse(valida()).success).toBe(true);
    expect(reportDefinitionSchema.safeParse({ ...valida(), extra: 1 }).success).toBe(false);
  });
});
