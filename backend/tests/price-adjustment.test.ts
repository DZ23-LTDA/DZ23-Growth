import { describe, expect, it } from 'vitest';

import {
  PRICE_ADJUSTMENT_MAX_ITEMS,
  PRICE_ADJUSTMENT_TOKEN_TTL_MS,
  PriceAdjustmentError,
  adjustedPriceCents,
  applyRounding,
  buildPriceAdjustmentRows,
  parsePriceAdjustmentRequest,
  priceAdjustmentIdempotencyHash,
  priceRowsHash,
  readPriceAdjustmentToken,
  signPriceAdjustmentToken,
  verifyPriceAdjustmentToken,
} from '../api/src/routes/catalog/price-adjustment.js';

import type { PriceAdjustmentTokenPayload } from '../api/src/routes/catalog/price-adjustment.js';

/*
 * F2-B4: reajuste de preço em lote, regras puras (sem banco, sem rota).
 *   - percentual em pontos-base (1000 = 10 %), somar e definir em centavos;
 *   - arredondamento: nenhum, final ,90, final ,99, inteiro (meio para cima);
 *   - definir 0, percentual de -100 % ou valor não inteiro → PRICE_ADJUSTMENT_INVALID;
 *   - prévia assinada (HMAC), válida 10 minutos, presa à empresa e a quem gerou;
 *   - hash dos preços atuais muda quando qualquer preço do lote muda.
 */
const SECRET = 'segredo-de-teste-do-reajuste-com-32-caracteres-ou-mais';
const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);

function errorCode(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof PriceAdjustmentError) return error.code;
    throw error;
  }
  return 'NO_ERROR';
}

describe('F2-B4: preço reajustado', () => {
  it('+10 % sobre R$ 9,90 com final_90 → R$ 10,90', () => {
    expect(adjustedPriceCents(990, { mode: 'percentual', value: 1000, rounding: 'final_90' })).toBe(1090);
  });

  // F3-ARRED: NBR 5891 — −10 % de 5 centavos = −0,5 → 0 (par): o preço fica R$ 0,05.
  it('percentual sem arredondamento usa a NBR 5891 sobre o preço FINAL (A3; F3-FIX9): +5,25 % de R$ 100,00 = R$ 105,25; -10 % de R$ 0,05 = R$ 0,04', () => {
    expect(adjustedPriceCents(10000, { mode: 'percentual', value: 525, rounding: 'nenhum' })).toBe(10525);
    // 5 × 0,9 = 4,5 centavos → 4 (par). Antes arredondava só o desconto (−0,5 → 0) e dava 5; a lista percentual dá o mesmo 4.
    expect(adjustedPriceCents(5, { mode: 'percentual', value: -1000, rounding: 'nenhum' })).toBe(4);
  });

  it('somar soma centavos (negativo reduz); resultado negativo → PRICE_ADJUSTMENT_NEGATIVE', () => {
    expect(adjustedPriceCents(1000, { mode: 'somar', value: 250, rounding: 'nenhum' })).toBe(1250);
    expect(adjustedPriceCents(1000, { mode: 'somar', value: -250, rounding: 'nenhum' })).toBe(750);
    expect(errorCode(() => adjustedPriceCents(100, { mode: 'somar', value: -250, rounding: 'nenhum' }))).toBe('PRICE_ADJUSTMENT_NEGATIVE');
  });

  it('definir troca o preço (o anterior não importa)', () => {
    expect(adjustedPriceCents(1234, { mode: 'definir', value: 1999, rounding: 'nenhum' })).toBe(1999);
    expect(adjustedPriceCents(0, { mode: 'definir', value: 1999, rounding: 'inteiro' })).toBe(2000);
  });

  it('arredondamentos: final ,90 e ,99 mantêm os reais; inteiro vai ao real mais próximo (NBR 5891: empate → real par; F3-FIX9, L-11)', () => {
    expect(applyRounding(1089, 'final_90')).toBe(1090);
    expect(applyRounding(1095, 'final_90')).toBe(1090);
    expect(applyRounding(50, 'final_90')).toBe(90);
    expect(applyRounding(1001, 'final_99')).toBe(1099);
    expect(applyRounding(1049, 'inteiro')).toBe(1000);
    expect(applyRounding(1050, 'inteiro')).toBe(1000); // antes 1100 (meio para cima)
    expect(applyRounding(1150, 'inteiro')).toBe(1200);
    expect(applyRounding(1234, 'nenhum')).toBe(1234);
  });
});

