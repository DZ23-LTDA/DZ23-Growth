import { describe, expect, it } from 'vitest';

import { normalizeCell } from '../api/src/reports/export/cells.js';
import { reportTextLabel } from '../shared/src/report-channel.js';

/** FUSO-3 (visto nas capturas da JUNCAO-W6): o código do canal vira o nome que a pessoa conhece, na tela e no arquivo exportado. */
describe('coluna Canal do relatório de vendas', () => {
  it('vendas e pdv saem com o nome', () => {
    expect(['vendas', 'pdv', 'todos'].map((code) => reportTextLabel('canal', code))).toEqual(['Vendas', 'PDV (caixa)', 'Vendas e PDV (caixa)']);
  });
  it('outra coluna, ou canal que já é nome (atendimento), fica como veio', () => {
    expect([reportTextLabel('rotulo', 'pdv'), reportTextLabel('canal', 'WhatsApp')]).toEqual(['pdv', 'WhatsApp']);
  });
  it('o arquivo exportado leva o mesmo nome', () => {
    expect(normalizeCell({ key: 'canal', label: 'Canal', kind: 'texto' }, 'pdv', 1)).toEqual({ kind: 'texto', text: 'PDV (caixa)' });
  });
});