import { describe, expect, it } from 'vitest';

import { CatalogError, InMemoryCatalogRepository } from '../api/src/catalog/index.js';

import type { CatalogItemInput } from '../api/src/catalog/index.js';

/*
 * F2-FIX15 no catálogo em memória (mesmo contrato do Postgres, que está em
 * f2-fix15-cadastros.integration.test.ts):
 *   - item 28: variação usada (componente de kit ou fonte de uso informada: venda, orçamento,
 *     contrato, PDV, tabela de preço, estoque) não sai do item — VARIANT_IN_USE, como o item tem
 *     CATALOG_ITEM_IN_USE; a variação não usada sai normalmente;
 *   - item 29: categoria-pai que já está dentro da categoria (A→B→A, A→B→C→A) — CATEGORY_CYCLE.
 */
const scope = { tenantId: 'tenant-fix15', companyId: 'empresa-a' };
const actor = 'user-dono';

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof CatalogError ? error.code : `OUTRO: ${(error as Error).message}`;
  }
  return 'NO_ERROR';
}

function shirt(): CatalogItemInput {
  return {
    type: 'produto', format: 'com_variacao', name: 'Camiseta', sku: 'CAM', unit: 'UN', salePriceCents: 5000, fiscal: {},
    variants: [{ attributes: { Tamanho: 'P' }, sku: 'CAM-P' }, { attributes: { Tamanho: 'M' }, sku: 'CAM-M' }],
  };
}

describe('F2-FIX15 item 28: variação em uso não sai do item', () => {
  it('variação usada como componente de kit: VARIANT_IN_USE; a outra sai', async () => {
    const catalog = new InMemoryCatalogRepository();
    const item = await catalog.transaction((tx) => catalog.create(tx, scope, shirt(), actor));
    const [small, medium] = item.variants;
    await catalog.transaction((tx) => catalog.create(tx, scope, {
      type: 'kit', format: 'simples', name: 'Kit camiseta', sku: 'KIT-CAM', unit: 'UN', salePriceCents: 5000, fiscal: {},
      kit: { pricing: 'fixo', components: [{ componentItemId: item.id, componentVariantId: medium!.id, quantity: '1', unitPriceCents: 5000 }] },
    }, actor));
    const keep = (variant: typeof small) => ({ variants: [{ id: variant!.id, attributes: variant!.attributes, sku: variant!.sku }] });
    expect(await codeOf(catalog.transaction((tx) => catalog.update(tx, scope, item.id, keep(small), actor)))).toBe('VARIANT_IN_USE');
    expect((await catalog.get(scope, item.id))?.variants).toHaveLength(2);
    const { after } = await catalog.transaction((tx) => catalog.update(tx, scope, item.id, keep(medium), actor));
    expect(after.variants.map((variant) => variant.id)).toEqual([medium!.id]);
  });

  it('variação apontada por uma fonte de uso (venda, contrato, tabela de preço...): VARIANT_IN_USE', async () => {
    const used = new Set<string>();
    const catalog = new InMemoryCatalogRepository({ variantReferences: [(_scope, variantId) => used.has(variantId)] });
    const item = await catalog.transaction((tx) => catalog.create(tx, scope, shirt(), actor));
    const [small, medium] = item.variants;
    used.add(small!.id);
    const removeSmall = { variants: [{ id: medium!.id, attributes: medium!.attributes, sku: medium!.sku }] };
    expect(await codeOf(catalog.transaction((tx) => catalog.update(tx, scope, item.id, removeSmall, actor)))).toBe('VARIANT_IN_USE');
    used.clear();
    expect(await codeOf(catalog.transaction((tx) => catalog.update(tx, scope, item.id, removeSmall, actor)))).toBe('NO_ERROR');
  });

  it('mensagem em português com a próxima ação', () => {
    expect(new CatalogError('VARIANT_IN_USE').message).toBe('Esta variação já foi usada (venda, orçamento, contrato, PDV, compra, tabela de preço, kit ou estoque). Inative a variação em vez de excluir.');
  });
});

describe('F2-FIX15 item 29: categoria sem ciclo', () => {
  it('A→B→A e A→B→C→A: CATEGORY_CYCLE; pai fora da árvore continua aceito', async () => {
    const catalog = new InMemoryCatalogRepository();
    const create = (name: string, parentId?: string) => catalog.transaction((tx) => catalog.createCategory(tx, scope, { name, ...(parentId ? { parentId } : {}) }, actor));
    const move = (id: string, parentId: string) => catalog.transaction((tx) => catalog.updateCategory(tx, scope, id, { parentId }, actor));
    const a = await create('A');
    const b = await create('B', a.id);
    const c = await create('C', b.id);
    expect(await codeOf(move(a.id, b.id))).toBe('CATEGORY_CYCLE');
    expect(await codeOf(move(a.id, c.id))).toBe('CATEGORY_CYCLE');
    expect(await codeOf(move(a.id, a.id))).toBe('CATEGORY_INVALID');
    const d = await create('D');
    expect(await codeOf(move(a.id, d.id))).toBe('NO_ERROR');
  });

  it('mensagem em português com a próxima ação', () => {
    expect(new CatalogError('CATEGORY_CYCLE').message).toBe('A categoria-pai escolhida fica dentro desta categoria (formaria um ciclo). Escolha outra categoria-pai.');
  });
});
