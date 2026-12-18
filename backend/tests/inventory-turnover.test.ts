import { describe, expect, it } from 'vitest';

import { resolveAnalyticsPeriod, turnover, turnoverByQuantity } from '../api/src/inventory/analytics/index.js';

/*
 * F5-B7 (REQ-F5-028): giro = custo das saídas (CMV) ÷ estoque médio do período, estoque médio = (abertura + fechamento) / 2;
 * cobertura em dias = fechamento × dias ÷ saída do período. Textos com 2 casas (NBR 5891), contas inteiras em BigInt; estoque
 * médio zero não divide (giro nulo); sem saída, cobertura nula. Período pela data de negócio no fuso da empresa. SINTETICO.
 */
const invalid = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('não lançou');
};

describe('F5-B7: turnover (valor)', () => {
  it('giro = CMV / estoque médio com 2 casas (CMV 120000, abertura 30000, fechamento 50000 → "3.00")', () => {
    expect(turnover({ cogsCents: 120_000, openingValueCents: 30_000, closingValueCents: 50_000, days: 30 }))
      .toEqual({ turns: '3.00', coverageDays: '12.50', averageCents: 40_000 });
  });

  it('arredonda o texto pela NBR 5891: 10 / 3 = 3,333… → "3.33"; 2 / 3 → "0.67"; meio exato vai para o par', () => {
    expect(turnover({ cogsCents: 10, openingValueCents: 3, closingValueCents: 3, days: 1 }).turns).toBe('3.33');
    expect(turnover({ cogsCents: 2, openingValueCents: 3, closingValueCents: 3, days: 1 }).turns).toBe('0.67');
    // 2 × 1 × 100 / 8 = 25 (exato) → "0.25"; 1 / 400 de giro = 0,0025 → 0,25 centésimo → 0 → "0.00".
    expect(turnover({ cogsCents: 1, openingValueCents: 4, closingValueCents: 4, days: 1 }).turns).toBe('0.25');
    expect(turnover({ cogsCents: 1, openingValueCents: 400, closingValueCents: 400, days: 1 }).turns).toBe('0.00');
    // Empate exato: giro 0,125 → 12,5 centésimos → 12 (par) → "0.12"; 0,375 → 37,5 → 38 (par) → "0.38".
    expect(turnover({ cogsCents: 1, openingValueCents: 8, closingValueCents: 8, days: 1 }).turns).toBe('0.12');
    expect(turnover({ cogsCents: 3, openingValueCents: 8, closingValueCents: 8, days: 1 }).turns).toBe('0.38');
  });

  it('estoque médio zero (abriu e fechou sem nada): giro nulo, sem divisão por zero; a cobertura fica "0.00" (nada sobrou)', () => {
    expect(turnover({ cogsCents: 5_000, openingValueCents: 0, closingValueCents: 0, days: 30 })).toEqual({ turns: null, coverageDays: '0.00', averageCents: 0 });
    expect(turnover({ cogsCents: 0, openingValueCents: 0, closingValueCents: 0, days: 30 })).toEqual({ turns: null, coverageDays: null, averageCents: 0 });
  });

  it('sem saída no período: giro "0.00" e cobertura nula (não há consumo para dividir)', () => {
    expect(turnover({ cogsCents: 0, openingValueCents: 1_000, closingValueCents: 1_000, days: 30 })).toEqual({ turns: '0.00', coverageDays: null, averageCents: 1_000 });
  });

  it('devoluções maiores que as saídas no período (saída líquida negativa) contam como sem saída', () => {
    expect(turnover({ cogsCents: -700, openingValueCents: 1_000, closingValueCents: 1_700, days: 30 })).toEqual({ turns: '0.00', coverageDays: null, averageCents: 1_350 });
  });

  it('estoque médio meio-par: (1 + 2) / 2 = 1,5 → 2; (1 + 4) / 2 = 2,5 → 2', () => {
    expect(turnover({ cogsCents: 0, openingValueCents: 1, closingValueCents: 2, days: 1 }).averageCents).toBe(2);
    expect(turnover({ cogsCents: 0, openingValueCents: 1, closingValueCents: 4, days: 1 }).averageCents).toBe(2);
  });

  it('valores grandes sem perda (BigInt)', () => {
    const big = 9_007_199_254_740_991;
    expect(turnover({ cogsCents: big, openingValueCents: big, closingValueCents: big, days: 366 })).toEqual({ turns: '1.00', coverageDays: '366.00', averageCents: big });
  });

  it('entrada inválida → INVENTORY_ANALYTICS_INVALID (abertura negativa, dias zero, número fracionado)', () => {
    for (const work of [
      () => turnover({ cogsCents: 1, openingValueCents: -1, closingValueCents: 0, days: 1 }),
      () => turnover({ cogsCents: 1, openingValueCents: 0, closingValueCents: 0, days: 0 }),
      () => turnover({ cogsCents: 1.5, openingValueCents: 0, closingValueCents: 0, days: 1 }),
      () => turnoverByQuantity({ consumedQtyMilli: 1, openingQtyMilli: 0, closingQtyMilli: -1, days: 1 }),
    ]) {
      expect(invalid(work).code).toBe('INVENTORY_ANALYTICS_INVALID');
    }
  });
});

