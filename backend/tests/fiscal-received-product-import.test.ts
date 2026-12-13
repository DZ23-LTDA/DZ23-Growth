import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ReceivedProductImportService, inMemoryReceivedProductImportBackend, readReceivedProducts } from '../api/src/fiscal/received/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { supplierKey } from './helpers/fiscal-received-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ReceivedProductImportContext } from '../api/src/fiscal/received/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-F3 (REQ-F4-014; tela I4 "Importar produtos"): itens do XML guardado da nota recebida → produtos do catálogo. Prévia com
 * sugestão de vínculo (GTIN, depois código do fornecedor = SKU) e previewHash; confirmação idempotente que cria os novos e
 * vincula os existentes SEM mexer em custo nem estoque (F5); registro da chave = productImportId da recebida. Dados SINTETICOS.
 */

/** GTIN-13 com dígito verificador (GS1, pesos 1 e 3). */
function gtin13(base12: string): string {
  const sum = [...base12].reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3), 0);
  return `${base12}${(10 - (sum % 10)) % 10}`;
}

const GTIN_PARAFUSO = gtin13('789000000001');
const GTIN_NOVO = gtin13('789000000002');

type XmlItem = { n: number; code: string; name: string; ean?: string; ncm?: string; unit?: string; qty?: string; price?: string };
const nfeXml = (items: XmlItem[]) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${supplierKey(21)}">
${items.map((item) => `<det nItem="${item.n}"><prod><cProd>${item.code}</cProd><cEAN>${item.ean ?? 'SEM GTIN'}</cEAN><xProd>${item.name}</xProd>`
  + `<NCM>${item.ncm ?? '73181500'}</NCM><CFOP>5102</CFOP><uCom>${item.unit ?? 'UN'}</uCom><qCom>${item.qty ?? '10.0000'}</qCom>`
  + `<vUnCom>${item.price ?? '2.5000000000'}</vUnCom></prod><imposto/></det>`).join('\n')}
