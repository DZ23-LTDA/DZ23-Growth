import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../api/src/catalog/index.js';
import { CatalogFiscalProductImportRepository, InMemoryFiscalImportLedger, parseReceivedInvoiceProducts } from '../api/src/fiscal-focus/index.js';
import { InventoryCountService, inMemoryCountBackend } from '../api/src/inventory/counts/index.js';
import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { InventoryProductionService, inMemoryProductionBackend } from '../api/src/inventory/production/index.js';
import { SaleV2Error, SaleV2Service } from '../api/src/pos/sales-v2/index.js';
import { xmlItemCosts } from '../api/src/purchases/xml-entry/xml-entry-lines.js';
import { readNfeItems } from '../api/src/purchases/xml-entry/xml-items.js';
import { SERVICE_ORDER_CONTENT_HASH_VERSION, canonicalServiceOrderJson, serviceOrderContentSha256 } from '../api/src/service-orders/acceptance/content-hash.js';
import { fingerprintText } from '../api/src/service-orders/orders/order.service.js';
import { PRODUTO, fakeSaleV2Backend, shiftId, terminalId } from './helpers/pos-sale-v2-fake.js';
import { NOTA_3_ITENS_JSON } from './helpers/purchase-xml-entry-fixtures.js';

import type { FiscalImportedProduct } from '../api/src/fiscal-focus/index.js';
import type { StoredSaleV2 } from '../api/src/pos/sales-v2/index.js';
import type { ServiceOrderContent } from '../api/src/service-orders/service-order.types.js';

/*
 * FIX-F5-O4 (correções da auditoria da onda 4 da F5), sem banco. Dados SINTETICOS.
 *   M3 — importação de produtos da NF-e (F2-I2): o custo de entrada é o MESMO rateio da entrada por XML (C3,
 *        `allocatePurchaseCosts` por `xmlItemCosts`): vProd − vDesc + frete + seguro + outras + IPI + ST, com a parte do
 *        cabeçalho; o lote repetido em duas linhas do mesmo código não é conflito; o estoque anda DENTRO da entrada anotada.
 *   B2 — PDV v2: a leitura completa da rota antiga não corta em 100 mil; a mensagem de falha de gravação diz que NADA foi
 *        gravado; a trilha é decisão obrigatória. Inventário e produção: sem o recorte de depósitos, nada é visível.
 *   B4 — OS: `fingerprintText` (HKDF) com nome próprio; o aceite confere o SHA-256 real do conteúdo.
 * O Postgres real (a mesma nota pelos dois caminhos em empresas diferentes dá o mesmo valor no razão) está em
 * f5-entrada-por-xml.integration.test.ts.
 */
const root = new URL('../', import.meta.url);
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`tests/fixtures/nfe-recebida/${name}`, root)));
const source = (path: string) => readFileSync(fileURLToPath(new URL(`api/src/${path}`, root)), 'utf8');

