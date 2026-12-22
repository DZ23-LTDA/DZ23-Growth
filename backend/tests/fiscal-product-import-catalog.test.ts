import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../api/src/catalog/index.js';
import {
  CatalogFiscalProductImportRepository,
  FiscalFocusError,
  FiscalProductImportService,
  InMemoryFiscalImportLedger,
} from '../api/src/fiscal-focus/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FiscalImportedProduct } from '../api/src/fiscal-focus/index.js';

/**
 * F2-I2: a importação de produtos da NF-e recebida grava no catálogo novo (`catalog_items`), com
 * NCM, unidade e código de barras da nota, custo da nota, auditoria `catalog.item.*` na mesma
 * transação e idempotência pela chave de acesso. Nada lê nem grava `workspace_records` (`products`).
 */
const context = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  companyId: '00000000-0000-4000-8000-000000000011',
  actorId: 'user-1',
  requestId: 'request-1',
};
const scope = { tenantId: context.tenantId, companyId: context.companyId };
const KEY_A = '1'.repeat(44);
const KEY_B = '2'.repeat(44);

function product(overrides: Partial<FiscalImportedProduct> = {}): FiscalImportedProduct {
  return { itemNumber: 1, sku: 'FORN-001', name: 'Parafuso sextavado', quantity: 10, unitPrice: 2.5, ncm: '73181500', cfop: '5102', unit: 'un', barcode: '7891234567895', ...overrides };
}

function setup(options: { failAudit?: boolean } = {}) {
  const repository = new InMemoryCatalogRepository();
  const backend = inMemoryCatalogBackend(repository);
  const ledger = new InMemoryFiscalImportLedger();
  const events: AuditEvent[] = [];
  const stockCalls: Array<{ productId: string; quantity: number; accessKey: string; businessUnitId?: string }> = [];
  // F5-L1 (R-F5-01): a importação não tem mais porta de estoque; a porta passada aqui prova que ela NÃO é chamada.
  const stock = {
    async record(_tx: unknown, _context: unknown, entry: { productId: string; quantity: number; accessKey: string; businessUnitId?: string }) { stockCalls.push({ productId: entry.productId, quantity: entry.quantity, accessKey: entry.accessKey, ...(entry.businessUnitId ? { businessUnitId: entry.businessUnitId } : {}) }); },
  };
  const audit = vi.fn(async (batch: readonly AuditEvent[]) => {
    if (options.failAudit) throw new Error('trilha fora do ar');
    events.push(...batch);
  });
  const importer = new CatalogFiscalProductImportRepository({ backend, ledger, audit, ...{ stock } } as ConstructorParameters<typeof CatalogFiscalProductImportRepository>[0]);
  return { repository, importer, events, stockCalls, audit };
}

