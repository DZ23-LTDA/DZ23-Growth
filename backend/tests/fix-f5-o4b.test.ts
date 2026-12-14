import { AsyncLocalStorage } from 'node:async_hooks';

import { describe, expect, it, vi } from 'vitest';

import { FiscalProductImportService, parseReceivedInvoiceProducts } from '../api/src/fiscal-focus/index.js';
import { bufferedFiscalStockEntries } from '../api/src/fiscal-focus/drizzle-fiscal-product-import.repository.js';
import { LIST_ALL_MAX, SaleV2Service, fitLegacyPayments } from '../api/src/pos/sales-v2/index.js';
import { fakeSaleV2Backend, shiftId, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { FiscalImportedProduct, FiscalProductImportRepository } from '../api/src/fiscal-focus/index.js';
import type { StoredSaleV2 } from '../api/src/pos/sales-v2/index.js';

/*
 * FIX-F5-O4b (achados da auditoria do FIX-F5-O4), sem banco. Dados SINTETICOS.
 *   M1 — a leitura completa da rota antiga do PDV volta a ter teto (`LIST_ALL_MAX`, 100 mil por padrão): passou dele, 422
 *        POS_SALE_LIST_TOO_LARGE com a próxima ação — nunca a lista cortada calada, nunca a empresa inteira na memória.
 *   M2 — pagamentos da rota antiga conferidos contra o total do SERVIDOR (folga de 1 centavo; a sobra do empate da tela só sai
 *        do dinheiro; sem dinheiro, só 1 centavo sai do último pagamento).
 *   B1/B2/B3 — importação de produtos da NF-e: `rastro` repetido com o mesmo lote não é conflito; item descartado (sem código)
 *        deixa a nota toda com custo desconhecido e a resposta conta os itens sem custo; a entrada anotada exige o produto.
 *   B4 — o dublê da venda v2 guarda a chave por unidade|chave, como o índice único do banco.
 */

const scope = { tenantId: 'tenant_1', companyId: 'company-1', businessUnitIds: [] as string[] };
const ctx = { scope, actorId: 'dono-1', ownerOnly: false, foreignShift: 'not_found' as const, audit: null };

function seedSales(fake: ReturnType<typeof fakeSaleV2Backend>, total: number): void {
  const base = Date.UTC(2026, 0, 1);
  for (let index = 0; index < total; index += 1) {
    const id = `${index.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
    const at = new Date(base + Math.floor(index / 3)).toISOString();
    const sale: StoredSaleV2 = {
      id, terminalId, shiftId, businessUnitId: null, ownerId: 'caixa-1', clientId: null, vendor: null, observations: null, items: [], subtotalCents: 100, discountCents: 0,
      totalCents: 100, changeCents: 0, payments: [], status: 'concluida', createdAt: at, createdBy: 'caixa-1', cancelReason: null, canceledAt: null, canceledBy: null,
      cursorAt: `${at.slice(0, 23)}${String(index % 3).padStart(3, '0')}Z`,
    };
    fake.sales.set(id, sale);
  }
}

describe('FIX-F5-O4b M1: teto explícito da leitura completa da rota antiga do PDV', () => {
  it('o teto padrão é 100 mil vendas', () => {
    expect(LIST_ALL_MAX).toBe(100_000);
  });

  it('dentro do teto (configurado) devolve TODAS, na ordem; teto + 1 → 422 POS_SALE_LIST_TOO_LARGE com a próxima ação, sem lista cortada', async () => {
    const within = fakeSaleV2Backend();
    seedSales(within, 2_500);
    const sales = await new SaleV2Service(within.backend, { listAllMax: 2_500 }).listAll(ctx);
    expect(sales).toHaveLength(2_500);
    expect(new Set(sales.map((sale) => sale.id)).size).toBe(2_500);
    expect(sales[0]!.id).toBe(`${(2_499).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`);

    const over = fakeSaleV2Backend();
    seedSales(over, 2_501);
    const error = await new SaleV2Service(over.backend, { listAllMax: 2_500 }).listAll(ctx).then(() => null, (failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'POS_SALE_LIST_TOO_LARGE', statusCode: 422 });
    const message = (error as Error).message;
    expect(message).toContain('2.500');
    expect(message).toContain('/api/pos/v2/sales');
    expect(message).not.toMatch(/\b(the|is|list|too|large)\b/iu);
    // A leitura para no teto + 1 (nunca lê a empresa inteira para depois recusar).
    const read = over.log.filter((entry) => entry.startsWith('list:')).length;
    expect(read).toBe(Math.ceil((2_500 + 1) / 1_000));
  });

  it('teto padrão: 100 001 vendas → 422 (antes: a empresa inteira na memória do processo)', async () => {
    const fake = fakeSaleV2Backend();
    seedSales(fake, LIST_ALL_MAX + 1);
    await expect(new SaleV2Service(fake.backend).listAll(ctx)).rejects.toMatchObject({ code: 'POS_SALE_LIST_TOO_LARGE', statusCode: 422 });
  });
});

describe('FIX-F5-O4b M2: pagamentos da rota antiga contra o total do SERVIDOR', () => {
  const pix = (amountCents: number) => ({ method: 'pix' as const, amountCents });
  const cash = (amountCents: number) => ({ method: 'dinheiro' as const, amountCents });

  it('empate da tela pago só em Pix: 1 centavo sai do último pagamento; 2 centavos sem dinheiro → 422 POS_PAYMENTS_MISMATCH', () => {
    // servidor 526, tela 527 (uma linha empatada): Pix 527 → 526.
    expect(fitLegacyPayments([pix(527)], 526, 527)).toEqual([pix(526)]);
    // servidor 524, tela 526 (duas linhas empatadas): sem dinheiro para absorver os 2 centavos → recusa.
    expect(() => fitLegacyPayments([pix(526)], 524, 526)).toThrow(expect.objectContaining({ code: 'POS_PAYMENTS_MISMATCH', statusCode: 422 }));
  });

  it('pagamento 2 centavos ABAIXO do servidor → 422 (antes a falta entrava no dinheiro e a gaveta ficava abaixo do registrado)', () => {
    expect(() => fitLegacyPayments([cash(4_998)], 5_000, 5_000)).toThrow(expect.objectContaining({ code: 'POS_PAYMENTS_MISMATCH' }));
    // A falta de 1 centavo (folga de sempre) entra no último pagamento que NÃO é dinheiro (a gaveta não fica abaixo).
    expect(fitLegacyPayments([pix(3_000), cash(1_999)], 5_000, 5_000)).toEqual([pix(3_001), cash(1_999)]);
    // Só dinheiro: a falta de 1 centavo entra nele (o único que existe).
    expect(fitLegacyPayments([cash(4_999)], 5_000, 5_000)).toEqual([cash(5_000)]);
  });

  it('dinheiro + Pix: a sobra do empate sai do dinheiro; o que o dinheiro não cobre só sai do último pagamento se for 1 centavo', () => {
    expect(fitLegacyPayments([pix(300), cash(226)], 524, 526)).toEqual([pix(300), cash(224)]);
    expect(fitLegacyPayments([cash(226), pix(300)], 524, 526)).toEqual([cash(224), pix(300)]);
    // Dinheiro de 1 centavo cobre 1; o outro centavo sai do Pix (≤ 1).
    expect(fitLegacyPayments([pix(525), cash(1)], 524, 526)).toEqual([pix(524)]);
    // Sobra além do empate da tela (e além da folga) → recusa, mesmo com dinheiro.
    expect(() => fitLegacyPayments([cash(527)], 524, 526)).toThrow(expect.objectContaining({ code: 'POS_PAYMENTS_MISMATCH' }));
    // Sem empate: só a folga de 1 centavo, de qualquer forma.
    expect(fitLegacyPayments([pix(5_001)], 5_000, 5_000)).toEqual([pix(5_000)]);
    expect(() => fitLegacyPayments([cash(5_002)], 5_000, 5_000)).toThrow(expect.objectContaining({ code: 'POS_PAYMENTS_MISMATCH' }));
  });
});

describe('FIX-F5-O4b B1/B2: importação de produtos da NF-e', () => {
  it('B1: `rastro` repetido com o MESMO lote (código e datas) no mesmo item é um lote só; lotes diferentes continuam conflito', () => {
    const lot = (code: string, dVal = '2027-06-30') => ({ nLote: code, qLote: '1', dVal, dFab: '2026-06-30' });
    const item = (rastro: unknown) => ({ nItem: '1', prod: { cProd: 'L', xProd: 'Leite SINTETICO', qCom: '2', vUnCom: '1', vProd: '2.00', rastro } });
    const [same] = parseReceivedInvoiceProducts({ det: [item([lot('L-01'), lot('L-01')])] });
    expect(same?.stock).toMatchObject({ lot: { code: 'L-01', expiresOn: '2027-06-30', manufacturedOn: '2026-06-30' }, lotConflict: false });
    const [caseOnly] = parseReceivedInvoiceProducts({ det: [item([lot('L-01'), lot('l-01')])] });
    expect(caseOnly?.stock).toMatchObject({ lot: { code: 'L-01' }, lotConflict: false });
    const [different] = parseReceivedInvoiceProducts({ det: [item([lot('L-01'), lot('L-02')])] });
    expect(different?.stock).toMatchObject({ lot: null, lotConflict: true });
    const [otherDate] = parseReceivedInvoiceProducts({ det: [item([lot('L-01'), lot('L-01', '2027-07-31')])] });
    expect(otherDate?.stock).toMatchObject({ lot: null, lotConflict: true });
  });

  const withDropped = {
    nfeProc: { NFe: { infNFe: {
      det: [
        { nItem: '1', prod: { cProd: 'A', xProd: 'A SINTETICO', qCom: '1', vUnCom: '10', vProd: '10.00' } },
        // Sem código do produto: o item é descartado — e o frete dele (2,00), que está no total, virava "frete do cabeçalho"
        // e ia inteiro para o item A (custo 12,00 no lugar de 10,00).
        { nItem: '2', prod: { xProd: 'Sem código SINTETICO', qCom: '1', vUnCom: '5', vProd: '5.00', vFrete: '2.00' } },
      ],
      total: { ICMSTot: { vFrete: '2.00' } },
    } } },
  };

  it('B2: item descartado (sem código) com frete por item e sem vProd no total → custo desconhecido na nota TODA (antes o frete dele ia para o outro item)', () => {
    const products = parseReceivedInvoiceProducts(withDropped);
    expect(products.map((product) => [product.sku, product.stock.costCents])).toEqual([['A', null]]);
    // Sem item descartado, a mesma nota tem custo (o rateio da C3).
    const complete = parseReceivedInvoiceProducts({ nfeProc: { NFe: { infNFe: {
      det: [withDropped.nfeProc.NFe.infNFe.det[0], { nItem: '2', prod: { ...withDropped.nfeProc.NFe.infNFe.det[1]!.prod, cProd: 'B' } }],
      total: { ICMSTot: { vFrete: '2.00' } },
    } } } });
    expect(complete.map((product) => [product.sku, product.stock.costCents])).toEqual([['A', 1_000], ['B', 700]]);
  });

  it('B2: a resposta da importação informa quantos itens ficaram sem custo (`costUnknownItems`)', async () => {
    const repository: FiscalProductImportRepository = {
      import: vi.fn(async (_context, accessKey: string, products: FiscalImportedProduct[]) => ({
        accessKey, created: products.length, updated: 0, products: products.map((product, index) => ({ id: `item-${index}`, sku: product.sku, name: product.name })), replayed: false,
      })),
    };
    const service = (payload: Record<string, unknown>) => new FiscalProductImportService(repository, { getReceivedInvoice: async () => ({ providerStatus: 'autorizado', providerHttpStatus: 200, payload }) });
    const context = { tenantId: 't', companyId: 'c', actorId: 'quem', requestId: 'r' };
    const request = { accessKey: '4'.repeat(44), cnpj: '12345678000190' };
    await expect(service(withDropped).importByAccessKey(context, { apiKey: 'token' }, request)).resolves.toMatchObject({ created: 1, costUnknownItems: 1 });
    const known = { items: [{ numero_item: 1, codigo_produto: 'K', descricao: 'K SINTETICO', quantidade_comercial: '1', valor_unitario_comercial: '10', valor_bruto: '10.00' }] };
    await expect(service(known).importByAccessKey(context, { apiKey: 'token' }, request)).resolves.toMatchObject({ created: 1, costUnknownItems: 0 });
  });
});

describe('FIX-F5-O4b B3: a entrada anotada da importação exige o produto da nota', () => {
  it('sem `product` → erro explícito (nada é anotado); com ele, anota', async () => {
    type Calls = Parameters<typeof bufferedFiscalStockEntries>[0];
    type Store = Calls extends AsyncLocalStorage<infer T> ? T : never;
    const calls: Calls = new AsyncLocalStorage<Store>();
    const stock = bufferedFiscalStockEntries(calls);
    const context = { tenantId: 't', companyId: 'c', actorId: 'quem', requestId: 'r' };
    const store: Store = { businessUnitId: undefined, entries: [] };
    const entry = { accessKey: '5'.repeat(44), productId: 'p-1', quantity: 1 };
    // Chamada sem o produto (um chamador em JavaScript ou um tipo afrouxado): o tipo já exige; em execução, erro explícito.
    await expect(calls.run(store, () => Reflect.apply(stock.record, stock, [undefined, context, entry]) as Promise<void>))
      .rejects.toThrow('FISCAL_IMPORT_STOCK_PRODUCT_REQUIRED');
    expect(store.entries).toEqual([]);
    const product: FiscalImportedProduct = { itemNumber: 1, sku: 'P', name: 'P SINTETICO', quantity: 1, unitPrice: 1 };
    await calls.run(store, () => Reflect.apply(stock.record, stock, [undefined, context, { ...entry, product }]) as Promise<void>);
    expect(store.entries).toEqual([{ ...entry, product }]);
  });
});

describe('FIX-F5-O4b B4: o dublê da venda v2 guarda a chave por unidade, como o índice único do banco', () => {
  it('a mesma chave em duas unidades são duas reivindicações; a de uma unidade não apaga a da outra', async () => {
    const fake = fakeSaleV2Backend();
    const repo = fake.backend.repository;
    const UNIT_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
    const UNIT_B = 'bbbbbbbb-0000-4000-8000-0000000000b1';
    const key = 'chave-repetida-fixo4b-0001';
    expect(await repo.claim(undefined, scope, { businessUnitId: UNIT_A, key, fingerprint: 'impressao-a', actorId: 'quem' })).toMatchObject({ kind: 'claimed' });
    expect(await repo.claim(undefined, scope, { businessUnitId: UNIT_B, key, fingerprint: 'impressao-b', actorId: 'quem' })).toMatchObject({ kind: 'claimed' });
    expect(await repo.findClaim(undefined, scope, UNIT_A, key)).toMatchObject({ fingerprint: 'impressao-a' });
    expect(await repo.findClaim(undefined, scope, UNIT_B, key)).toMatchObject({ fingerprint: 'impressao-b' });
    expect(await repo.findClaim(undefined, scope, null, key)).toBeNull();
    expect(await repo.claim(undefined, scope, { businessUnitId: UNIT_A, key, fingerprint: 'outra', actorId: 'quem' })).toMatchObject({ kind: 'existing', fingerprint: 'impressao-a' });
    expect([...fake.claims.keys()].sort()).toEqual([`${UNIT_A}|${key}`, `${UNIT_B}|${key}`]);
  });
});
