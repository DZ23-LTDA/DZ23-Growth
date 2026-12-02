import { describe, expect, it } from 'vitest';

import { PosError } from '../api/src/pos/index.js';
import { resolvePosSaleItems, variantDisplayName } from '../api/src/pos/pos-catalog.port.js';

import type { PosCatalogPort, PosSellable } from '../api/src/pos/pos-catalog.port.js';

/*
 * F2-F1: o PDV vende o que está no catálogo novo. Cada item da venda é conferido no catálogo
 * (item ou variação ativos da empresa); o nome gravado é o do catálogo; item inexistente ou inativo
 * → 422 POS_PRODUCT_NOT_FOUND, antes de gravar qualquer coisa. O Postgres real (catalog_items,
 * catalog_item_variants, RLS) está em pos-f2-f1.integration.test.ts.
 */
const scope = { tenantId: 'tenant-f1', companyId: 'empresa-a' };
const CORTE = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';
const POMADA = '069854db-e43c-49ca-8c97-8ca3e202697d';
const AZUL = '11111111-1111-4111-8111-111111111111';

class FakeCatalog implements PosCatalogPort<string> {
  readonly calls: Array<{ productId: string; tx: string | undefined }> = [];
  constructor(private readonly sellables: Record<string, PosSellable>) {}
  async getSellable(_scope: typeof scope, productId: string, tx?: string): Promise<PosSellable | null> {
    this.calls.push({ productId, tx });
    return this.sellables[productId] ?? null;
  }
}

const catalog = () => new FakeCatalog({
  [CORTE]: { id: CORTE, itemId: CORTE, name: 'Corte masculino', unitPriceCents: 6000, isService: true },
  [AZUL]: { id: AZUL, itemId: POMADA, variantId: AZUL, name: 'Pomada (cor: azul)', unitPriceCents: 4000, isService: false },
});

describe('F2-F1: itens da venda do PDV pelo catálogo', () => {
  it('grava o nome do catálogo (item e variação) e lê na transação da venda', async () => {
    const port = catalog();
    const items = await resolvePosSaleItems(port, scope, [
      { productId: CORTE, name: 'nome antigo do carrinho', unitPrice: 60, quantity: 1 },
      { productId: AZUL, name: 'Pomada', unitPrice: 40, quantity: 2, discount: 5 },
    ], 'tx-da-venda');
    expect(items.map(({ productId, name, unitPrice, quantity, discount }) => ({ productId, name, unitPrice, quantity, discount }))).toEqual([
      { productId: CORTE, name: 'Corte masculino', unitPrice: 60, quantity: 1, discount: undefined },
      { productId: AZUL, name: 'Pomada (cor: azul)', unitPrice: 40, quantity: 2, discount: 5 },
    ]);
    expect(items[1]!.sellable).toMatchObject({ itemId: POMADA, variantId: AZUL, isService: false, unitPriceCents: 4000 });
    expect(port.calls.every((call) => call.tx === 'tx-da-venda')).toBe(true);
  });

  it('produto fora do catálogo (ou inativo) → 422 POS_PRODUCT_NOT_FOUND com o id', async () => {
    const missing = '22222222-2222-4222-8222-222222222222';
    const error = await resolvePosSaleItems(catalog(), scope, [
      { productId: CORTE, name: 'Corte', unitPrice: 60, quantity: 1 },
      { productId: missing, name: 'Sumiu', unitPrice: 10, quantity: 1 },
    ]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PosError);
    expect(error).toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422, details: { productId: missing } });
    expect((error as Error).message).toMatch(/catálogo/u);
  });

  it('id que não é do catálogo (texto livre do carrinho antigo) → 422', async () => {
    await expect(resolvePosSaleItems(catalog(), scope, [{ productId: 'produto-1', name: 'Avulso', unitPrice: 1, quantity: 1 }]))
      .rejects.toMatchObject({ code: 'POS_PRODUCT_NOT_FOUND', statusCode: 422 });
  });

  it('o mesmo produto em duas linhas consulta o catálogo uma vez', async () => {
    const port = catalog();
    await resolvePosSaleItems(port, scope, [
      { productId: CORTE, name: 'Corte', unitPrice: 60, quantity: 1 },
      { productId: CORTE, name: 'Corte', unitPrice: 50, quantity: 1 },
    ]);
    expect(port.calls).toHaveLength(1);
  });

  it('nome da variação com os atributos', () => {
    expect(variantDisplayName('Camiseta', { cor: 'azul', tamanho: 'M' })).toBe('Camiseta (cor: azul, tamanho: M)');
    expect(variantDisplayName('Camiseta', {})).toBe('Camiseta');
  });
});
