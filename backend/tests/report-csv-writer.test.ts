import { describe, expect, it } from 'vitest';

import { ReportExportError } from '../api/src/reports/export/cells.js';
import { writeCsv } from '../api/src/reports/export/csv-writer.js';

import type { ExportColumn } from '../api/src/reports/export/cells.js';

/*
 * F6-A5: CSV que abre direto no Excel pt-BR — BOM, `;`, CRLF, decimal com vírgula, data DD/MM/AAAA,
 * proteção de fórmula SÓ em texto (número negativo sai sem aspa) e números como números.
 * Dados SINTETICO.
 */

const columns: ExportColumn[] = [
  { key: 'cliente', label: 'Cliente', kind: 'texto' },
  { key: 'valor', label: 'Valor (R$)', kind: 'centavos' },
  { key: 'qtd', label: 'Quantidade', kind: 'milesimos' },
  { key: 'margem', label: 'Margem (%)', kind: 'pontos_base' },
  { key: 'dia', label: 'Dia', kind: 'data' },
];

function lines(csv: string): string[] {
  return csv.replace(/^\uFEFF/u, '').split('\r\n');
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ReportExportError ? error.code : `outro:${String(error)}`;
  }
  return undefined;
}

describe('writeCsv', () => {
  it('texto com fórmula é protegido e vai entre aspas; número negativo sai sem aspa', () => {
    const csv = writeCsv(columns, [
      { cliente: '=HYPERLINK("x")', valor: -123456, qtd: 1500, margem: 2000, dia: '2026-12-21' },
    ]);
    expect(lines(csv)[1]).toBe(`"'=HYPERLINK(""x"")";-1234,56;1,500;20,00;21/12/2026`);
  });

  it('começa com BOM, separa linhas por CRLF e traz o cabeçalho com os rótulos', () => {
    const csv = writeCsv(columns, [{ cliente: 'Ana SINTETICO', valor: 5, qtd: 1, margem: -6667, dia: '2026-01-02' }]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv.replace(/\r\n/gu, '')).not.toMatch(/[\r\n]/u);
    expect(lines(csv)[0]).toBe('Cliente;Valor (R$);Quantidade;Margem (%);Dia');
    expect(lines(csv)[1]).toBe('Ana SINTETICO;0,05;0,001;-66,67;02/01/2026');
  });

  it('texto com ; vai entre aspas e null ou ausente vira célula vazia', () => {
    const csv = writeCsv(columns, [
      { cliente: 'Ana; Bia', valor: null, qtd: undefined, margem: null, dia: null },
    ]);
    expect(lines(csv)[1]).toBe('"Ana; Bia";;;;');
  });

  it('texto com quebra de linha fica entre aspas (uma linha lógica)', () => {
    const csv = writeCsv([{ key: 'obs', label: 'Obs', kind: 'texto' }], [{ obs: 'linha 1\nlinha 2' }]);
    expect(csv).toBe('\uFEFFObs\r\n"linha 1\nlinha 2"\r\n');
  });

  it('inteiro e dias saem como número puro', () => {
    const csv = writeCsv(
      [
        { key: 'n', label: 'Vendas', kind: 'inteiro' },
        { key: 'd', label: 'Prazo médio', kind: 'dias' },
      ],
      [{ n: -12, d: 30 }],
    );
    expect(lines(csv)[1]).toBe('-12;30');
  });

  it('aceita bigint dentro do inteiro seguro (soma bigint do banco)', () => {
    const csv = writeCsv([{ key: 'v', label: 'Valor', kind: 'centavos' }], [{ v: 123456n }]);
    expect(lines(csv)[1]).toBe('1234,56');
  });

  it('título e rodapé são texto protegido', () => {
    const csv = writeCsv([{ key: 'v', label: 'Valor', kind: 'centavos' }], [{ v: 1 }], {
      title: 'Vendas SINTETICO',
      footer: ['=total escondido', 'Gerado pelo DZ23'],
    });
    expect(lines(csv)).toEqual(['Vendas SINTETICO', 'Valor', '0,01', "'=total escondido", 'Gerado pelo DZ23', '']);
  });

  it('rótulo do cabeçalho também é protegido', () => {
    const csv = writeCsv([{ key: 'v', label: '-Desconto', kind: 'centavos' }], []);
    expect(csv).toBe("\uFEFF'-Desconto\r\n");
  });

  it('tipo errado na célula lança REPORT_EXPORT_CELL_TYPE', () => {
    expect(codeOf(() => writeCsv(columns, [{ cliente: 'Ana', valor: '123' }]))).toBe('REPORT_EXPORT_CELL_TYPE');
    expect(codeOf(() => writeCsv(columns, [{ cliente: 42 }]))).toBe('REPORT_EXPORT_CELL_TYPE');
    expect(codeOf(() => writeCsv(columns, [{ dia: new Date(0) }]))).toBe('REPORT_EXPORT_CELL_TYPE');
    expect(codeOf(() => writeCsv(columns, [{ valor: 2 ** 53 }]))).toBe('REPORT_VALUE_UNSAFE');
    expect(codeOf(() => writeCsv(columns, [{ valor: 2n ** 60n }]))).toBe('REPORT_VALUE_UNSAFE');
  });

  it('o erro de tipo diz a coluna e a linha, em português', () => {
    try {
      writeCsv(columns, [{ cliente: 'Ana' }, { valor: '123' }]);
      throw new Error('deveria ter lançado');
    } catch (error) {
      expect(error).toBeInstanceOf(ReportExportError);
      expect((error as ReportExportError).message).toContain('Valor (R$)');
      expect((error as ReportExportError).message).toContain('linha 2');
    }
  });
});
