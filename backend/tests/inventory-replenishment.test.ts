import { describe, expect, it } from 'vitest';

import { replenishmentStatus, suggestPurchase } from '../api/src/inventory/analytics/index.js';

/*
 * F5-B7 (REQ-F5-029): sugestão de compra = máximo − (disponível + pedidos de compra em aberto), só quando o disponível está no
 * mínimo ou abaixo, arredondada PARA CIMA ao múltiplo de compra (caixa com 12 → 12,000), nunca negativa. Disponível = em mãos −
 * reservado − bloqueado (já descontado por quem chama). Quantidades em milésimos inteiros. Dados SINTETICOS.
 */
describe('F5-B7: suggestPurchase', () => {
  it('sugestão só abaixo do mínimo e desconta o que já está pedido', () => {
    // mínimo 10, máximo 50: disponível 8 e 15 a receber → 50 − 23 = 27.
    expect(suggestPurchase({ availableMilli: 8_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 15_000 })).toBe(27_000);
    // no mínimo exato também sugere; sem nada pedido → 50 − 10 = 40.
    expect(suggestPurchase({ availableMilli: 10_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 0 })).toBe(40_000);
    // acima do mínimo não sugere, mesmo longe do máximo.
    expect(suggestPurchase({ availableMilli: 10_001, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 0 })).toBe(0);
  });

  it('nunca negativa: o que está pedido já passa do máximo → 0', () => {
    expect(suggestPurchase({ availableMilli: 2_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 60_000 })).toBe(0);
    expect(suggestPurchase({ availableMilli: 0, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 50_000 })).toBe(0);
  });

  it('arredonda para cima ao múltiplo de compra (caixa com 12): 27 → 36; já múltiplo fica; múltiplo fracionado (0,5 kg)', () => {
    expect(suggestPurchase({ availableMilli: 8_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 15_000, multipleMilli: 12_000 })).toBe(36_000);
    expect(suggestPurchase({ availableMilli: 2_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 0, multipleMilli: 12_000 })).toBe(48_000);
    expect(suggestPurchase({ availableMilli: 0, minMilli: 1_000, maxMilli: 1_200, openPurchaseMilli: 0, multipleMilli: 500 })).toBe(1_500);
    expect(suggestPurchase({ availableMilli: 0, minMilli: 1_000, maxMilli: 1_234, openPurchaseMilli: 0, multipleMilli: null })).toBe(1_234);
  });

  it('sem mínimo não sugere; sem máximo o alvo é o próprio mínimo', () => {
    expect(suggestPurchase({ availableMilli: 0, minMilli: null, maxMilli: 50_000, openPurchaseMilli: 0 })).toBe(0);
    expect(suggestPurchase({ availableMilli: 3_000, minMilli: 10_000, maxMilli: null, openPurchaseMilli: 2_000 })).toBe(5_000);
  });

  it('situação da linha: sem mínimo, acima do mínimo, coberta pelos pedidos ou comprar', () => {
    expect(replenishmentStatus({ availableMilli: 0, minMilli: null, maxMilli: null, openPurchaseMilli: 0 })).toBe('sem_minimo');
    expect(replenishmentStatus({ availableMilli: 11_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 0 })).toBe('acima_do_minimo');
    expect(replenishmentStatus({ availableMilli: 5_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 45_000 })).toBe('coberto_por_pedidos');
    expect(replenishmentStatus({ availableMilli: 5_000, minMilli: 10_000, maxMilli: 50_000, openPurchaseMilli: 0 })).toBe('comprar');
  });

  it('no mínimo sem nada pedido e sem o que comprar → no_minimo (B-08: "coberto por pedidos" só com pedido em aberto)', () => {
    // mínimo 10, sem máximo, disponível 10, nada pedido: alvo = mínimo, sugestão 0 — não há pedido nenhum cobrindo.
    expect(replenishmentStatus({ availableMilli: 10_000, minMilli: 10_000, maxMilli: null, openPurchaseMilli: 0 })).toBe('no_minimo');
    expect(replenishmentStatus({ availableMilli: 10_000, minMilli: 10_000, maxMilli: 10_000, openPurchaseMilli: 0 })).toBe('no_minimo');
    // com pedido em aberto e alvo atingido continua coberto pelos pedidos.
    expect(replenishmentStatus({ availableMilli: 10_000, minMilli: 10_000, maxMilli: null, openPurchaseMilli: 5_000 })).toBe('coberto_por_pedidos');
    expect(replenishmentStatus({ availableMilli: 5_000, minMilli: 10_000, maxMilli: null, openPurchaseMilli: 5_000 })).toBe('coberto_por_pedidos');
  });

  it('entrada inválida → INVENTORY_ANALYTICS_INVALID (negativo, fracionado, máximo abaixo do mínimo, múltiplo zero)', () => {
    for (const input of [
      { availableMilli: -1, minMilli: 1, maxMilli: 2, openPurchaseMilli: 0 },
      { availableMilli: 1.5, minMilli: 1, maxMilli: 2, openPurchaseMilli: 0 },
      { availableMilli: 0, minMilli: 5, maxMilli: 2, openPurchaseMilli: 0 },
      { availableMilli: 0, minMilli: 1, maxMilli: 2, openPurchaseMilli: 0, multipleMilli: 0 },
    ]) {
      let code = '';
      try {
        suggestPurchase(input);
      } catch (error) {
        code = (error as { code: string }).code;
      }
      expect(code, JSON.stringify(input)).toBe('INVENTORY_ANALYTICS_INVALID');
    }
  });
});
