import { describe, expect, it } from 'vitest';

import {
  cashMovementBodySchema,
  closeRegisterBodySchema,
  finalizeSaleBodySchema,
  openRegisterBodySchema,
} from '../api/src/routes/pos/pos.schemas.js';

/*
 * F2-FIX19 (parecer Codex da FIX17/18, achado 4): `z.coerce.number()` transformava null e texto vazio em
 * 0 e true em 1 no dinheiro (e na quantidade) do PDV principal. Agora só número ou texto numérico
 * ("10.50", como os formulários mandam) passam; null, '', espaço, booleano, objeto e texto não numérico
 * → 400 (a rota devolve 400 quando o esquema recusa).
 */
const sale = (overrides: Record<string, unknown> = {}, item: Record<string, unknown> = {}) => ({
  items: [{ productId: 'p-1', name: 'Produto', unitPrice: 10, quantity: 1, ...item }],
  payments: [{ method: 'pix', amount: 10 }],
  discount: 0,
  subtotal: 10,
  total: 10,
  ...overrides,
});

const INVALID: unknown[] = [null, '', '   ', true, false, {}, [], 'abc', '10,50', '0x10', '1e3', 'Infinity', Number.NaN];

describe('F2-FIX19: dinheiro do PDV não aceita null, vazio nem booleano', () => {
  it('abrir caixa: valor inicial inválido → recusado; número e texto numérico → aceitos', () => {
    for (const value of INVALID) {
      expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: value }).success, JSON.stringify(value)).toBe(false);
    }
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: 0 }).success).toBe(true);
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: '100.50' }).success).toBe(true);
    expect(openRegisterBodySchema.safeParse({ operator: 'Ana', initialAmount: ' 7 ' }).success).toBe(true);
  });

  it('fechar caixa e sangria: null/vazio/booleano → recusado', () => {
    for (const value of INVALID) {
      expect(closeRegisterBodySchema.safeParse({ informedAmount: value }).success, JSON.stringify(value)).toBe(false);
      expect(cashMovementBodySchema.safeParse({ type: 'sangria', operator: 'Ana', amount: value }).success, JSON.stringify(value)).toBe(false);
    }
    expect(cashMovementBodySchema.safeParse({ type: 'suprimento', operator: 'Ana', amount: '25.90' }).success).toBe(true);
  });

  it('finalizar venda: desconto, total, preço, quantidade e pagamento inválidos → recusados', () => {
    for (const value of INVALID) {
      const label = JSON.stringify(value);
      expect(finalizeSaleBodySchema.safeParse(sale({ discount: value })).success, `discount ${label}`).toBe(false);
      expect(finalizeSaleBodySchema.safeParse(sale({ total: value })).success, `total ${label}`).toBe(false);
      expect(finalizeSaleBodySchema.safeParse(sale({}, { unitPrice: value })).success, `unitPrice ${label}`).toBe(false);
      expect(finalizeSaleBodySchema.safeParse(sale({}, { quantity: value })).success, `quantity ${label}`).toBe(false);
      expect(finalizeSaleBodySchema.safeParse(sale({ payments: [{ method: 'pix', amount: value }] })).success, `amount ${label}`).toBe(false);
    }
    const parsed = finalizeSaleBodySchema.safeParse(sale({ discount: '0', subtotal: '10.00', total: '10' }, { unitPrice: '10', quantity: '1' }));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.total).toBe(10);
    expect(parsed.success && parsed.data.items[0]!.quantity).toBe(1);
  });
});
