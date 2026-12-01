import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryPricingRepository, PricingError } from '../api/src/pricing/index.js';

import type { InMemoryPricingTransaction, PriceListInput, PricingErrorCode } from '../api/src/pricing/index.js';

/*
 * F2-C1: repositório de preços em memória (app de teste), com o mesmo contrato e as mesmas
 * recusas do Postgres (pricing.integration.test.ts prova o banco). Escopo por empresa: B nunca
 * enxerga a A.
 */
const scopeA = { tenantId: 'tenant-c1', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-c1', companyId: 'empresa-b' };
const ITEM = 'f1c1a000-0000-4000-8000-000000000001';
const VARIANT = 'f1c1a000-0000-4000-8000-0000000000a1';
const actor = 'user-dono';

async function rejection(promise: Promise<unknown>): Promise<PricingError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PricingError);
    return error as PricingError;
  }
  throw new Error('esperava PricingError');
}

describe('InMemoryPricingRepository', () => {
  let repository: InMemoryPricingRepository;
  const tx = <T>(work: (transaction: InMemoryPricingTransaction) => Promise<T>) => repository.transaction(work);

  beforeEach(() => {
    repository = new InMemoryPricingRepository();
  });

  describe('tabelas de preço', () => {
    it('cria com itens, lê com itens e lista com contagem, sem vazar para outra empresa', async () => {
      const created = await tx((t) => repository.createPriceList(t, scopeA, {
        name: 'Atacado', kind: 'fixa', appliesTo: 'produtos', active: true,
        items: [{ itemId: ITEM, priceCents: 1500 }, { itemId: ITEM, variantId: VARIANT, priceCents: 1200 }],
      }, actor));
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/u);
      expect(await repository.getPriceList(scopeA, created.id)).toEqual(created);
      expect(created.items).toHaveLength(2);
      expect(await repository.listPriceLists(scopeA)).toEqual([expect.objectContaining({ id: created.id, name: 'Atacado', itemCount: 2 })]);
      expect(await repository.getPriceList(scopeB, created.id)).toBeNull();
      expect(await repository.listPriceLists(scopeB)).toEqual([]);
    });

    it('aceita id informado (migração com o mesmo id) e recusa id repetido', async () => {
      const id = 'f1c1b000-0000-4000-8000-000000000042';
      await tx((t) => repository.createPriceList(t, scopeA, { id, name: 'Varejo', kind: 'percentual', adjustmentBp: 500, appliesTo: 'todos', active: true }, actor));
      expect((await repository.getPriceList(scopeA, id))?.adjustmentBp).toBe(500);
      const error = await rejection(tx((t) => repository.createPriceList(t, scopeA, { id, name: 'Outra', kind: 'fixa', appliesTo: 'todos', active: true }, actor)));
      expect(error.code).toBe('PRICING_ID_DUPLICATE');
    });

    it('nome repetido na empresa (sem diferenciar maiúsculas) → PRICE_LIST_NAME_DUPLICATE; outra empresa pode', async () => {
      await tx((t) => repository.createPriceList(t, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor));
      const error = await rejection(tx((t) => repository.createPriceList(t, scopeA, { name: ' atacado ', kind: 'fixa', appliesTo: 'todos', active: true }, actor)));
      expect(error.code).toBe('PRICE_LIST_NAME_DUPLICATE');
      await expect(tx((t) => repository.createPriceList(t, scopeB, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor))).resolves.toBeDefined();
    });

    it('regras de forma: percentual exige ajuste; fixa não tem ajuste; validade em ordem; item repetido; preço negativo', async () => {
      const cases: Array<[PriceListInput, PricingErrorCode]> = [
        [{ name: 'A', kind: 'percentual', appliesTo: 'todos', active: true }, 'PRICE_LIST_INVALID'],
        [{ name: 'B', kind: 'fixa', adjustmentBp: 100, appliesTo: 'todos', active: true }, 'PRICE_LIST_INVALID'],
        [{ name: 'C', kind: 'percentual', adjustmentBp: -10000, appliesTo: 'todos', active: true }, 'PRICE_LIST_INVALID'],
        [{ name: 'D', kind: 'fixa', appliesTo: 'todos', active: true, validFrom: '2026-12-10', validTo: '2026-12-01' }, 'PRICING_VALIDITY_INVALID'],
        [{ name: 'E', kind: 'fixa', appliesTo: 'todos', active: true, validFrom: '2026-02-30' }, 'PRICING_DATE_INVALID'],
        [{ name: 'F', kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: ITEM, priceCents: 1 }, { itemId: ITEM, priceCents: 2 }] }, 'PRICE_LIST_ITEM_DUPLICATE'],
        [{ name: 'G', kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: ITEM, priceCents: -1 }] }, 'PRICE_LIST_INVALID'],
        [{ name: 'H', kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: ITEM, priceCents: 12.5 }] }, 'PRICE_LIST_INVALID'],
        [{ name: '  ', kind: 'fixa', appliesTo: 'todos', active: true }, 'PRICE_LIST_INVALID'],
      ];
      for (const [input, code] of cases) {
        expect((await rejection(tx((t) => repository.createPriceList(t, scopeA, input, actor)))).code, input.name).toBe(code);
      }
      expect(await repository.listPriceLists(scopeA)).toEqual([]);
    });

    it('troca os itens em lote, atualiza o cabeçalho e devolve antes/depois', async () => {
      const created = await tx((t) => repository.createPriceList(t, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true, items: [{ itemId: ITEM, priceCents: 1500 }] }, actor));
      const replaced = await tx((t) => repository.replacePriceListItems(t, scopeA, created.id, [{ itemId: ITEM, variantId: VARIANT, priceCents: 900 }], actor));
      expect(replaced.items).toEqual([{ itemId: ITEM, variantId: VARIANT, priceCents: 900 }]);
      const { before, after } = await tx((t) => repository.updatePriceList(t, scopeA, created.id, { kind: 'percentual', adjustmentBp: -1000 }, actor));
      expect(before.kind).toBe('fixa');
      expect(after).toEqual(expect.objectContaining({ kind: 'percentual', adjustmentBp: -1000, items: replaced.items }));
      const invalid = await rejection(tx((t) => repository.updatePriceList(t, scopeA, created.id, { adjustmentBp: null }, actor)));
      expect(invalid.code).toBe('PRICE_LIST_INVALID');
    });

    it('lote acima de 5 000 linhas → PRICE_LIST_TOO_MANY_ITEMS', async () => {
      const created = await tx((t) => repository.createPriceList(t, scopeA, { name: 'Grande', kind: 'fixa', appliesTo: 'todos', active: true }, actor));
      const items = Array.from({ length: 5001 }, (_, index) => ({ itemId: `f1c1a000-0000-4000-8000-${String(index).padStart(12, '0')}`, priceCents: 100 }));
      expect((await rejection(tx((t) => repository.replacePriceListItems(t, scopeA, created.id, items, actor)))).code).toBe('PRICE_LIST_TOO_MANY_ITEMS');
    });

    it('apagar some da lista e libera o nome; transação que falha desfaz tudo', async () => {
      const created = await tx((t) => repository.createPriceList(t, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor));
      await tx((t) => repository.softDeletePriceList(t, scopeA, created.id, actor));
      expect(await repository.getPriceList(scopeA, created.id)).toBeNull();
      expect(await repository.listPriceLists(scopeA)).toEqual([]);
      expect((await rejection(tx((t) => repository.softDeletePriceList(t, scopeA, created.id, actor)))).code).toBe('PRICE_LIST_NOT_FOUND');
      await expect(tx(async (t) => {
        await repository.createPriceList(t, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor);
        throw new Error('desfaz');
      })).rejects.toThrow('desfaz');
      expect(await repository.listPriceLists(scopeA)).toEqual([]);
    });

    it('empresa B não altera nem apaga tabela da A', async () => {
      const created = await tx((t) => repository.createPriceList(t, scopeA, { name: 'Atacado', kind: 'fixa', appliesTo: 'todos', active: true }, actor));
      expect((await rejection(tx((t) => repository.updatePriceList(t, scopeB, created.id, { name: 'Roubada' }, actor)))).code).toBe('PRICE_LIST_NOT_FOUND');
      expect((await rejection(tx((t) => repository.replacePriceListItems(t, scopeB, created.id, [], actor)))).code).toBe('PRICE_LIST_NOT_FOUND');
      expect((await rejection(tx((t) => repository.softDeletePriceList(t, scopeB, created.id, actor)))).code).toBe('PRICE_LIST_NOT_FOUND');
      expect((await repository.getPriceList(scopeA, created.id))?.name).toBe('Atacado');
    });
  });

  describe('vendedores', () => {
    it('cria, acha pelo usuário, recusa usuário repetido e percentual fora de 0..100 %', async () => {
      const ana = await tx((t) => repository.createSalesperson(t, scopeA, { name: 'Ana', userId: 'user-ana', email: 'ana@example.test', defaultCommissionBp: 250, active: true }, actor));
      expect(await repository.findSalespersonByUserId(scopeA, 'user-ana')).toEqual(ana);
      expect(await repository.findSalespersonByUserId(scopeB, 'user-ana')).toBeNull();
      expect((await rejection(tx((t) => repository.createSalesperson(t, scopeA, { name: 'Ana 2', userId: 'user-ana', active: true }, actor)))).code).toBe('SALESPERSON_USER_DUPLICATE');
      expect((await rejection(tx((t) => repository.createSalesperson(t, scopeA, { name: 'X', defaultCommissionBp: 10001, active: true }, actor)))).code).toBe('SALESPERSON_INVALID');
      expect((await rejection(tx((t) => repository.createSalesperson(t, scopeA, { name: '', active: true }, actor)))).code).toBe('SALESPERSON_INVALID');
      const { after } = await tx((t) => repository.updateSalesperson(t, scopeA, ana.id, { defaultCommissionBp: null, active: false }, actor));
      expect(after.defaultCommissionBp).toBeUndefined();
      expect(await repository.listSalespeople(scopeA, { active: true })).toEqual([]);
      expect(await repository.listSalespeople(scopeA)).toHaveLength(1);
      await tx((t) => repository.softDeleteSalesperson(t, scopeA, ana.id, actor));
      // Apagado libera o vínculo com o usuário.
      await expect(tx((t) => repository.createSalesperson(t, scopeA, { name: 'Ana nova', userId: 'user-ana', active: true }, actor))).resolves.toBeDefined();
    });
  });

  describe('regras de comissão', () => {
    it('cria por camada, valida o alvo do escopo, exige vendedor da empresa e filtra "só os seus"', async () => {
      const ana = await tx((t) => repository.createSalesperson(t, scopeA, { name: 'Ana', active: true }, actor));
      const beto = await tx((t) => repository.createSalesperson(t, scopeA, { name: 'Beto', active: true }, actor));
      const general = await tx((t) => repository.createCommissionRule(t, scopeA, { salespersonId: null, scope: 'geral', percentBp: 300, base: 'faturamento', active: true }, actor));
      const anaRule = await tx((t) => repository.createCommissionRule(t, scopeA, { salespersonId: ana.id, scope: 'item', itemId: ITEM, percentBp: 500, base: 'recebimento', active: true }, actor));
      const betoRule = await tx((t) => repository.createCommissionRule(t, scopeA, { salespersonId: beto.id, scope: 'geral', percentBp: 400, base: 'faturamento', active: true }, actor));

      expect((await repository.listCommissionRules(scopeA)).map((rule) => rule.id).sort()).toEqual([general.id, anaRule.id, betoRule.id].sort());
      expect((await repository.listCommissionRules(scopeA, { visibleToSalespersonIds: [ana.id] })).map((rule) => rule.id).sort())
        .toEqual([general.id, anaRule.id].sort());
      expect(await repository.listCommissionRules(scopeB)).toEqual([]);

      const invalid = [
        [{ salespersonId: null, scope: 'item', percentBp: 1, base: 'faturamento', active: true }, 'COMMISSION_RULE_INVALID'],
        [{ salespersonId: null, scope: 'geral', itemId: ITEM, percentBp: 1, base: 'faturamento', active: true }, 'COMMISSION_RULE_INVALID'],
        [{ salespersonId: null, scope: 'categoria', percentBp: 1, base: 'faturamento', active: true }, 'COMMISSION_RULE_INVALID'],
        [{ salespersonId: null, scope: 'geral', percentBp: 10001, base: 'faturamento', active: true }, 'COMMISSION_RULE_INVALID'],
        [{ salespersonId: null, scope: 'geral', percentBp: 100, base: 'faturamento', active: true, validFrom: '2026-12-02', validTo: '2026-12-01' }, 'PRICING_VALIDITY_INVALID'],
        [{ salespersonId: 'f1c1c000-0000-4000-8000-0000000000ff', scope: 'geral', percentBp: 100, base: 'faturamento', active: true }, 'COMMISSION_RULE_SALESPERSON_NOT_FOUND'],
      ] as const;
      for (const [input, code] of invalid) {
        expect((await rejection(tx((t) => repository.createCommissionRule(t, scopeA, input, actor)))).code).toBe(code);
      }
      // Vendedor de outra empresa não serve.
      expect((await rejection(tx((t) => repository.createCommissionRule(t, scopeB, { salespersonId: ana.id, scope: 'geral', percentBp: 1, base: 'faturamento', active: true }, actor)))).code)
        .toBe('COMMISSION_RULE_SALESPERSON_NOT_FOUND');

      const { before, after } = await tx((t) => repository.updateCommissionRule(t, scopeA, anaRule.id, { scope: 'geral', itemId: null, percentBp: 650 }, actor));
      expect(before.scope).toBe('item');
      expect(after).toEqual(expect.objectContaining({ scope: 'geral', percentBp: 650 }));
      expect(after.itemId).toBeUndefined();
      await tx((t) => repository.softDeleteCommissionRule(t, scopeA, general.id, actor));
      expect(await repository.getCommissionRule(scopeA, general.id)).toBeNull();
    });
  });
});
