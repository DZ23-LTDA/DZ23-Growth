import { describe, expect, it } from 'vitest';

import { EMISSAO_RECEBIDOS_PADRAO, emissaoDosRecebidos, recebidosSinteticos } from '../scripts/simuladores/open-notas/recebidos.js';

/*
 * F5-J2B-FIX: a emissão das notas recebidas SINTÉTICAS do simulador pode acompanhar o relógio do e2e
 * (SIMULADOR_RECEBIDOS_EMISSAO); sem a variável, nada muda (08/12/2026 e prazo da NF-e em 08/03/2027).
 */
describe('simulador open_notas_br: emissão das notas recebidas', () => {
  it('sem a variável, a emissão e o prazo da NF-e são os de sempre', () => {
    expect(emissaoDosRecebidos({})).toBe(EMISSAO_RECEBIDOS_PADRAO);
    const previous = process.env.SIMULADOR_RECEBIDOS_EMISSAO;
    delete process.env.SIMULADOR_RECEBIDOS_EMISSAO;
    try {
      const [nfe] = recebidosSinteticos();
      expect(nfe!.emissao).toBe('2026-12-08T09:00:00-03:00');
      expect(nfe!.prazo_manifestacao).toBe('2027-03-08');
    } finally {
      if (previous !== undefined) process.env.SIMULADOR_RECEBIDOS_EMISSAO = previous;
    }
  });

  it('com a variável, emissão e prazo (emissão + 90 dias) a seguem; valor inválido é ignorado', () => {
    expect(emissaoDosRecebidos({ SIMULADOR_RECEBIDOS_EMISSAO: '2027-01-10T09:00:00-03:00' })).toBe('2027-01-10T09:00:00-03:00');
    expect(emissaoDosRecebidos({ SIMULADOR_RECEBIDOS_EMISSAO: 'ontem' })).toBe(EMISSAO_RECEBIDOS_PADRAO);
    const previous = process.env.SIMULADOR_RECEBIDOS_EMISSAO;
    process.env.SIMULADOR_RECEBIDOS_EMISSAO = '2027-01-10T09:00:00-03:00';
    try {
      const [nfe, cte, nfse] = recebidosSinteticos();
      expect(nfe!.emissao).toBe('2027-01-10T09:00:00-03:00');
      expect(nfe!.prazo_manifestacao).toBe('2027-04-10');
      expect(cte!.emissao).toBe(nfe!.emissao);
      expect(nfse!.emissao).toBe(nfe!.emissao);
    } finally {
      if (previous === undefined) delete process.env.SIMULADOR_RECEBIDOS_EMISSAO;
      else process.env.SIMULADOR_RECEBIDOS_EMISSAO = previous;
    }
  });
});
