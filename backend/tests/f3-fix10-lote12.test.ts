import { describe, expect, it } from 'vitest';

import { divideByRule, LEGACY_ROUNDING_RULE_VERSION, MONEY_ROUNDING_RULE_VERSION } from '../shared/src/rounding.js';
import { accumulatePercents } from '../api/src/integrations/index-rates/index-rate.port.js';
import { accumulate } from '../api/src/recurring-contracts/adjustment.js';
import { adjustedPriceCents, applyRounding } from '../api/src/routes/catalog/price-adjustment.js';

import type { MoneyRoundingRuleVersion } from '../shared/src/rounding.js';

/*
 * F3-FIX10 itens 5 e 6 (auditoria lote 12 — Qwen/DeepSeek; decisão de produto do coordenador):
 *   - divideByRule com regra desconhecida FALHA (antes caía calada no meio-par);
 *   - acumulado do índice com empate em dígito ÍMPAR sobe (0,5003015 % → 0,500302 %), nos dois acumuladores;
 *   - catálogo: arredondamento `inteiro` de preço positivo nunca vira R$ 0,00 — piso de R$ 1,00 (ADR-0001 L-11).
 */
describe('F3-FIX10: divideByRule só aceita as regras conhecidas', () => {
  it('as duas regras gravadas continuam iguais', () => {
    expect(divideByRule(5n, 10n, MONEY_ROUNDING_RULE_VERSION)).toBe(0n);
    expect(divideByRule(15n, 10n, MONEY_ROUNDING_RULE_VERSION)).toBe(2n);
    expect(divideByRule(5n, 10n, LEGACY_ROUNDING_RULE_VERSION)).toBe(1n);
    expect(divideByRule(-5n, 10n, LEGACY_ROUNDING_RULE_VERSION)).toBe(-1n);
  });

  it('regra desconhecida (ex.: texto do banco que não é de nenhuma versão) → erro, nunca meio-par em silêncio', () => {
    for (const rule of ['half-up-v9', '', 'NBR5891-HALF-EVEN-V1']) {
      expect(() => divideByRule(5n, 10n, rule as MoneyRoundingRuleVersion), rule).toThrowError(/MONEY_ROUNDING_RULE_UNKNOWN/u);
    }
  });
});

describe('F3-FIX10: acumulado do índice com empate em dígito ímpar', () => {
  it('0,5 % e 0,0003 % → 0,5003015 % → 0,500302 (ímpar sobe); negativo simétrico; os dois acumuladores iguais', () => {
    expect(accumulate(['0.5', '0.0003'])).toBe('0.500302');
    expect(accumulatePercents(['0.5', '0.0003'])).toBe('0.500302');
    // 0,995 × 1,000003 = 0,995002985 → −0,4997015 % → −0,499702.
    expect(accumulate(['-0.5', '0.0003'])).toBe('-0.499702');
    expect(accumulatePercents(['-0.5', '0.0003'])).toBe('-0.499702');
  });
});

describe('F3-FIX10: catálogo — `inteiro` nunca zera preço positivo (piso de R$ 1,00)', () => {
  it('R$ 0,50 → R$ 1,00 (antes R$ 0,00); R$ 0,01 → R$ 1,00; R$ 0,49 → R$ 1,00; R$ 0,00 continua R$ 0,00', () => {
    expect(applyRounding(50, 'inteiro')).toBe(100);
    expect(applyRounding(1, 'inteiro')).toBe(100);
    expect(applyRounding(49, 'inteiro')).toBe(100);
    expect(applyRounding(0, 'inteiro')).toBe(0);
  });

  it('acima de R$ 1,00 a regra NBR 5891 não muda: R$ 1,50 → R$ 2,00; R$ 2,50 → R$ 2,00; R$ 10,50 → R$ 10,00', () => {
    expect(applyRounding(150, 'inteiro')).toBe(200);
    expect(applyRounding(250, 'inteiro')).toBe(200);
    expect(applyRounding(1_050, 'inteiro')).toBe(1_000);
  });

  it('reajuste −90 % de R$ 5,00 com "inteiro": R$ 0,50 → R$ 1,00', () => {
    expect(adjustedPriceCents(500, { mode: 'percentual', value: -9_000, rounding: 'inteiro' } as Parameters<typeof adjustedPriceCents>[1])).toBe(100);
  });
});