describe('F2-B4: pedido de reajuste', () => {
  it('definir 0 é recusado (PRICE_ADJUSTMENT_INVALID)', () => {
    expect(errorCode(() => parsePriceAdjustmentRequest({ filter: {}, mode: 'definir', value: 0, rounding: 'nenhum' }))).toBe('PRICE_ADJUSTMENT_INVALID');
  });

  it('recusa valor zero, não inteiro, percentual de -100 % ou menos, modo e arredondamento desconhecidos', () => {
    const cases: unknown[] = [
      { filter: {}, mode: 'percentual', value: 0, rounding: 'nenhum' },
      { filter: {}, mode: 'percentual', value: 10.5, rounding: 'nenhum' },
      { filter: {}, mode: 'percentual', value: -10000, rounding: 'nenhum' },
      { filter: {}, mode: 'somar', value: 0, rounding: 'nenhum' },
      { filter: {}, mode: 'dobrar', value: 10, rounding: 'nenhum' },
      { filter: {}, mode: 'somar', value: 10, rounding: 'final_95' },
      { filter: { itemIds: ['nao-e-uuid'] }, mode: 'somar', value: 10, rounding: 'nenhum' },
      { filter: { type: 'combo' }, mode: 'somar', value: 10, rounding: 'nenhum' },
    ];
    for (const body of cases) expect(errorCode(() => parsePriceAdjustmentRequest(body)), JSON.stringify(body)).toBe('PRICE_ADJUSTMENT_INVALID');
  });

  it('aceita filtro por categoria, tipo e lista de itens (sem repetir) e normaliza', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const parsed = parsePriceAdjustmentRequest({ filter: { itemIds: [id, id], type: 'produto' }, mode: 'percentual', value: 1000, rounding: 'final_90' });
    expect(parsed).toEqual({ filter: { itemIds: [id], type: 'produto' }, mode: 'percentual', value: 1000, rounding: 'final_90' });
  });

  it(`lote limitado a ${PRICE_ADJUSTMENT_MAX_ITEMS} itens`, () => {
    const targets = Array.from({ length: PRICE_ADJUSTMENT_MAX_ITEMS + 1 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, name: `Item ${index}`, type: 'produto' as const, salePriceCents: 100, kitPricing: null,
    }));
    expect(errorCode(() => buildPriceAdjustmentRows(targets, { mode: 'somar', value: 10, rounding: 'nenhum' }))).toBe('PRICE_ADJUSTMENT_TOO_LARGE');
  });

  it('linhas da prévia: antes e depois; kit com preço "soma" fica de fora (o preço vem dos itens)', () => {
    const rows = buildPriceAdjustmentRows([
      { id: 'a', name: 'Arroz', type: 'produto', salePriceCents: 990, kitPricing: null },
      { id: 'k', name: 'Kit soma', type: 'kit', salePriceCents: 2500, kitPricing: 'soma' },
      { id: 'f', name: 'Kit fixo', type: 'kit', salePriceCents: 5000, kitPricing: 'fixo' },
    ], { mode: 'percentual', value: 1000, rounding: 'final_90' });
    expect(rows).toEqual([
      { id: 'a', name: 'Arroz', beforeCents: 990, afterCents: 1090 },
      { id: 'f', name: 'Kit fixo', beforeCents: 5000, afterCents: 5590 },
    ]);
  });
});

