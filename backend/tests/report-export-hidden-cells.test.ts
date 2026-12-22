import { describe, expect, it } from 'vitest';

import { BLIND_COUNT_CELL_TEXT, HiddenCell, withHiddenCells } from '../api/src/reports/export/hidden-cells.js';

/*
 * F6-C7 (R-F6-22, FIX-O13B/T-O12-03): no arquivo exportado, a célula em contagem cega diz "Oculto (contagem cega)", nunca
 * vazia (que pareceria "sem dado" ou zero). Aqui, a marca da célula; os três formatos (CSV, XLSX e PDF) dependem da junção
 * descrita no README da C7 e são provados por `report-stock-movements-export.test.ts`, entregue com ela.
 */
describe('F6-C7: célula oculta na exportação', () => {
  it('quantidade e valor ocultos pela contagem cega viram a célula com o texto; o resto da linha não muda', () => {
    const row = { id: 'm1', produto: 'Farinha SINTETICO', quantidade: null, valorCents: null, motivo: null, contagemCega: true };
    const marked = withHiddenCells(row);
    expect(marked).toEqual({ ...row, quantidade: new HiddenCell(BLIND_COUNT_CELL_TEXT), valorCents: new HiddenCell(BLIND_COUNT_CELL_TEXT) });
    expect(marked.motivo).toBeNull();
    expect(row.quantidade).toBeNull();
    expect(BLIND_COUNT_CELL_TEXT).toBe('Oculto (contagem cega)');
  });

  it('zero real, vazio sem contagem e relatório sem a marca seguem iguais (a mesma linha)', () => {
    for (const row of [{ quantidade: 0, contagemCega: false }, { quantidade: null, contagemCega: false }, { quantidade: null }, { quantidade: 5, contagemCega: true }, { contagemCega: true }]) {
      expect(withHiddenCells(row)).toEqual(row);
    }
  });
});
