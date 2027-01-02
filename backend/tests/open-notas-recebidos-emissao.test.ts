import { describe, expect, it } from 'vitest';

import { CNPJ_SINTETICO } from './fixtures/open-notas/documentos-v2.js';
import { EMISSAO_RECEBIDOS_PADRAO, emissaoDosRecebidos, recebidosSinteticos } from '../scripts/simuladores/open-notas/recebidos.js';

/*
 * F5-J2B-FIX: a emissão das notas recebidas SINTÉTICAS do simulador pode acompanhar o relógio do e2e
 * (SIMULADOR_RECEBIDOS_EMISSAO); sem a variável, nada muda (08/12/2026). R27-B0: o contrato publicado traz o prazo da manifestação da
 * NF-e; sem ele, o prazo legal é contado pelo DZ23 a partir da autorização, que o simulador também informa.
 */
describe('simulador open_notas_br: emissão das notas recebidas', () => {
  it('sem a variável, a emissão e a autorização da NF-e são as de sempre', () => {
    expect(emissaoDosRecebidos({})).toBe(EMISSAO_RECEBIDOS_PADRAO);
    const previous = process.env.SIMULADOR_RECEBIDOS_EMISSAO;
    delete process.env.SIMULADOR_RECEBIDOS_EMISSAO;
    try {
      const [nfe] = recebidosSinteticos(CNPJ_SINTETICO);
      expect(nfe!.emissao).toBe('2026-12-08T09:00:00-03:00');
      expect(nfe).toMatchObject({ autorizado_em: '2026-12-08T09:00:00-03:00' });
      expect(nfe).toMatchObject({ prazo_manifestacao: '2027-03-08' });
    } finally {
      if (previous !== undefined) process.env.SIMULADOR_RECEBIDOS_EMISSAO = previous;
    }
  });

  it('com a variável, emissão e autorização a seguem; valor inválido é ignorado', () => {
    expect(emissaoDosRecebidos({ SIMULADOR_RECEBIDOS_EMISSAO: '2027-01-10T09:00:00-03:00' })).toBe('2027-01-10T09:00:00-03:00');
    expect(emissaoDosRecebidos({ SIMULADOR_RECEBIDOS_EMISSAO: 'ontem' })).toBe(EMISSAO_RECEBIDOS_PADRAO);
    const previous = process.env.SIMULADOR_RECEBIDOS_EMISSAO;
    process.env.SIMULADOR_RECEBIDOS_EMISSAO = '2027-01-10T09:00:00-03:00';
    try {
      const [nfe, cte, nfse] = recebidosSinteticos(CNPJ_SINTETICO);
      expect(nfe!.emissao).toBe('2027-01-10T09:00:00-03:00');
      expect(nfe!.autorizado_em).toBe('2027-01-10T09:00:00-03:00');
      expect(cte!.emissao).toBe(nfe!.emissao);
      expect(nfse!.emissao).toBe(nfe!.emissao);
    } finally {
      if (previous === undefined) delete process.env.SIMULADOR_RECEBIDOS_EMISSAO;
      else process.env.SIMULADOR_RECEBIDOS_EMISSAO = previous;
    }
  });
});