describe('FIX-F5-O4 M3: custo da importação F2-I2 = o rateio da entrada por XML', () => {
  it('a mesma nota (desconto, frete do item e do total, seguro, IPI e ST) pelos dois caminhos dá o mesmo custo por item; Σ = vNF', () => {
    const xml = readNfeItems(fixture('nfe-3-itens-frete-ipi-st.SINTETICO.xml'));
    expect(xml.valid).toBe(true);
    if (!xml.valid) return;
    const viaXml = xmlItemCosts(xml.items, xml.header);
    expect([...viaXml.entries()]).toEqual([[1, 2750], [2, 1498], [3, 322]]);
    const imported = parseReceivedInvoiceProducts(NOTA_3_ITENS_JSON);
    expect(imported.map((product) => [product.sku, product.stock.itemNumber, product.stock.lineTotalCents, product.stock.costCents])).toEqual([
      ['PARAF-SINT-01', 1, 2500, viaXml.get(1)], ['PORCA-SINT-02', 2, 1333, viaXml.get(2)], ['ARRUELA-SINT-03', 3, 300, viaXml.get(3)],
    ]);
    expect(imported.reduce((sum, product) => sum + (product.stock.costCents ?? 0), 0)).toBe(4570);
  });

  it('formato plano da Focus (valor_bruto, valor_desconto, valor_frete, valor_ipi e o frete do total no cabeçalho) segue a mesma regra', () => {
    const [first, second] = parseReceivedInvoiceProducts({
      valor_frete: '3.00', valor_desconto: '1.00',
      items: [
        { numero_item: 1, codigo_produto: 'A', descricao: 'A SINTETICO', quantidade_comercial: '2', valor_unitario_comercial: '10', valor_bruto: '20.00', valor_desconto: '1.00', valor_frete: '1.00', valor_ipi: '0.50' },
        { numero_item: 2, codigo_produto: 'B', descricao: 'B SINTETICO', quantidade_comercial: '1', valor_unitario_comercial: '10', valor_bruto: '10.00' },
      ],
    });
    const viaXml = xmlItemCosts([
      { itemNumber: 1, productCents: 2000, discountCents: 100, freightCents: 100, insuranceCents: null, otherCents: null, ipiCents: 50, icmsStCents: 0 },
      { itemNumber: 2, productCents: 1000, discountCents: 0, freightCents: null, insuranceCents: null, otherCents: null, ipiCents: 0, icmsStCents: 0 },
    ], { freightCents: 200, insuranceCents: 0, otherCents: 0, discountCents: 0 });
    expect([first?.stock.costCents, second?.stock.costCents]).toEqual([viaXml.get(1), viaXml.get(2)]);
    expect((first?.stock.costCents ?? 0) + (second?.stock.costCents ?? 0)).toBe(2000 - 100 + 100 + 50 + 1000 + 200);
  });

  it('dois itens do mesmo código somam o custo rateado de cada um (não o vProd bruto)', () => {
    const [only] = parseReceivedInvoiceProducts({ nfeProc: { NFe: { infNFe: {
      det: [
        { nItem: '1', prod: { cProd: 'X', xProd: 'X SINTETICO', qCom: '1', vUnCom: '10', vProd: '10.00', vDesc: '2.00' } },
        { nItem: '2', prod: { cProd: 'x', xProd: 'X SINTETICO', qCom: '1', vUnCom: '10', vProd: '10.00' }, imposto: { IPI: { IPITrib: { vIPI: '1.00' } } } },
      ],
      total: { ICMSTot: { vProd: '20.00', vDesc: '2.00', vIPI: '1.00', vFrete: '0.00', vNF: '19.00' } },
    } } } });
    expect(only?.stock).toMatchObject({ qtyMilli: 2_000, lineTotalCents: 2_000, costCents: 1_900 });
  });

  it('valor fora do formato, total menor que os itens ou desconto maior que o produto → custo desconhecido em TODA a nota (entra 0, nunca o vProd bruto)', () => {
    const base = (extra: Record<string, unknown>, totals: Record<string, unknown> = {}) => parseReceivedInvoiceProducts({ nfeProc: { NFe: { infNFe: {
      det: [
        { nItem: '1', prod: { cProd: 'P', xProd: 'P SINTETICO', qCom: '1', vUnCom: '10', vProd: '10.00', ...extra } },
        { nItem: '2', prod: { cProd: 'Q', xProd: 'Q SINTETICO', qCom: '1', vUnCom: '5', vProd: '5.00' } },
      ],
      total: { ICMSTot: { vProd: '15.00', ...totals } },
    } } } }).map((product) => product.stock.costCents);
    expect(base({ vFrete: '1,00' })).toEqual([null, null]);
    expect(base({ vFrete: '2.00' }, { vFrete: '1.00' })).toEqual([null, null]);
    expect(base({ vDesc: '11.00' })).toEqual([null, null]);
    expect(base({}, { vProd: '14.00' })).toEqual([null, null]);
    expect(base({ vDesc: '1.00' }, { vDesc: '1.00' })).toEqual([900, 500]);
  });
});