describe('F2-B4: prévia assinada', () => {
  const payload: PriceAdjustmentTokenPayload = {
    tenantId: 'tenant-b4',
    companyId: 'empresa-a',
    actorId: 'user-1',
    filter: { categoryId: '22222222-2222-4222-8222-222222222222' },
    mode: 'percentual',
    value: 1000,
    rounding: 'final_90',
    hash: priceRowsHash([{ id: 'a', beforeCents: 990 }]),
    count: 1,
    expiresAt: NOW + PRICE_ADJUSTMENT_TOKEN_TTL_MS,
  };
  const context = { tenantId: 'tenant-b4', companyId: 'empresa-a', actorId: 'user-1' };

  it('volta igual dentro de 10 minutos', () => {
    const token = signPriceAdjustmentToken(payload, SECRET);
    expect(verifyPriceAdjustmentToken(token, SECRET, context, NOW + PRICE_ADJUSTMENT_TOKEN_TTL_MS - 1)).toEqual(payload);
  });

  it('token expirado → PRICE_ADJUSTMENT_EXPIRED', () => {
    const token = signPriceAdjustmentToken(payload, SECRET);
    expect(errorCode(() => verifyPriceAdjustmentToken(token, SECRET, context, NOW + PRICE_ADJUSTMENT_TOKEN_TTL_MS + 1))).toBe('PRICE_ADJUSTMENT_EXPIRED');
  });

  it('token alterado, com outro segredo, de outra empresa ou de outra pessoa → PRICE_ADJUSTMENT_TOKEN_INVALID', () => {
    const token = signPriceAdjustmentToken(payload, SECRET);
    const [body, signature] = token.split('.') as [string, string];
    const forged = `${Buffer.from(JSON.stringify({ ...payload, value: 99999 })).toString('base64url')}.${signature}`;
    expect(errorCode(() => verifyPriceAdjustmentToken(forged, SECRET, context, NOW))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
    expect(errorCode(() => verifyPriceAdjustmentToken(`${body}.${signature}x`, SECRET, context, NOW))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
    expect(errorCode(() => verifyPriceAdjustmentToken(token, `${SECRET}-outro`, context, NOW))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
    expect(errorCode(() => verifyPriceAdjustmentToken(token, SECRET, { ...context, companyId: 'empresa-b' }, NOW))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
    expect(errorCode(() => verifyPriceAdjustmentToken(token, SECRET, { ...context, actorId: 'user-2' }, NOW))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
    expect(errorCode(() => verifyPriceAdjustmentToken('lixo', SECRET, context, NOW))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
  });

  it('corpo assinado não leva empresa nem pessoa (a ligação fica na chave HMAC)', () => {
    const [body] = signPriceAdjustmentToken(payload, SECRET).split('.') as [string];
    const signed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(signed).sort()).toEqual(['count', 'expiresAt', 'filter', 'hash', 'mode', 'rounding', 'value']);
  });

  it('leitura sem validade (para conferir a repetição): aceita vencido, recusa outra pessoa', () => {
    const token = signPriceAdjustmentToken(payload, SECRET);
    expect(readPriceAdjustmentToken(token, SECRET, context)).toEqual(payload);
    expect(errorCode(() => readPriceAdjustmentToken(token, SECRET, { ...context, actorId: 'user-2' }))).toBe('PRICE_ADJUSTMENT_TOKEN_INVALID');
  });

  it('chave de idempotência da aplicação: determinística e separada por inquilino, empresa e pessoa', () => {
    const key = priceAdjustmentIdempotencyHash(context, 'chave-0000001');
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(priceAdjustmentIdempotencyHash({ ...context }, 'chave-0000001')).toBe(key);
    expect(priceAdjustmentIdempotencyHash({ ...context, actorId: 'user-2' }, 'chave-0000001')).not.toBe(key);
    expect(priceAdjustmentIdempotencyHash({ ...context, companyId: 'empresa-b' }, 'chave-0000001')).not.toBe(key);
    expect(priceAdjustmentIdempotencyHash({ ...context, tenantId: 'tenant-outro' }, 'chave-0000001')).not.toBe(key);
    expect(priceAdjustmentIdempotencyHash(context, 'chave-0000002')).not.toBe(key);
  });

  it('hash dos preços muda quando um preço muda e não depende da ordem', () => {
    const base = priceRowsHash([{ id: 'a', beforeCents: 990 }, { id: 'b', beforeCents: 100 }]);
    expect(priceRowsHash([{ id: 'b', beforeCents: 100 }, { id: 'a', beforeCents: 990 }])).toBe(base);
    expect(priceRowsHash([{ id: 'a', beforeCents: 991 }, { id: 'b', beforeCents: 100 }])).not.toBe(base);
  });
});
