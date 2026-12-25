import { describe, expect, it } from 'vitest';

import { sortRowsStable } from '../api/src/reports/engine/index.js';

/*
 * FIX-F6-W2 (auditoria da onda 2, Qwen B parte 4): a ordem em memória do motor (`sortRowsStable`) promete "nulo sempre
 * por último" e ordem numérica. Dois defeitos confirmados: (1) `bigint` caía na comparação de TEXTO ("900" > "1000");
 * (2) na ordem decrescente o sinal invertia também o nulo, que ia para o TOPO. Dados SINTETICOS.
 */
type Linha = { id: string; valor: bigint | number | null };

const ids = (rows: readonly Linha[]): string[] => rows.map((row) => row.id);

describe('sortRowsStable — ordem numérica de bigint e nulo sempre por último (FIX-F6-W2)', () => {
  it('bigint em ordem numérica, não de texto (900 antes de 1000 na crescente)', () => {
    const rows: Linha[] = [
      { id: 'mil', valor: 1000n },
      { id: 'novecentos', valor: 900n },
      { id: 'menos-cinco', valor: -5n },
      { id: 'dez-mil', valor: 10_000n },
    ];
    expect(ids(sortRowsStable(rows, [{ key: 'valor', direction: 'asc' }], 'id'))).toEqual(['menos-cinco', 'novecentos', 'mil', 'dez-mil']);
    expect(ids(sortRowsStable(rows, [{ key: 'valor', direction: 'desc' }], 'id'))).toEqual(['dez-mil', 'mil', 'novecentos', 'menos-cinco']);
  });

  it('bigint e number misturados comparam pelo valor', () => {
    const rows: Linha[] = [{ id: 'a', valor: 1000 }, { id: 'b', valor: 900n }, { id: 'c', valor: 2_000n }];
    expect(ids(sortRowsStable(rows, [{ key: 'valor', direction: 'asc' }], 'id'))).toEqual(['b', 'a', 'c']);
  });

  it('nulo vai para o fim na crescente E na decrescente', () => {
    const rows: Linha[] = [
      { id: 'n1', valor: null },
      { id: 'x', valor: 5 },
      { id: 'n2', valor: null },
      { id: 'y', valor: 7 },
    ];
    expect(ids(sortRowsStable(rows, [{ key: 'valor', direction: 'asc' }], 'id'))).toEqual(['x', 'y', 'n1', 'n2']);
    expect(ids(sortRowsStable(rows, [{ key: 'valor', direction: 'desc' }], 'id'))).toEqual(['y', 'x', 'n1', 'n2']);
  });

  it('empate continua decidido pelo id em ordem crescente (desempate estável)', () => {
    const rows: Linha[] = [{ id: 'c', valor: 1n }, { id: 'a', valor: 1n }, { id: 'b', valor: 1n }];
    expect(ids(sortRowsStable(rows, [{ key: 'valor', direction: 'desc' }], 'id'))).toEqual(['a', 'b', 'c']);
  });
});