<total><ICMSTot><vNF>100.00</vNF></ICMSTot></total></infNFe></NFe></nfeProc>`);

const ITEMS: XmlItem[] = [
  { n: 1, code: 'FORN-PARAF-01', name: 'Parafuso SINTETICO 6mm', ean: GTIN_PARAFUSO },
  { n: 2, code: 'ARRUELA-10', name: 'Arruela SINTETICA 10mm' },
  { n: 3, code: 'PORCA-NOVA', name: 'Porca SINTETICA &amp; trava', ean: GTIN_NOVO, unit: 'CX', price: '12.345' }, // meio centavo: ABNT NBR 5891 (meio para o par) → 12,34, sem ponto flutuante
];

describe('F4-F3 (I4): leitura dos itens do XML da nota recebida', () => {
  it('lê nItem, cProd, xProd, NCM, CFOP, uCom, qCom, vUnCom (centavos) e o GTIN só quando válido no tamanho', () => {
    const parsed = readReceivedProducts(nfeXml(ITEMS));
    expect(parsed.valid).toBe(true);
    expect(parsed.items).toEqual([
      { itemNumber: 1, supplierCode: 'FORN-PARAF-01', name: 'Parafuso SINTETICO 6mm', quantity: '10.0000', unit: 'UN', unitPriceCents: 250, ncm: '73181500', cfop: '5102', gtin: GTIN_PARAFUSO },
      { itemNumber: 2, supplierCode: 'ARRUELA-10', name: 'Arruela SINTETICA 10mm', quantity: '10.0000', unit: 'UN', unitPriceCents: 250, ncm: '73181500', cfop: '5102', gtin: null },
      { itemNumber: 3, supplierCode: 'PORCA-NOVA', name: 'Porca SINTETICA & trava', quantity: '10.0000', unit: 'CX', unitPriceCents: 1234, ncm: '73181500', cfop: '5102', gtin: GTIN_NOVO },
    ]);
  });

  it('item fora do leiaute (quantidade com vírgula, sem código, nItem repetido) invalida a leitura; XML vazio também', () => {
    expect(readReceivedProducts(nfeXml([{ ...ITEMS[0]!, qty: '10,5' }])).valid).toBe(false);
    expect(readReceivedProducts(nfeXml([{ ...ITEMS[0]!, code: '' }])).valid).toBe(false);
    expect(readReceivedProducts(nfeXml([ITEMS[0]!, { ...ITEMS[1]!, n: 1 }])).valid).toBe(false);
    expect(readReceivedProducts(new Uint8Array())).toEqual({ items: [], valid: false });
  });
});

function harness(options: { audit?: (event: AuditEvent) => Promise<void> } = {}) {
  const backend = inMemoryReceivedProductImportBackend();
  const service = new ReceivedProductImportService({ backend });
  const audit: AuditEvent[] = [];
  const scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const ctx: ReceivedProductImportContext = {
    ...scope, actorId: 'comprador-SINTETICO', requestId: 'req-SINTETICO',
    audit: options.audit ?? (async (event) => { audit.push(event); }),
  };
  const catalog = backend.memory.catalog;
  async function product(input: { sku: string; name: string; gtin?: string; costPriceCents?: number; active?: boolean }) {
    return catalog.transaction((tx) => catalog.create(tx, scope, {
      type: 'produto', format: 'simples', name: input.name, sku: input.sku, unit: 'UN', salePriceCents: 990, costPriceCents: input.costPriceCents ?? 400,
      ...(input.gtin ? { gtin: input.gtin } : {}), active: input.active ?? true,
    }, 'dono-SINTETICO'));
  }
  function received(input: { items?: XmlItem[]; xml?: boolean; model?: 'nfe' | 'cte'; manifestation?: string; status?: string; seq?: number } = {}) {
    const id = randomUUID();
    backend.memory.addReceived(scope, { id, model: input.model ?? 'nfe', accessKey: supplierKey(input.seq ?? 21), providerStatus: input.status ?? 'autorizada',
      manifestationStatus: input.manifestation ?? 'ciencia', environment: 'producao' });
    if (input.xml !== false) backend.memory.addXml(scope, id, nfeXml(input.items ?? ITEMS));
    return id;
  }
  return { backend, service, ctx, scope, audit, catalog, product, received };
}

const KEY = 'importar-produtos-SINTETICO-0001';

describe('F4-F3 (I4): prévia e importação dos produtos da nota recebida', () => {
  it('prévia sugere vincular pelo GTIN, depois pelo código do fornecedor, e criar o resto; o hash é estável', async () => {
    const h = harness();
    const byGtin = await h.product({ sku: 'INTERNO-PARAF', name: 'Parafuso da casa', gtin: GTIN_PARAFUSO });
    const bySku = await h.product({ sku: 'arruela-10', name: 'Arruela da casa' });
    const id = h.received();
    const preview = await h.service.previewProductImport(h.ctx, id);
    expect(preview).toMatchObject({ receivedId: id, accessKey: supplierKey(21), productImportId: null });
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(preview.items.map((item) => item.suggestion)).toEqual([
      { action: 'vincular', productId: byGtin.id, productName: 'Parafuso da casa', productSku: 'INTERNO-PARAF', matchedBy: 'gtin' },
      { action: 'vincular', productId: bySku.id, productName: 'Arruela da casa', productSku: 'arruela-10', matchedBy: 'codigo_fornecedor' },
      { action: 'criar' },
    ]);
    expect((await h.service.previewProductImport(h.ctx, id)).previewHash).toBe(preview.previewHash);
  });

  it('confirmar cria os novos e vincula os existentes sem mudar custo; grava o registro da chave e a trilha', async () => {
    const h = harness();
    const linked = await h.product({ sku: 'arruela-10', name: 'Arruela da casa', costPriceCents: 400 });
    const id = h.received();
    const preview = await h.service.previewProductImport(h.ctx, id);
    const result = await h.service.confirmProductImport(h.ctx, id, { previewHash: preview.previewHash, idempotencyKey: KEY });
    expect(result).toMatchObject({ replayed: false, receivedId: id, accessKey: supplierKey(21), created: 2, linked: 1 });
    expect(result.items.map((row) => [row.itemNumber, row.action])).toEqual([[1, 'criar'], [2, 'vincular'], [3, 'criar']]);
    expect(result.items[1]!.productId).toBe(linked.id);
    // Vínculo não mexe no produto (custo é da F5).
    expect((await h.catalog.get(h.scope, linked.id))!.costPriceCents).toBe(400);
    const created = (await h.catalog.get(h.scope, result.items[2]!.productId))!;
    expect(created).toMatchObject({ sku: 'PORCA-NOVA', name: 'Porca SINTETICA & trava', unit: 'CX', salePriceCents: 1234, costPriceCents: 1234, gtin: GTIN_NOVO,
      fiscal: expect.objectContaining({ ncm: '73181500' }) });
    expect(h.backend.memory.imports(h.scope)).toEqual([expect.objectContaining({ id: result.productImportId })]);
    expect(h.audit.map((event) => event.action)).toEqual(['catalog.item.create', 'catalog.item.create', 'fiscal_received.products.import']);
    expect(h.audit.at(-1)).toMatchObject({ resource: 'fiscal_received', recordId: id, after: { productImportId: result.productImportId, created: 2, linked: 1 } });
    // A prévia depois mostra a importação (a tela esconde o botão).
    expect((await h.service.previewProductImport(h.ctx, id)).productImportId).toBe(result.productImportId);
  });

  it('mesma chave e mesmo corpo → o mesmo resultado; outro corpo → 409 FISCAL_IDEMPOTENCY_CONFLICT; outra chave → 409 já importada', async () => {
    const h = harness();
    const id = h.received();
    const preview = await h.service.previewProductImport(h.ctx, id);
    const body = { previewHash: preview.previewHash, idempotencyKey: KEY };
    const first = await h.service.confirmProductImport(h.ctx, id, body);
    const replay = await h.service.confirmProductImport(h.ctx, id, body);
    expect(replay).toEqual({ ...first, replayed: true });
    await expect(h.service.confirmProductImport(h.ctx, id, { ...body, items: [{ itemNumber: 1, action: 'criar' }] }))
      .rejects.toMatchObject({ code: 'FISCAL_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    await expect(h.service.confirmProductImport(h.ctx, id, { ...body, idempotencyKey: 'importar-produtos-SINTETICO-0002' }))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED', statusCode: 409, details: { productImportId: first.productImportId } });
    expect((await h.catalog.list(h.scope, { page: 1, pageSize: 50 })).total).toBe(3);
  });

  it('catálogo mudou depois da prévia → 409 FISCAL_PREVIEW_STALE, nada gravado', async () => {
    const h = harness();
    const id = h.received();
    const preview = await h.service.previewProductImport(h.ctx, id);
    await h.product({ sku: 'PORCA-NOVA', name: 'Porca cadastrada no meio' });
    await expect(h.service.confirmProductImport(h.ctx, id, { previewHash: preview.previewHash, idempotencyKey: KEY }))
      .rejects.toMatchObject({ code: 'FISCAL_PREVIEW_STALE', statusCode: 409 });
    expect(h.backend.memory.imports(h.scope)).toEqual([]);
    expect(h.audit).toEqual([]);
  });

  it('a escolha da pessoa vale sobre a sugestão; item, produto ou código inválidos → 422', async () => {
    const h = harness();
    const target = await h.product({ sku: 'OUTRO-PARAF', name: 'Parafuso escolhido' });
    const inactive = await h.product({ sku: 'INATIVO-1', name: 'Inativo', active: false });
    await h.product({ sku: 'arruela-10', name: 'Arruela da casa' });
    const id = h.received();
    const { previewHash } = await h.service.previewProductImport(h.ctx, id);
    const confirm = (items: Array<{ itemNumber: number; action: 'vincular' | 'criar'; productId?: string }>, key = KEY) =>
      h.service.confirmProductImport(h.ctx, id, { previewHash, idempotencyKey: key, items });
    await expect(confirm([{ itemNumber: 9, action: 'criar' }], 'importar-produtos-SINTETICO-inv1')).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_INVALID', statusCode: 422 });
    await expect(confirm([{ itemNumber: 1, action: 'vincular', productId: randomUUID() }], 'importar-produtos-SINTETICO-inv2'))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_INVALID' });
    await expect(confirm([{ itemNumber: 1, action: 'vincular', productId: inactive.id }], 'importar-produtos-SINTETICO-inv3'))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_INVALID' });
    await expect(confirm([{ itemNumber: 2, action: 'criar' }], 'importar-produtos-SINTETICO-inv4')).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_INVALID' });
    expect(h.audit).toEqual([]);
    expect((await h.catalog.list(h.scope, { page: 1, pageSize: 50 })).total).toBe(3);
    const ok = await confirm([{ itemNumber: 1, action: 'vincular', productId: target.id }]);
    expect(ok.items[0]).toMatchObject({ itemNumber: 1, action: 'vincular', productId: target.id, productName: 'Parafuso escolhido' });
  });

  it('trilha fora do ar desfaz tudo: nenhum produto criado, nenhum registro', async () => {
    const h = harness({ audit: async () => { throw new Error('trilha SINTETICA fora do ar'); } });
    const id = h.received();
    const { previewHash } = await h.service.previewProductImport(h.ctx, id);
    await expect(h.service.confirmProductImport(h.ctx, id, { previewHash, idempotencyKey: KEY })).rejects.toThrow('trilha SINTETICA fora do ar');
    expect((await h.catalog.list(h.scope, { page: 1, pageSize: 50 })).total).toBe(0);
    expect(h.backend.memory.imports(h.scope)).toEqual([]);
  });

  it('só NF-e autorizada e não recusada, com XML guardado; desconhecida → 404', async () => {
    const h = harness();
    await expect(h.service.previewProductImport(h.ctx, randomUUID())).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_NOT_FOUND', statusCode: 404 });
    for (const input of [{ manifestation: 'desconhecimento' }, { manifestation: 'nao_realizada' }, { model: 'cte' as const }, { status: 'cancelada' }]) {
      await expect(h.service.previewProductImport(h.ctx, h.received(input))).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_NOT_ALLOWED', statusCode: 409 });
    }
    await expect(h.service.previewProductImport(h.ctx, h.received({ xml: false }))).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_XML_UNAVAILABLE', statusCode: 409 });
  });

  it('dois itens com o mesmo código do fornecedor viram um produto só', async () => {
    const h = harness();
    const id = h.received({ items: [{ ...ITEMS[1]!, n: 1 }, { ...ITEMS[1]!, n: 2, qty: '3.0000' }] });
    const { previewHash } = await h.service.previewProductImport(h.ctx, id);
    const result = await h.service.confirmProductImport(h.ctx, id, { previewHash, idempotencyKey: KEY });
    expect(result.created).toBe(1);
    expect(result.items[0]!.productId).toBe(result.items[1]!.productId);
  });
});

describe('F4-F3 (I4): rotas da importação de produtos da recebida', () => {
  const fixtures: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (fixtures.length) await fixtures.pop()!.close();
  });

  const grants = (list: Array<[string, string[]]>): EffectiveAccess => ({ profileId: 'teste', profileName: 'Teste', isOwner: false,
    grants: list.map(([resource, actions]) => ({ resource, actions, ownOnly: false })) as EffectiveAccess['grants'], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });

  async function fixture(access: (member: AccessTestMember) => EffectiveAccess) {
    const backend = inMemoryReceivedProductImportBackend();
    const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
    const id = randomUUID();
    backend.memory.addReceived(scope, { id, model: 'nfe', accessKey: supplierKey(22), providerStatus: 'autorizada', manifestationStatus: 'ciencia', environment: 'producao' });
    backend.memory.addXml(scope, id, nfeXml(ITEMS));
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalReceivedPayables: { productImport: backend, audit: { record: async () => undefined } } } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => access((request.actor?.id ?? '') as AccessTestMember));
    fixtures.push({ close: () => context.close() });
    return { app: context.app, id, backend, scope };
  }

  it('registra GET e POST /api/fiscal/v2/received/:id/product-import (a junção põe no inventário)', async () => {
    const fx = await fixture(() => grants([]));
    const registered = fx.app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && /\/received\/:id\/product-import$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(['GET /api/fiscal/v2/received/:id/product-import', 'POST /api/fiscal/v2/received/:id/product-import']);
  });

  it('sem produtos: criar → 403 antes do corpo; sem notas recebidas: ver → 403 na prévia; com as duas → 201, repetir → 200, outra chave → 409', async () => {
    const both = grants([['fiscal_received', ['view', 'create']], ['products', ['view', 'create']]]);
    const onlyFiscal = grants([['fiscal_received', ['view', 'create']], ['products', ['view']]]);
    const onlyProducts = grants([['products', ['view', 'create']]]);
    const fx = await fixture((member) => (member === 'financeiro-1' ? both : member === 'contador-1' ? onlyFiscal : onlyProducts));
    const url = `/api/fiscal/v2/received/${fx.id}/product-import`;
    const denied = await sendAs(fx.app, 'contador-1', { method: 'POST', url, payload: { lixo: true } });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);
    const deniedPreview = await sendAs(fx.app, 'vendedor-1', { method: 'GET', url });
    expect(deniedPreview.statusCode).toBe(403);
    const preview = await sendAs(fx.app, 'contador-1', { method: 'GET', url });
    expect(preview.statusCode, preview.body).toBe(200);
    const { previewHash, items } = JSON.parse(preview.body).data.preview as { previewHash: string; items: unknown[] };
    expect(items).toHaveLength(3);
    expect((await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: { previewHash, idempotencyKey: 'curta' } })).statusCode).toBe(400);
    const body = { previewHash, idempotencyKey: KEY };
    const created = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: body });
    expect(created.statusCode, created.body).toBe(201);
    expect(JSON.parse(created.body).data).toMatchObject({ replayed: false, created: 3, linked: 0 });
    const replay = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: body });
    expect(replay.statusCode).toBe(200);
    const other = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: { ...body, idempotencyKey: 'importar-produtos-SINTETICO-0009' } });
    expect(other.statusCode).toBe(409);
    expect(errorCode(other.body)).toBe('FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED');
  });

  it('"só os seus" em produtos → 403 ACCESS_OWN_ONLY (o catálogo inteiro entra na sugestão)', async () => {
    const ownOnly: EffectiveAccess = { profileId: 'teste', profileName: 'Teste', isOwner: false,
      grants: [{ resource: 'fiscal_received', actions: ['view', 'create'], ownOnly: false }, { resource: 'products', actions: ['view', 'create'], ownOnly: true }] as EffectiveAccess['grants'],
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const fx = await fixture(() => ownOnly);
    const response = await sendAs(fx.app, 'financeiro-1', { method: 'GET', url: `/api/fiscal/v2/received/${fx.id}/product-import` });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toBe('ACCESS_OWN_ONLY');
  });
});
