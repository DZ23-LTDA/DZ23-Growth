import { describe, expect, it } from 'vitest';

import { posMoneyCents } from '../api/src/commissions/pos-commission.bridge.js';
import { posAdvancedMoneySchema } from '../api/src/routes/pos/pos.schemas.js';

/*
 * F2-FIX13 (item 8): dinheiro do PDV (orçamento, venda suspensa e a ponte para a comissão) chega como
 * número em reais. Antes: `z.number()` sem limite de casas e `toFixed(2)` de float — 1,005 virava 1,00
 * (e 10,125 virava 10,13) em silêncio. Agora:
 *   - a entrada aceita no máximo 2 casas (tolerante ao ruído de float: 0,1 + 0,2 = 0,30000000000000004 é 0,30);
 *   - a conversão para centavos é decimal (sem `toFixed`): mais de 2 casas → MONEY_PRECISION.
 */
describe('F2-FIX13: dinheiro do PDV com no máximo 2 casas, em centavos sem toFixed', () => {
  it('posMoneyCents converte sem arredondar em silêncio', () => {
    expect(posMoneyCents(19.99)).toBe(1999);
    expect(posMoneyCents(1.15)).toBe(115);
    expect(posMoneyCents(0)).toBe(0);
    expect(posMoneyCents(1234567.89)).toBe(123456789);
    expect(posMoneyCents(0.1 + 0.2)).toBe(30);
    expect(posMoneyCents(1.1 * 3)).toBe(330);
    expect(() => posMoneyCents(1.005)).toThrow(expect.objectContaining({ code: 'MONEY_PRECISION' }));
    expect(() => posMoneyCents(10.125)).toThrow(expect.objectContaining({ code: 'MONEY_PRECISION' }));
    expect(() => posMoneyCents(Number.NaN)).toThrow(expect.objectContaining({ code: 'MONEY_INVALID' }));
  });

  it('a entrada (zod) aceita até 2 casas e recusa mais, com mensagem em português', () => {
    for (const value of [0, 60, 19.99, 0.1 + 0.2, 1.1 * 3]) expect(posAdvancedMoneySchema.safeParse(value).success, String(value)).toBe(true);
    for (const value of [1.005, 10.125, -1, Number.POSITIVE_INFINITY]) expect(posAdvancedMoneySchema.safeParse(value).success, String(value)).toBe(false);
    const failure = posAdvancedMoneySchema.safeParse(1.005);
    expect(failure.success ? '' : failure.error.issues[0]!.message).toMatch(/2 casas/u);
  });
});