describe('FIX-F5-O4 M3: lote e correlação da importação F2-I2', () => {
  it('o MESMO lote em duas linhas do mesmo código não é conflito; lotes de códigos diferentes são', () => {
    const lot = (code: string, dVal = '2027-06-30') => ({ nLote: code, qLote: '1', dVal });
    const item = (nItem: string, rastro: unknown) => ({ nItem, prod: { cProd: 'L', xProd: 'Leite SINTETICO', qCom: '1', vUnCom: '1', vProd: '1.00', rastro } });
    const [same] = parseReceivedInvoiceProducts({ det: [item('1', lot('L-01')), item('2', lot('l-01'))] });
    expect(same?.stock).toMatchObject({ qtyMilli: 2_000, lot: { code: 'L-01', expiresOn: '2027-06-30' }, lotConflict: false });
    const [different] = parseReceivedInvoiceProducts({ det: [item('1', lot('L-01')), item('2', lot('L-02'))] });
    expect(different?.stock).toMatchObject({ lotConflict: true });
    const [otherExpiry] = parseReceivedInvoiceProducts({ det: [item('1', lot('L-01')), item('2', lot('L-01', '2027-07-31'))] });
    expect(otherExpiry?.stock).toMatchObject({ lotConflict: true });
  });

  // F5-L1 (R-F5-01): a importação não anota nem grava entrada de estoque. A garantia de antes (nada casa entrada e produto pela
  // posição) perdeu o objeto: não há entrada. Fica provado que nenhuma porta de estoque é chamada, mesmo se alguém passar uma.
  it('F5-L1: a importação não anota entrada de estoque (nenhuma porta é chamada) e o repositório do Postgres não lê estoque', async () => {
    const repository = new InMemoryCatalogRepository();
    const recorded: Array<{ productId: string; sku: string | undefined }> = [];
    const stock = {
      async record(_tx: unknown, _context: unknown, entry: { productId: string; product: { sku: string } }) { recorded.push({ productId: entry.productId, sku: entry.product.sku }); },
    };
    const importer = new CatalogFiscalProductImportRepository({ backend: inMemoryCatalogBackend(repository), ledger: new InMemoryFiscalImportLedger(), audit: async () => undefined, ...{ stock } } as ConstructorParameters<typeof CatalogFiscalProductImportRepository>[0]);
    const products: FiscalImportedProduct[] = [
      { itemNumber: 4, sku: 'B-SINT', name: 'B SINTETICO', quantity: 1, unitPrice: 1 },
      { itemNumber: 2, sku: 'A-SINT', name: 'A SINTETICO', quantity: 2, unitPrice: 1 },
    ];
    const result = await importer.import({ tenantId: 't', companyId: 'c', actorId: 'quem', requestId: 'r' }, '3'.repeat(44), products);
    expect(result.products.map((item) => item.sku)).toEqual(['B-SINT', 'A-SINT']);
    expect(recorded).toEqual([]);
    const repositorySource = source('fiscal-focus/drizzle-fiscal-product-import.repository.ts');
    expect(repositorySource).not.toMatch(/call\.products\[index\]/u);
    expect(repositorySource).not.toMatch(/stockInfoOf|StockLedger|ledger\.post/u);
  });
});