describe('F5-B7: turnoverByQuantity (quem não vê custo e recorte por depósito)', () => {
  it('giro e cobertura em quantidade: saiu 12,000, abriu 3,000, fechou 5,000 em 30 dias → "3.00" e "12.50"', () => {
    expect(turnoverByQuantity({ consumedQtyMilli: 12_000, openingQtyMilli: 3_000, closingQtyMilli: 5_000, days: 30 }))
      .toEqual({ turns: '3.00', coverageDays: '12.50', averageQtyMilli: 4_000 });
  });

  it('estoque médio zero em quantidade: giro nulo', () => {
    expect(turnoverByQuantity({ consumedQtyMilli: 1_000, openingQtyMilli: 0, closingQtyMilli: 0, days: 7 }).turns).toBeNull();
  });
});

describe('F5-B7: resolveAnalyticsPeriod (data de negócio no fuso da empresa)', () => {
  const now = new Date('2026-12-18T02:30:00.000Z'); // 17/12 23:30 em São Paulo; 17/12 22:30 em Manaus.

  it('período usa a data de negócio do estabelecimento: começo do dia local, fim exclusivo, dias inclusivos', () => {
    expect(resolveAnalyticsPeriod({ from: '2026-12-01', to: '2026-12-17' }, 'America/Sao_Paulo', now)).toEqual({
      from: '2026-12-01', to: '2026-12-17', days: 17, timeZone: 'America/Sao_Paulo', today: '2026-12-17',
      fromInstant: '2026-12-01T03:00:00.000Z', toInstantExclusive: '2026-12-18T03:00:00.000Z',
    });
    expect(resolveAnalyticsPeriod({ from: '2026-12-01', to: '2026-12-17' }, 'America/Manaus', now)).toMatchObject({
      fromInstant: '2026-12-01T04:00:00.000Z', toInstantExclusive: '2026-12-18T04:00:00.000Z', today: '2026-12-17',
    });
  });

  it('sem período: os últimos 30 dias de negócio até hoje (no fuso da empresa, não no UTC)', () => {
    expect(resolveAnalyticsPeriod({}, 'America/Sao_Paulo', now)).toMatchObject({ from: '2026-11-18', to: '2026-12-17', days: 30 });
    expect(resolveAnalyticsPeriod({ to: '2026-12-10' }, 'America/Sao_Paulo', now)).toMatchObject({ from: '2026-11-11', to: '2026-12-10', days: 30 });
  });

  it('erros claros: início depois do fim, fim depois de hoje, data que não existe, período acima de 366 dias', () => {
    const codeOf = (input: { from?: string; to?: string }) => invalid(() => resolveAnalyticsPeriod(input, 'America/Sao_Paulo', now));
    expect(codeOf({ from: '2026-12-10', to: '2026-12-01' }).code).toBe('INVENTORY_ANALYTICS_PERIOD_INVALID');
    // 18/12 já é hoje em UTC, mas ainda não é hoje em São Paulo.
    expect(codeOf({ from: '2026-12-01', to: '2026-12-18' }).code).toBe('INVENTORY_ANALYTICS_PERIOD_INVALID');
    expect(codeOf({ from: '2026-02-30', to: '2026-03-01' }).code).toBe('INVENTORY_ANALYTICS_PERIOD_INVALID');
    const long = codeOf({ from: '2025-12-16', to: '2026-12-17' });
    expect(long.code).toBe('INVENTORY_ANALYTICS_PERIOD_TOO_LONG');
    expect(long.message).toContain('366');
    expect(resolveAnalyticsPeriod({ from: '2025-12-17', to: '2026-12-17' }, 'America/Sao_Paulo', now).days).toBe(366);
  });
});
