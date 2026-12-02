import { beforeEach, describe, expect, it } from 'vitest';

import { CatalogError, InMemoryCatalogRepository } from '../api/src/catalog/index.js';

import type { CatalogItemInput } from '../api/src/catalog/index.js';

/*
 * F2-B2: repositório do catálogo em memória (app de teste e desenvolvimento sem banco), com o
 * mesmo contrato do Postgres (catalog.integration.test.ts): SKU único na empresa entre itens e
 * variações, kit sem kit, exclusão lógica, empresa B isolada e transação que desfaz tudo.
 */
const scopeA = { tenantId: 'tenant-1', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-1', companyId: 'empresa-b' };
const actor = 'user-1';

function product(overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  return { type: 'produto', format: 'simples', name: 'Arroz tipo 1', sku: 'ARZ-1', unit: 'UN', salePriceCents: 2990, fiscal: { ncm: '10063021' }, ...overrides };
}

async function errorOf(promise: Promise<unknown>): Promise<CatalogError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CatalogError);
    return error as CatalogError;
  }
  throw new Error('esperava CatalogError');
}

describe('InMemoryCatalogRepository', () => {
  let repository: InMemoryCatalogRepository;

  beforeEach(() => {
    repository = new InMemoryCatalogRepository();
  });

  it('cria e lê produto com variações, normalizando atributos e dono', async () => {
    const created = await repository.transaction((tx) => repository.create(tx, scopeA, product({
      name: '  Camiseta básica ', sku: 'CAM', format: 'com_variacao',
      variants: [
        { attributes: { ' Cor ': ' Azul ', Tamanho: 'P' }, sku: 'CAM-AZ-P', salePriceCents: 4990 },
        { attributes: { Cor: 'Azul', Tamanho: 'M' }, sku: 'CAM-AZ-M', active: false },
      ],
    }), actor));
    expect(created).toMatchObject({
      type: 'produto', format: 'com_variacao', name: 'Camiseta básica', sku: 'CAM', unit: 'UN',
      salePriceCents: 2990, active: true, ownerId: actor, isDemo: false, kit: null,
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(created.variants).toHaveLength(2);
    expect(created.variants[0]).toMatchObject({ attributes: { Cor: 'Azul', Tamanho: 'P' }, sku: 'CAM-AZ-P', salePriceCents: 4990, active: true });
    expect(created.variants[1]).toMatchObject({ sku: 'CAM-AZ-M', active: false });
    expect(await repository.get(scopeA, created.id)).toEqual(created);
    expect(await repository.findBySku(scopeA, 'cam-az-m')).toEqual({ itemId: created.id, variantId: created.variants[1]!.id });
    expect(await repository.findBySku(scopeA, 'CAM')).toEqual({ itemId: created.id });
  });

  it('kit "soma" grava o preço calculado e normaliza a quantidade', async () => {
    const [a, b] = await repository.transaction(async (tx) => [
      await repository.create(tx, scopeA, product({ sku: 'A', salePriceCents: 1000 }), actor),
      await repository.create(tx, scopeA, product({ sku: 'B', salePriceCents: 500 }), actor),
    ]);
    const kit = await repository.transaction((tx) => repository.create(tx, scopeA, product({
      type: 'kit', sku: 'KIT', unit: 'KIT', salePriceCents: 1,
      kit: { pricing: 'soma', components: [
        { componentItemId: a!.id, quantity: '2.0000', unitPriceCents: 1000 },
        { componentItemId: b!.id, quantity: '1', unitPriceCents: 500 },
      ] },
    }), actor));
    expect(kit.salePriceCents).toBe(2500);
    expect(kit.kit).toEqual({ pricing: 'soma', components: [
      { componentItemId: a!.id, quantity: '2', unitPriceCents: 1000 },
      { componentItemId: b!.id, quantity: '1', unitPriceCents: 500 },
    ] });
  });

  it('SKU repetido na empresa (item ou variação, qualquer caixa) é recusado; outra empresa pode usar', async () => {
    const first = await repository.transaction((tx) => repository.create(tx, scopeA, product({
      sku: 'CAM', format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: 'CAM-AZ' }],
    }), actor));
    const againItem = await errorOf(repository.transaction((tx) => repository.create(tx, scopeA, product({ sku: 'cam-az' }), actor)));
    expect(againItem.code).toBe('SKU_DUPLICATE');
    expect(againItem.details).toEqual({ field: 'sku', sku: 'cam-az', existingItemId: first.id });
    const againVariant = await errorOf(repository.transaction((tx) => repository.create(tx, scopeA, product({
      sku: 'OUTRO', format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: 'cam' }],
    }), actor)));
    expect(againVariant.code).toBe('SKU_DUPLICATE');
    expect(againVariant.details).toMatchObject({ field: 'variants.0.sku', existingItemId: first.id });
    await expect(repository.transaction((tx) => repository.create(tx, scopeB, product({ sku: 'CAM' }), actor))).resolves.toMatchObject({ sku: 'CAM' });
  });

  it('erro de regra recusa com a lista de problemas; aviso não impede', async () => {
    const invalid = await errorOf(repository.transaction((tx) => repository.create(tx, scopeA, product({ unit: 'XX', name: '' }), actor)));
    expect(invalid.code).toBe('CATALOG_ITEM_INVALID');
    expect(invalid.issues.map((issue) => issue.code)).toEqual(['NAME_REQUIRED', 'UNIT_INVALID']);
    await expect(repository.transaction((tx) => repository.create(tx, scopeA, product({ fiscal: {} }), actor))).resolves.toMatchObject({ fiscal: {} });
  });

  it('kit não aceita kit, componente de outra empresa nem componente inexistente', async () => {
    const component = await repository.transaction((tx) => repository.create(tx, scopeA, product({ sku: 'C1' }), actor));
    const kit = await repository.transaction((tx) => repository.create(tx, scopeA, product({
      type: 'kit', sku: 'K1', kit: { pricing: 'fixo', components: [{ componentItemId: component.id, quantity: '1', unitPriceCents: 100 }] },
    }), actor));
    const nested = await errorOf(repository.transaction((tx) => repository.create(tx, scopeA, product({
      type: 'kit', sku: 'K2', kit: { pricing: 'fixo', components: [{ componentItemId: kit.id, quantity: '1', unitPriceCents: 100 }] },
    }), actor)));
    expect(nested.issues.map((issue) => issue.code)).toEqual(['KIT_NESTED']);
    const otherCompany = await errorOf(repository.transaction((tx) => repository.create(tx, scopeB, product({
      type: 'kit', sku: 'K3', kit: { pricing: 'fixo', components: [{ componentItemId: component.id, quantity: '1', unitPriceCents: 100 }] },
    }), actor)));
    expect(otherCompany.issues.map((issue) => issue.code)).toEqual(['KIT_COMPONENT_NOT_FOUND']);
  });

  it('lista por tipo, texto sem acento, SKU de variação, categoria e ativo, com total e página', async () => {
    const category = await repository.transaction((tx) => repository.createCategory(tx, scopeA, { name: 'Grãos' }, actor));
    await repository.transaction(async (tx) => {
      await repository.create(tx, scopeA, product({ name: 'Café Especial', sku: 'CAF', categoryId: category.id }), actor);
      await repository.create(tx, scopeA, product({ name: 'Consultoria', sku: 'SRV', type: 'servico', unit: 'H', fiscal: { serviceCodeLc116: '01.07' } }), actor);
      await repository.create(tx, scopeA, product({ name: 'Camiseta', sku: 'CAM', format: 'com_variacao', variants: [{ attributes: { Cor: 'Azul' }, sku: 'CAM-AZUL-77' }] }), actor);
      await repository.create(tx, scopeA, product({ name: 'Açúcar', sku: 'ACU', active: false }), actor);
    });
    const page = { page: 1, pageSize: 50 };
    expect((await repository.list(scopeA, { ...page, search: 'cafe' })).items.map((item) => item.sku)).toEqual(['CAF']);
    expect((await repository.list(scopeA, { ...page, search: 'ACUCAR' })).items.map((item) => item.sku)).toEqual(['ACU']);
    expect((await repository.list(scopeA, { ...page, search: 'azul-77' })).items.map((item) => item.sku)).toEqual(['CAM']);
    expect((await repository.list(scopeA, { ...page, types: ['servico'] })).items.map((item) => item.sku)).toEqual(['SRV']);
    expect((await repository.list(scopeA, { ...page, categoryId: category.id })).items.map((item) => item.sku)).toEqual(['CAF']);
    expect((await repository.list(scopeA, { ...page, active: false })).items.map((item) => item.sku)).toEqual(['ACU']);
    const firstPage = await repository.list(scopeA, { page: 1, pageSize: 2 });
    expect(firstPage.total).toBe(4);
    expect(firstPage.items.map((item) => item.name)).toEqual(['Açúcar', 'Café Especial']);
    expect((await repository.list(scopeA, { page: 2, pageSize: 2 })).items.map((item) => item.name)).toEqual(['Camiseta', 'Consultoria']);
    expect(await repository.list(scopeB, page)).toEqual({ items: [], total: 0 });
    expect(await repository.get(scopeB, firstPage.items[0]!.id)).toBeNull();
  });

  it('atualiza: troca variações mantendo id, libera SKU de variação removida e não muda o tipo', async () => {
    const created = await repository.transaction((tx) => repository.create(tx, scopeA, product({
      sku: 'CAM', format: 'com_variacao', variants: [
        { attributes: { Cor: 'Azul' }, sku: 'CAM-AZ' },
        { attributes: { Cor: 'Verde' }, sku: 'CAM-VD' },
      ],
    }), actor));
    const [azul, verde] = created.variants;
    const { before, after } = await repository.transaction((tx) => repository.update(tx, scopeA, created.id, {
      name: 'Camiseta nova', salePriceCents: 3990,
      variants: [{ id: azul!.id, attributes: { Cor: 'Azul' }, sku: 'CAM-AZ', salePriceCents: 4100 }, { attributes: { Cor: 'Preta' }, sku: 'CAM-PT' }],
    }, 'user-2'));
    expect(before).toEqual(created);
    expect(after).toMatchObject({ name: 'Camiseta nova', salePriceCents: 3990, ownerId: actor });
    expect(after.variants.map((variant) => [variant.sku, variant.salePriceCents])).toEqual([['CAM-AZ', 4100], ['CAM-PT', undefined]]);
    expect(after.variants[0]!.id).toBe(azul!.id);
    expect(after.variants.some((variant) => variant.id === verde!.id)).toBe(false);
    await expect(repository.transaction((tx) => repository.create(tx, scopeA, product({ sku: 'CAM-VD' }), actor))).resolves.toMatchObject({ sku: 'CAM-VD' });
    const typeChange = await errorOf(repository.transaction((tx) => repository.update(tx, scopeA, created.id, { type: 'servico' }, actor)));
    expect(typeChange.code).toBe('TYPE_IMMUTABLE');
    const unknownVariant = await errorOf(repository.transaction((tx) => repository.update(tx, scopeA, created.id, {
      variants: [{ id: '00000000-0000-4000-8000-000000000000', attributes: { Cor: 'Azul' }, sku: 'CAM-AZ' }],
    }, actor)));
    expect(unknownVariant.code).toBe('VARIANT_NOT_FOUND');
    expect((await errorOf(repository.transaction((tx) => repository.update(tx, scopeB, created.id, { name: 'x' }, actor)))).code).toBe('CATALOG_ITEM_NOT_FOUND');
  });

  it('exclusão lógica some da lista e libera o SKU; componente de kit não pode ser excluído', async () => {
    const component = await repository.transaction((tx) => repository.create(tx, scopeA, product({ sku: 'C1' }), actor));
    const loose = await repository.transaction((tx) => repository.create(tx, scopeA, product({ sku: 'SOLTO' }), actor));
    await repository.transaction((tx) => repository.create(tx, scopeA, product({
      type: 'kit', sku: 'K1', kit: { pricing: 'fixo', components: [{ componentItemId: component.id, quantity: '1', unitPriceCents: 100 }] },
    }), actor));
    expect(await repository.isReferenced(scopeA, component.id)).toBe(true);
    expect(await repository.isReferenced(scopeA, loose.id)).toBe(false);
    expect((await errorOf(repository.transaction((tx) => repository.softDelete(tx, scopeA, component.id, actor)))).code).toBe('CATALOG_ITEM_IN_USE');
    await repository.transaction((tx) => repository.softDelete(tx, scopeA, loose.id, actor));
    expect(await repository.get(scopeA, loose.id)).toBeNull();
    expect((await repository.list(scopeA, { page: 1, pageSize: 50 })).items.map((item) => item.sku)).toEqual(['C1', 'K1']);
    await expect(repository.transaction((tx) => repository.create(tx, scopeA, product({ sku: 'SOLTO' }), actor))).resolves.toMatchObject({ sku: 'SOLTO' });
    expect((await errorOf(repository.transaction((tx) => repository.softDelete(tx, scopeA, loose.id, actor)))).code).toBe('CATALOG_ITEM_NOT_FOUND');
  });

  it('transação que falha desfaz tudo o que gravou', async () => {
    await expect(repository.transaction(async (tx) => {
      await repository.create(tx, scopeA, product({ sku: 'X1' }), actor);
      throw new Error('falha depois de gravar');
    })).rejects.toThrow('falha depois de gravar');
    expect(await repository.list(scopeA, { page: 1, pageSize: 50 })).toEqual({ items: [], total: 0 });
    await expect(repository.create({ id: 999 }, scopeA, product(), actor)).rejects.toThrow('CATALOG_TRANSACTION_CLOSED');
  });

  it('categorias: nome único sem caixa, categoria inexistente recusada e categoria em uso não sai', async () => {
    const graos = await repository.transaction((tx) => repository.createCategory(tx, scopeA, { name: 'Grãos' }, actor));
    expect((await errorOf(repository.transaction((tx) => repository.createCategory(tx, scopeA, { name: ' grãos ' }, actor)))).code).toBe('CATEGORY_DUPLICATE');
    expect((await errorOf(repository.transaction((tx) => repository.create(tx, scopeA, product({ categoryId: '00000000-0000-4000-8000-000000000001' }), actor)))).code).toBe('CATEGORY_NOT_FOUND');
    expect((await errorOf(repository.transaction((tx) => repository.create(tx, scopeB, product({ categoryId: graos.id }), actor)))).code).toBe('CATEGORY_NOT_FOUND');
    await repository.transaction((tx) => repository.create(tx, scopeA, product({ categoryId: graos.id }), actor));
    expect((await errorOf(repository.transaction((tx) => repository.softDeleteCategory(tx, scopeA, graos.id, actor)))).code).toBe('CATEGORY_IN_USE');
    const renamed = await repository.transaction((tx) => repository.updateCategory(tx, scopeA, graos.id, { name: 'Cereais' }, actor));
    expect(renamed.after.name).toBe('Cereais');
    const vazia = await repository.transaction((tx) => repository.createCategory(tx, scopeA, { name: 'Vazia', parentId: graos.id }, actor));
    expect(vazia.parentId).toBe(graos.id);
    await repository.transaction((tx) => repository.softDeleteCategory(tx, scopeA, vazia.id, actor));
    expect((await repository.listCategories(scopeA)).map((category) => category.name)).toEqual(['Cereais']);
    expect(await repository.listCategories(scopeB)).toEqual([]);
  });
});