describe('FIX-F5-O4 B2: PDV v2 — leitura completa, mensagem e trilha obrigatória', () => {
  /** O tamanho da página da leitura completa (`LIST_ALL_PAGE` do serviço). */
  const LIST_ALL_PAGE = 1_000;
  const scope = { tenantId: 'tenant_1', companyId: 'company-1', businessUnitIds: [] as string[] };
  const ctx = { scope, actorId: 'dono-1', ownerOnly: false, foreignShift: 'not_found' as const, audit: null };

  // FIX-F5-O4b (M1): o teto voltou (100 mil, `LIST_ALL_MAX`) — passou dele é 422 POS_SALE_LIST_TOO_LARGE, nunca a lista cortada
  // calada (tests/fix-f5-o4b.test.ts). Aqui: no teto exato, todas, em páginas, com os microssegundos do cursor.
  it('listAll da rota antiga lê TODAS as vendas até o teto (100 mil), em páginas, na ordem created_at DESC, id DESC', async () => {
    const fake = fakeSaleV2Backend();
    const total = 100_000;
    const base = Date.UTC(2026, 0, 1);
    for (let index = 0; index < total; index += 1) {
      const id = `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
      const at = new Date(base + Math.floor(index / 3)).toISOString();
      // Três vendas no MESMO milissegundo, com microssegundos diferentes (o cursor tem de usar os microssegundos do banco).
      const sale: StoredSaleV2 = {
        id, terminalId, shiftId, businessUnitId: null, ownerId: 'caixa-1', clientId: null, vendor: null, observations: null, items: [], subtotalCents: 100, discountCents: 0,
        totalCents: 100, changeCents: 0, payments: [], status: 'concluida', createdAt: at, createdBy: 'caixa-1', cancelReason: null, canceledAt: null, canceledBy: null,
        cursorAt: `${at.slice(0, 23)}${String(index % 3).padStart(3, '0')}Z`,
      };
      fake.sales.set(id, sale);
    }
    const sales = await new SaleV2Service(fake.backend).listAll(ctx);
    expect(sales).toHaveLength(total);
    expect(new Set(sales.map((sale) => sale.id)).size).toBe(total);
    expect(sales[0]!.id).toBe(`${(total - 1).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`);
    expect(Object.keys(sales[0]!)).not.toContain('cursorAt');
    expect(fake.log.filter((entry) => entry.startsWith('list:'))).toHaveLength(Math.ceil((total + 1) / LIST_ALL_PAGE));
  });

  it('POS_SALE_WRITE_FAILED diz que a venda NÃO foi gravada (a transação é desfeita)', () => {
    expect(new SaleV2Error('POS_SALE_WRITE_FAILED').message).toMatch(/^A venda NÃO foi gravada/u);
    expect(new SaleV2Error('POS_SALE_WRITE_FAILED').message).not.toMatch(/foi gravada, mas/u);
  });

  it('vender ou cancelar sem decidir a trilha (`audit` ausente) é recusado antes de gravar; `null` explícito (rota antiga) grava', async () => {
    const fake = fakeSaleV2Backend({ shiftOwner: 'dono-1' });
    const service = new SaleV2Service(fake.backend);
    const input = {
      deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', clientSaleId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', terminalId, shiftId,
      items: [{ productId: PRODUTO, qtyMilli: 1_000, unitPriceCents: 3_333, discountCents: 0 }], discountCents: 0, payments: [{ method: 'dinheiro' as const, amountCents: 3_333 }], changeCents: 0,
    };
    const { audit: _audit, ...withoutAudit } = ctx;
    await expect(Reflect.apply(service.finalize, service, [withoutAudit, input])).rejects.toThrow('POS_SALE_AUDIT_DECISION_REQUIRED');
    expect(fake.log).toEqual([]);
    const sold = await service.finalize(ctx, input);
    await expect(Reflect.apply(service.cancel, service, [withoutAudit, sold.id, { reason: 'Cliente desistiu da compra', previewHash: 'a'.repeat(64), idempotencyKey: 'cancelar-0123456789abc' }]))
      .rejects.toThrow('POS_SALE_AUDIT_DECISION_REQUIRED');
  });
});

describe('FIX-F5-O4 B2: inventário e produção — o recorte de depósitos é obrigatório (sem ele, nada é visível)', () => {
  const scope = { tenantId: 'tenant-fixo4', companyId: 'empresa-fixo4' };
  const MAIN = '20000000-0000-4000-8000-0000000000f1';
  const P = '10000000-0000-4000-8000-0000000000f1';

  it('inventário: abrir, ler e revisar sem `visible` → 404 igual ao inexistente; com o recorte, funciona', async () => {
    const backend = inMemoryCountBackend();
    backend.memory.seedProduct(scope, { productId: P, name: 'Caneta SINTETICO' });
    backend.memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    const service = new InventoryCountService<unknown>(backend);
    const actor = { scope, actorId: 'estoquista-fixo4', audit: async () => undefined };
    await expect(Reflect.apply(service.open, service, [actor, { locationId: MAIN, blind: true }, 'chave-fixo4-inventario-0001'])).rejects.toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND' });
    await expect(Reflect.apply(service.open, service, [actor, { locationId: MAIN, blind: true }, 'chave-fixo4-inventario-0001', { visible: 'sim' }]))
      .rejects.toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND' });
    const { count } = await service.open(actor, { locationId: MAIN, blind: true }, 'chave-fixo4-inventario-0002', { visible: (id) => id === MAIN });
    await expect(Reflect.apply(service.get, service, [scope, count.id])).rejects.toMatchObject({ code: 'INVENTORY_COUNT_NOT_FOUND', statusCode: 404 });
    await expect(Reflect.apply(service.review, service, [scope, count.id])).rejects.toMatchObject({ code: 'INVENTORY_COUNT_NOT_FOUND' });
    expect((await service.get(scope, count.id, { visible: () => true })).id).toBe(count.id);
  });

  it('produção: criar e ler sem `visible` → 404 igual ao inexistente', async () => {
    const backend = inMemoryProductionBackend(new InMemoryStockLedgerRepository(), () => '2026-12-14');
    backend.memory.seedProduct(scope, { productId: P, name: 'Bolo SINTETICO' });
    backend.memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    const production = new InventoryProductionService<unknown>(backend);
    const actor = { scope, actorId: 'producao-fixo4', audit: async () => undefined };
    await expect(Reflect.apply(production.create, production, [actor, { productId: P, locationId: MAIN, qtyMilli: 1_000 }, 'chave-fixo4-producao-0001']))
      .rejects.toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND' });
    await expect(Reflect.apply(production.get, production, [scope, '30000000-0000-4000-8000-0000000000f1'])).rejects.toMatchObject({ code: 'PRODUCTION_ORDER_NOT_FOUND' });
  });
});

describe('FIX-F5-O4 B4: OS — a impressão da chave e do pedido (HKDF) tem nome próprio; o aceite usa o SHA-256 real do conteúdo', () => {
  it('`fingerprintText` (antes `sha256Text`) não é SHA-256; o hash de conteúdo do aceite é o SHA-256 do JSON canônico', () => {
    const text = canonicalServiceOrderJson({ orderId: 'os-1', number: 1, items: [] });
    const realSha = createHash('sha256').update(text, 'utf8').digest('hex');
    expect(fingerprintText(text)).toMatch(/^[0-9a-f]{64}$/u);
    expect(fingerprintText(text)).not.toBe(realSha);
    const content: ServiceOrderContent = {
      orderId: '40000000-0000-4000-8000-000000000001', number: 'OS-7', customerPartyId: '50000000-0000-4000-8000-000000000001', reportedIssue: 'Não liga SINTETICO',
      equipment: null, diagnosis: null, items: [], totalCents: 0, checklist: [], photoIds: [],
    };
    const hashed = serviceOrderContentSha256(content);
    // O SHA-256 de verdade (calculado aqui, por fora) do JSON canônico com a versão: é ele que a tela mostra e o aceite confere.
    expect(hashed).toBe(createHash('sha256').update(canonicalServiceOrderJson({ version: SERVICE_ORDER_CONTENT_HASH_VERSION, ...content }), 'utf8').digest('hex'));
    expect(hashed).not.toBe(fingerprintText(canonicalServiceOrderJson({ version: SERVICE_ORDER_CONTENT_HASH_VERSION, ...content })));
    const orders = source('service-orders/orders/order.service.ts');
    const acceptance = source('service-orders/acceptance/acceptance.service.ts');
    expect(orders).not.toMatch(/\bsha256Text\b/u);
    expect(acceptance).not.toMatch(/\bsha256Text\b/u);
    expect(acceptance).toContain("import { fingerprintText } from '../orders/order.service.js';");
    expect(source('service-orders/acceptance/content-hash.ts')).toContain("createHash('sha256')");
  });
});