describe('F2-I2: importação de NF-e recebida grava no catálogo', () => {
  it('cria o item no catálogo com NCM, unidade, GTIN e custo da nota, dono = quem importou, e audita catalog.item.create', async () => {
    const { repository, importer, events, stockCalls } = setup();

    const result = await importer.import(context, KEY_A, [product()]);

    expect(result).toMatchObject({ accessKey: KEY_A, created: 1, updated: 0, replayed: false });
    const [{ id }] = result.products;
    const item = await repository.get(scope, id!);
    expect(item).toMatchObject({
      type: 'produto', format: 'simples', name: 'Parafuso sextavado', sku: 'FORN-001', unit: 'UN',
      gtin: '7891234567895', costPriceCents: 250, salePriceCents: 250, ownerId: 'user-1', active: true,
      fiscal: expect.objectContaining({ ncm: '73181500' }),
    });
    expect(events).toEqual([expect.objectContaining({ action: 'catalog.item.create', resource: 'catalog_items', recordId: id })]);
    // F5-L1: só catálogo; nenhuma entrada de estoque (era 1 entrada com a quantidade da nota).
    expect(stockCalls).toEqual([]);
  });

  it('repetir a mesma chave de acesso devolve o mesmo resultado sem duplicar item, estoque nem auditoria', async () => {
    const { repository, importer, events, stockCalls } = setup();

    const first = await importer.import(context, KEY_A, [product()]);
    const replay = await importer.import(context, KEY_A, [product()]);

    expect(replay).toMatchObject({ created: 1, updated: 0, replayed: true, products: first.products });
    expect((await repository.list(scope, { page: 1, pageSize: 50 })).total).toBe(1);
    expect(events).toHaveLength(1);
    expect(stockCalls).toHaveLength(0); // F5-L1: era 1 (a entrada só na 1ª vez); agora nenhuma
  });

  it('outra nota com o mesmo código atualiza o item existente (custo e NCM que faltava), mantém o nome do cadastro e audita catalog.item.update', async () => {
    const { repository, importer, events } = setup();
    const first = await importer.import(context, KEY_A, [product({ ncm: undefined })]);
    const id = first.products[0]!.id;
    await repository.transaction((tx) => repository.update(tx, scope, id, { name: 'Parafuso M8 (meu nome)' }, 'user-1'));

    const second = await importer.import(context, KEY_B, [product({ sku: 'forn-001', name: 'PARAF SEXT M8', unitPrice: 3.1, ncm: '73181500' })]);

    expect(second).toMatchObject({ created: 0, updated: 1, products: [{ id, sku: 'forn-001' }] });
    const item = await repository.get(scope, id);
    expect(item).toMatchObject({ name: 'Parafuso M8 (meu nome)', costPriceCents: 310, fiscal: expect.objectContaining({ ncm: '73181500' }) });
    expect(events.map((event) => event.action)).toEqual(['catalog.item.create', 'catalog.item.update']);
  });

  it('unidade fora da lista vira UN, GTIN inválido e "SEM GTIN" ficam de fora e nome longo é cortado', async () => {
    const { repository, importer } = setup();

    const result = await importer.import(context, KEY_A, [
      product({ sku: 'A1', unit: 'UNID', barcode: '1234567890123' }),
      product({ itemNumber: 2, sku: 'A2', unit: 'kg', barcode: undefined, name: 'X'.repeat(300) }),
    ]);

    const [a1, a2] = await Promise.all(result.products.map((entry) => repository.get(scope, entry.id)));
    expect(a1).toMatchObject({ unit: 'UN' });
    expect(a1?.gtin).toBeUndefined();
    expect(a2).toMatchObject({ unit: 'KG' });
    expect(a2?.name).toHaveLength(120);
  });

  it('falha da auditoria desfaz tudo: nenhum item e a chave pode ser importada de novo', async () => {
    const broken = setup({ failAudit: true });
    await expect(broken.importer.import(context, KEY_A, [product()])).rejects.toThrow('trilha fora do ar');
    expect((await broken.repository.list(scope, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it('isola empresas: mesma chave e mesmo código em outra empresa criam outro item', async () => {
    const { repository, importer } = setup();
    const companyB = { ...context, companyId: '00000000-0000-4000-8000-000000000022' };

    const a = await importer.import(context, KEY_A, [product()]);
    const b = await importer.import(companyB, KEY_A, [product()]);

    expect(b).toMatchObject({ created: 1, replayed: false });
    expect(b.products[0]!.id).not.toBe(a.products[0]!.id);
    expect(await repository.get({ ...scope, companyId: companyB.companyId }, a.products[0]!.id)).toBeNull();
  });

  it('mesma chave com outra unidade de negócio é recusada (409)', async () => {
    const { importer } = setup();
    await importer.import(context, KEY_A, [product()], '22222222-2222-4222-8222-222222222222');
    await expect(importer.import(context, KEY_A, [product()], '33333333-3333-4333-8333-333333333333')).rejects.toMatchObject({
      code: 'FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED', statusCode: 409,
    });
    await expect(importer.import(context, KEY_A, [product()], '33333333-3333-4333-8333-333333333333')).rejects.toBeInstanceOf(FiscalFocusError);
  });

  it('o serviço lê a nota e grava no catálogo pelo mesmo importador', async () => {
    const { repository, importer } = setup();
    const client = { getReceivedInvoice: vi.fn(async () => ({ providerStatus: 'authorized', providerHttpStatus: 200, payload: { items: [{ codigo_produto: 'SKU-1', descricao: 'Produto', quantidade_comercial: 2, valor_unitario_comercial: 10, codigo_ncm: '84713012', unidade_comercial: 'CX' }] } })) };
    const service = new FiscalProductImportService(importer, client);

    const result = await service.importByAccessKey(context, { apiKey: 'token' }, { accessKey: KEY_A, cnpj: '12345678000190' });

    expect(await repository.get(scope, result.products[0]!.id)).toMatchObject({ sku: 'SKU-1', unit: 'CX', fiscal: expect.objectContaining({ ncm: '84713012' }), costPriceCents: 1000 });
  });

  it('o fluxo fiscal de importação não lê nem grava workspace_records', () => {
    for (const file of ['drizzle-fiscal-product-import.repository.ts', 'catalog-fiscal-product-import.repository.ts', 'in-memory-fiscal-product-import.repository.ts']) {
      const source = readFileSync(fileURLToPath(new URL(`../api/src/fiscal-focus/${file}`, import.meta.url)), 'utf8');
      expect(source, file).not.toMatch(/workspaceRecords|workspace_records|resource,\s*'products'|resource:\s*'products'/u);
    }
  });
});
