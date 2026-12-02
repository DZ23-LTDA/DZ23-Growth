import { describe, expect, it } from 'vitest';

import {
  createCommissionRuleBodySchema,
  createPriceListBodySchema,
  createSalespersonBodySchema,
  replacePriceListItemsBodySchema,
  salesSettingsBodySchema,
  updateCommissionRuleBodySchema,
  updatePriceListBodySchema,
  updateSalespersonBodySchema,
} from '../api/src/routes/pricing/pricing.schemas.js';
import { todayInBrazil } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX6 item 7 (MÉDIO, auditoria DeepSeek da onda 3): dinheiro e percentual de preços, vendedores,
 * regras de comissão e configurações de venda têm limite inferior E superior já no zod (400 antes do
 * domínio), com os mesmos limites do domínio (C1): preço 0..MAX_MONEY_CENTS; ajuste da tabela
 * −9 999..100 000 bp; comissão 0..10 000 bp; desconto máximo 0..10 000 bp; validade 1..3 650 dias;
 * parcelas 1..120; intervalo 0..365 dias.
 */
const KEY = 'chave-fix6-0001';
const ITEM = '00000000-0000-4000-8000-000000000001';

function rejects(schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown): boolean {
  return !schema.safeParse(value).success;
}

describe('F2-FIX6 item 7: limites nos schemas de preços', () => {
  it('preço do item da tabela: negativo e acima do teto → recusado; 0 e o teto passam', () => {
    const body = (priceCents: number) => ({ idempotencyKey: KEY, name: 'Atacado', kind: 'fixa', items: [{ itemId: ITEM, priceCents }] });
    expect(rejects(createPriceListBodySchema, body(-1))).toBe(true);
    expect(rejects(createPriceListBodySchema, body(1e20))).toBe(true);
    expect(rejects(replacePriceListItemsBodySchema, { items: [{ itemId: ITEM, priceCents: -5000 }] })).toBe(true);
    expect(rejects(createPriceListBodySchema, body(0))).toBe(false);
    expect(rejects(createPriceListBodySchema, body(99_999_999_999_999))).toBe(false);
  });

  it('ajuste da tabela percentual: −100 % ou menos e acima de +1 000 % → recusado', () => {
    const body = (adjustmentBp: number) => ({ idempotencyKey: KEY, name: 'Atacado', kind: 'percentual', adjustmentBp });
    expect(rejects(createPriceListBodySchema, body(-10000))).toBe(true);
    expect(rejects(createPriceListBodySchema, body(100001))).toBe(true);
    expect(rejects(updatePriceListBodySchema, { adjustmentBp: -20000 })).toBe(true);
    expect(rejects(createPriceListBodySchema, body(-9999))).toBe(false);
    expect(rejects(createPriceListBodySchema, body(100000))).toBe(false);
  });

  it('comissão padrão do vendedor e percentual da regra: 0 a 100 %', () => {
    expect(rejects(createSalespersonBodySchema, { idempotencyKey: KEY, name: 'Vera', defaultCommissionBp: -1 })).toBe(true);
    expect(rejects(updateSalespersonBodySchema, { defaultCommissionBp: 10001 })).toBe(true);
    expect(rejects(createSalespersonBodySchema, { idempotencyKey: KEY, name: 'Vera', defaultCommissionBp: 10000 })).toBe(false);
    expect(rejects(createCommissionRuleBodySchema, { idempotencyKey: KEY, scope: 'geral', percentBp: -100 })).toBe(true);
    expect(rejects(createCommissionRuleBodySchema, { idempotencyKey: KEY, scope: 'geral', percentBp: 20000 })).toBe(true);
    expect(rejects(updateCommissionRuleBodySchema, { percentBp: 10001 })).toBe(true);
    expect(rejects(createCommissionRuleBodySchema, { idempotencyKey: KEY, scope: 'geral', percentBp: 0 })).toBe(false);
  });

  it('configurações de venda: desconto, validade, parcelas e intervalo dentro da faixa', () => {
    for (const bad of [{ maxDiscountBp: -1 }, { maxDiscountBp: 20000 }, { defaultValidityDays: 0 }, { defaultValidityDays: 3651 },
      { defaultInstallments: 0 }, { defaultInstallments: 121 }, { defaultIntervalDays: -1 }, { defaultIntervalDays: 366 }]) {
      expect(rejects(salesSettingsBodySchema, bad), JSON.stringify(bad)).toBe(true);
    }
    expect(rejects(salesSettingsBodySchema, { maxDiscountBp: 10000, defaultValidityDays: 3650, defaultInstallments: 120, defaultIntervalDays: 0 })).toBe(false);
  });
});

describe('F2-FIX6 BAIXO: "hoje" do preço efetivo no fuso de Brasília', () => {
  it('23h de 01/12 em Brasília (02h UTC do dia 02) ainda é 2026-12-01', () => {
    expect(todayInBrazil(new Date('2026-12-02T02:00:00.000Z'))).toBe('2026-12-01');
  });
});

/*
 * F2-FIX6 item 9 (MÉDIO): GET das configurações de venda não trava a numeração. Ler as configurações
 * usa `peekNext` (SELECT sem FOR UPDATE); `lockNext` (FOR UPDATE) fica só para quem grava.
 */
describe('F2-FIX6 item 9: ler configurações de venda não trava a numeração', () => {
  it('getSettings lê os próximos números sem lockNext', async () => {
    const { PricingApiService, inMemoryPricingApiBackend } = await import('../api/src/pricing/index.js');
    const { DrizzleDocumentSequenceRepository } = await import('../api/src/sequences/index.js');
    const backend = inMemoryPricingApiBackend();
    const locked: string[] = [];
    const peeked: string[] = [];
    const original = backend.sequences;
    const spied = Object.create(original) as typeof original;
    spied.lockNext = async (tx, scope, kind) => { locked.push(kind); return original.lockNext(tx, scope, kind); };
    spied.peekNext = async (tx, scope, kind) => { peeked.push(kind); return original.peekNext(tx, scope, kind); };
    const service = new PricingApiService({ ...backend, sequences: spied });
    const settings = await service.getSettings({ tenantId: 'tenant-fix6', companyId: 'empresa-fix6' });
    expect(settings.nextNumbers).toEqual({ orcamento: 1, pedido: 1, venda: 1, contrato: 1 });
    expect(locked).toEqual([]);
    expect(peeked.sort()).toEqual(['contrato', 'orcamento', 'pedido', 'venda']);
    // Postgres: a leitura não tem FOR UPDATE (prova pelo SQL gerado).
    const statements: string[] = [];
    const fakeTx = { execute: async (query: { queryChunks?: unknown[] }) => { statements.push(JSON.stringify(query)); return { rows: [] }; } };
    await new DrizzleDocumentSequenceRepository().peekNext(fakeTx as never, { tenantId: 't', companyId: 'c' }, 'venda');
    expect(statements.join(' ')).not.toMatch(/FOR UPDATE/iu);
    expect(statements.join(' ')).toMatch(/SELECT next_value/iu);
  });
});
