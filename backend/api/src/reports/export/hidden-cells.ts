/**
 * F6-C7 (R-F6-22; FIX-O13B, T-O12-03): célula oculta na exportação. A linha em contagem cega chega do relatório com
 * `contagemCega: true` e a quantidade `null`; no arquivo ela sai "Oculto (contagem cega)", o mesmo texto da tela, e não
 * vazia (que pareceria "sem dado" ou zero). O número nunca chega aqui: o relatório já o tirou.
 *
 * Quem liga: `documentOf` (`export.service.ts`) marca a linha e `normalizeCell` (`cells.ts`) aceita a marca em qualquer tipo
 * de coluna, como texto. Vale para CSV, XLSX e PDF, que passam os três por `normalizeCell`.
 */
export const BLIND_COUNT_CELL_TEXT = 'Oculto (contagem cega)';

/** Colunas que a contagem cega esconde. */
const BLIND_COUNT_KEYS = ['quantidade', 'valorCents'] as const;

/** Valor que não se mostra a quem exporta: o arquivo leva o texto com o motivo. */
export class HiddenCell {
  constructor(readonly text: string) {}
}

/** A linha com as células ocultas marcadas; linha fora da contagem cega volta como veio. */
export function withHiddenCells(row: Record<string, unknown>): Record<string, unknown> {
  if (row.contagemCega !== true) return row;
  const hidden = BLIND_COUNT_KEYS.filter((key) => row[key] === null);
  return hidden.length === 0 ? row : { ...row, ...Object.fromEntries(hidden.map((key) => [key, new HiddenCell(BLIND_COUNT_CELL_TEXT)])) };
}
