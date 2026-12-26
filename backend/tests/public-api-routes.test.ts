import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { canonicalJson } from '../api/src/public-api/v1/idempotency.js';
import { ACCESS_TEST_MEMBER_IDS } from './helpers/access-members.js';
import { COMPANY_A, COMPANY_B, STOCK_PRODUCT, buildPublicApiTest, fiscalRow, presetAccess } from './helpers/public-api-v1.js';

import type { AccessTestMember } from './helpers/access-members.js';
import type { PublicApiTest } from './helpers/public-api-v1.js';

/*
 * F7-C2 (REQ-F7-030, 032, 034 e 035): o que cada rota devolve e grava, comparado com a TELA para o mesmo perfil. App inteiro sem banco; a
 * corrida de idempotência e o RLS estão em f7-api-v1.integration.test.ts. Dados SINTETICOS.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const CPF = '52998224725';
let t: PublicApiTest;
const tokens = {} as Record<AccessTestMember, string>;
let maria: string;
let service: string;
let ownerSale: string;
let sellerSale: string;
let ownerTitle: string;
const foreignNote = fiscalRow({ ...COMPANY_B });

beforeAll(async () => {
  t = await buildPublicApiTest({ limits: { perCredential: 100_000, perCompany: 1_000_000, writesPerCredential: 100_000, failuresPerAddress: 100_000 } });
  for (const member of ACCESS_TEST_MEMBER_IDS) tokens[member] = (await t.key(member)).token;
  const create = async (member: AccessTestMember, url: string, body: object) => {
    const answer = await t.call(tokens[member], 'POST', url, body);
    expect(answer.status, answer.text).toBe(201);
    return answer.body.data.id as string;
  };
  maria = await create('dono-1', '/api/v1/contacts', { kind: 'pf', name: 'Maria SINTETICA', document: CPF, credit_limit_cents: 50_000 });
  service = await create('dono-1', '/api/v1/products', { type: 'servico', name: 'Conserto SINTETICO', sku: 'S-1', unit: 'UN', sale_price_cents: 1_000, cost_price_cents: 400 });
  ownerSale = await create('dono-1', '/api/v1/sales', { kind: 'orcamento', contact_id: maria, items: [{ product_id: service, quantity: '2' }] });
  sellerSale = await create('vendedor-1', '/api/v1/sales', { kind: 'pedido', contact_id: maria, items: [{ product_id: service, quantity: '1' }] });
  ownerTitle = (await t.session('dono-1', 'POST', '/api/finance/documents', t.titleBody('Título do dono SINTETICO'))).body.data.document.document.id;
  expect((await t.session('dono-1', 'POST', '/api/inventory/v2/movements', {
    idempotencyKey: 'chave-idempotencia-c2-entrada-0123456789', kind: 'entry', productId: STOCK_PRODUCT, locationId: '22222222-2222-4222-8222-222222222222', qtyMilli: 10_000, valueCents: 98_761, reason: 'Compra SINTETICA',
  })).status).toBe(201);
  t.fiscal.memory.put(fiscalRow());
  t.fiscal.memory.put(fiscalRow({ originOwnerId: 'vendedor-1' }));
  t.fiscal.memory.put(foreignNote);
});
afterAll(async () => { await t.close(); });

const get = (member: AccessTestMember, url: string) => t.call(tokens[member], 'GET', `/api/v1/${url}`);
const ids = (answer: { body: { data?: Array<{ id: string }> } }) => (answer.body.data ?? []).map(({ id }) => id).sort();

describe('F7-C2: a API mostra o mesmo que a tela mostra àquele perfil', () => {
  const pairs: Array<[url: string, screen: string, id: string]> = [
    ['contacts', '/api/parties?role=customer', 'id'], ['sales', '/api/sales/documents', 'id'], ['receivables', '/api/finance/titles?direction=receber', 'installmentId'],
    ['fiscal-documents', '/api/fiscal/v2/documents', 'id'],
  ];

  it.each(pairs)('%s: mesma situação e mesmos registros para os 7 perfis', async (url, screen, id) => {
    let shown = 0;
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const [api, page] = [await get(member, url), await t.session(member, 'GET', screen)];
      expect(api.status, `${member}: ${api.text}`).toBe(page.status);
      if (page.status !== 200) continue;
      const expected = page.body.data.items.map((item: Record<string, string>) => item[id]).sort();
      expect((api.body.data as Array<Record<string, string>>).map((item) => item.id).sort(), member).toEqual(expected);
      shown += expected.length;
    }
    expect(shown).toBeGreaterThan(0);
  });

  it('vendedor "só os seus": vê só as dele na lista e no total; a do dono é 404, igual à que não existe', async () => {
    expect(ids(await get('vendedor-1', 'sales'))).toEqual([sellerSale]);
    expect(ids(await get('dono-1', 'sales'))).toEqual([ownerSale, sellerSale].sort());
    const [foreign, missing] = [await get('vendedor-1', `sales/${ownerSale}`), await get('vendedor-1', `sales/${randomUUID()}`)];
    expect([foreign.status, foreign.body.code, foreign.body.message]).toEqual([404, missing.body.code, missing.body.message]);
    expect(await t.call(tokens['vendedor-1'], 'PATCH', `/api/v1/sales/${ownerSale}`, { notes: 'x' })).toMatchObject({ status: 404 });
    expect((await get('dono-1', `sales/${ownerSale}`)).body.data.notes).toBeNull();
  });

  it('cliente de outra pessoa, para quem só vê os seus: some da lista e é 404 igual ao que não existe (a tela diz 403)', async () => {
    const seller = t.people['vendedor-1'];
    t.people['vendedor-1'] = { ...seller, grants: seller.grants.map((grant) => (grant.resource === 'customers' ? { ...grant, ownOnly: true } : grant)) };
    try {
      expect((await t.session('vendedor-1', 'GET', `/api/parties/${maria}`)).status).toBe(403);
      const [foreign, missing] = [await get('vendedor-1', `contacts/${maria}`), await get('vendedor-1', `contacts/${randomUUID()}`)];
      expect([foreign.status, foreign.body.code, foreign.body.message]).toEqual([404, missing.body.code, missing.body.message]);
      expect(await t.call(tokens['vendedor-1'], 'PATCH', `/api/v1/contacts/${maria}`, { name: 'Trocado SINTETICO' })).toMatchObject({ status: 404 });
      expect(ids(await get('vendedor-1', 'contacts'))).not.toContain(maria);
    } finally {
      t.people['vendedor-1'] = seller;
    }
  });

  it('relatório: pede "relatórios: ver" no perfil; roda com o recorte da pessoa que criou a chave e pede o escopo do assunto', async () => {
    // A biblioteca da tela mostra um relatório a quem vê o assunto dele; a API exige também o recurso do escopo reports:read.
    expect((await get('vendedor-1', 'reports')).status).toBe(403);
    const seller = presetAccess('vendedor-1');
    t.people['vendedor-1'] = { ...seller, grants: [...seller.grants, { resource: 'reports', actions: ['view'], ownOnly: false }] };
    expect((await get('vendedor-1', 'reports')).body.data).toEqual((await t.session('vendedor-1', 'GET', '/api/reports/library')).body.data.items);
    expect((await get('vendedor-1', 'reports/sintetico_vendas')).body.data.rows).toEqual([{ pessoa: 'vendedor-1', valor_cents: 12_345 }]);
    const narrow = await t.key('dono-1', { permissions: ['reports:read'] });
    expect((await t.call(narrow.token, 'GET', '/api/v1/reports')).body.data).toEqual([]);
    expect((await t.call(narrow.token, 'GET', '/api/v1/reports/sintetico_vendas')).status).toBe(403);
  });

  it('custo: some para quem não o vê na tela, em produto e em estoque', async () => {
    for (const member of ['dono-1', 'vendedor-1'] as const) {
      const visible = member === 'dono-1';
      const product = (await get(member, `products/${service}`)).body.data;
      expect('cost_price_cents' in product, member).toBe(visible);
      const [balance] = (await get(member, 'inventory/balances')).body.data;
      expect('stock_value_cents' in balance, member).toBe(visible);
      expect(balance).toMatchObject({ on_hand_milli: 10_000, product_name: 'Caneta SINTETICA' });
      expect(balance.average_unit_cost).toBeUndefined();
      const sale = (await get(member, `sales/${sellerSale}`)).body.data;
      expect('cost_cents' in sale.items[0], member).toBe(visible);
    }
    expect((await get('vendedor-1', 'inventory/balances')).text).not.toContain('98761');
  });

  it('CPF sai inteiro ou mascarado exatamente como na tela', async () => {
    let masked = 0;
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const [api, page] = [await get(member, `contacts/${maria}`), await t.session(member, 'GET', `/api/parties/${maria}`)];
      expect(api.status, member).toBe(page.status);
      if (page.status !== 200) continue;
      const party = page.body.data.party ?? page.body.data;
      expect(api.body.data.document.value, member).toBe(party.document.value);
      if (api.body.data.document.masked) { masked += 1; expect(api.text, member).not.toContain(CPF); }
    }
    expect(masked).toBeGreaterThan(0);
  });

  it('registro só da unidade: quem não é da unidade não vê; o dono vê (também pela chave)', async () => {
    const location = '55555555-5555-4555-8555-555555555555';
    t.stock.seedLocation(COMPANY_A, { id: location, code: 'FILIAL', isDefaultForSales: false, businessUnitId: '66666666-6666-4666-8666-666666666666' });
    expect((await t.session('dono-1', 'POST', '/api/inventory/v2/movements', {
      idempotencyKey: 'chave-idempotencia-c2-filial-01234567890', kind: 'entry', productId: STOCK_PRODUCT, locationId: location, qtyMilli: 1_000, valueCents: 100, reason: 'Compra SINTETICA',
    })).status).toBe(201);
    const codes = async (member: AccessTestMember) => (await get(member, 'inventory/balances')).body.data.map((row: { location_code: string }) => row.location_code).sort();
    expect(await codes('dono-1')).toEqual(['FILIAL', 'PRINCIPAL']);
    expect(await codes('admin-1')).toEqual(['PRINCIPAL']);
    expect(await codes('vendedor-1')).toEqual(['PRINCIPAL']);
  });
});

describe('F7-C2: outra empresa e o que não existe são o mesmo 404', () => {
  it('contato, produto, conta, nota e relatório', async () => {
    const other = await t.parties.create(undefined, COMPANY_B, { kind: 'pj', roles: ['customer'], name: 'Cliente da empresa B' }, 'dono-1');
    const product = await t.catalog.transaction((tx) => t.catalog.create(tx, COMPANY_B, { type: 'servico', format: 'simples', name: 'Serviço B', sku: 'B-1', unit: 'UN', salePriceCents: 100 }, 'dono-1'));
    for (const [url, id] of [['contacts', other.id], ['products', product.id], ['receivables', randomUUID()], ['fiscal-documents', foreignNote.id]] as const) {
      const [foreign, missing] = [await get('dono-1', `${url}/${id}`), await get('dono-1', `${url}/${randomUUID()}`)];
      expect(foreign, url).toMatchObject({ status: 404, body: { code: 'PUBLIC_API_NOT_FOUND', message: missing.body.message } });
    }
    expect((await get('dono-1', 'reports/nao_existe')).body.code).toBe('PUBLIC_API_NOT_FOUND');
    expect(ids(await get('dono-1', 'contacts'))).not.toContain(other.id);
    expect(ids(await get('dono-1', 'fiscal-documents'))).not.toContain(foreignNote.id);
  });

  it('conta a pagar nunca sai por contas a receber', async () => {
    const payable = (await t.session('dono-1', 'POST', '/api/finance/documents', t.titleBody('A pagar SINTETICO', { direction: 'pagar', allocations: [{ categoryId: t.expenseCategory, amountCents: 30_000 }] }))).body.data.document.document.id;
    expect((await get('dono-1', `receivables/${payable}`)).status).toBe(404);
    expect((await get('dono-1', 'receivables')).text).not.toContain('A pagar SINTETICO');
    expect((await get('dono-1', `receivables/${ownerTitle}`)).body.data).toMatchObject({ id: ownerTitle, total_cents: 30_000, installments: [{ amount_cents: 15_000 }, { amount_cents: 15_000 }], settlements: [] });
  });
});

describe('F7-C2: nada além do contrato', () => {
  it('webhook sem segredo, cabeçalho, usuário nem consulta no endereço', async () => {
    const answer = await get('dono-1', 'webhooks');
    expect(answer.body.data).toEqual([{ id: '44444444-4444-4444-8444-444444444444', name: 'ERP SINTETICO', url: 'https://erp.sintetico.exemplo/aviso', events: ['contact.created'], active: true, environment: 'production', delivery: null }]);
    expect(answer.text).not.toMatch(/segredo|senha/iu);
    expect((await get('vendedor-1', 'webhooks')).status).toBe(403);
  });

  it('nenhuma resposta leva dono, empresa, chave de idempotência, resposta do provedor nem coluna não declarada', async () => {
    for (const url of ['contacts', 'products', 'sales', `sales/${sellerSale}`, 'receivables', `receivables/${ownerTitle}`, 'inventory/balances', 'fiscal-documents', 'reports/sintetico_vendas']) {
      const answer = await get('dono-1', url);
      expect(answer.status, `${url}: ${answer.text}`).toBe(200);
      expect(answer.text, url).not.toMatch(/tenant|company_id|companyId|owner|idempotency|resposta-crua|nunca sai|created_by|preview/u);
    }
  });
});

describe('F7-C2: página por cursor', () => {
  it('anda a lista inteira sem repetir nem pular, até next_cursor null', async () => {
    for (let index = 0; index < 5; index += 1) await t.call(tokens['dono-1'], 'POST', '/api/v1/contacts', { kind: 'pf', name: `Página ${index} SINTETICA` });
    const seen: string[] = [];
    let cursor: string | null | undefined = '';
    let pages = 0;
    while (cursor !== null && pages < 20) {
      const answer = await get('dono-1', `contacts?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(answer.status).toBe(200);
      expect(answer.body.data.length).toBeLessThanOrEqual(2);
      seen.push(...answer.body.data.map((item: { id: string }) => item.id));
      cursor = answer.body.next_cursor;
      pages += 1;
    }
    expect(cursor).toBeNull();
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual(ids(await get('dono-1', 'contacts?limit=100')));
  });

  it('limite acima de 100, filtro desconhecido e cursor de outra lista são 400', async () => {
    const { next_cursor: cursor } = (await get('dono-1', 'contacts?limit=1')).body;
    for (const url of ['contacts?limit=101', 'contacts?limit=0', 'contacts?tenantId=x', 'contacts?page=2', `products?limit=1&cursor=${cursor}`, 'sales?from=ontem']) expect((await get('dono-1', url)).status, url).toBe(url.includes('tenantId') ? 404 : 400);
  });
});

describe('F7-C2: escrita com Idempotency-Key', () => {
  const body = (name: string) => ({ kind: 'pf', name });
  const post = (key: string | null, payload: object, token = tokens['dono-1'], url = '/api/v1/contacts') => t.call(token, 'POST', url, payload, { 'idempotency-key': key ?? '' });
  const total = async () => (await get('dono-1', 'contacts?limit=100')).body.data.length as number;

  it('sem a chave, ou com chave fora do formato: 400 e nada gravado', async () => {
    const before = await total();
    for (const key of [null, 'curta', 'com espaço no meio']) expect(await post(key, body('Nunca SINTETICA'))).toMatchObject({ status: 400, body: { code: 'PUBLIC_API_IDEMPOTENCY_KEY_REQUIRED' } });
    expect(await total()).toBe(before);
  });

  it('repetir devolve o mesmo registro e não grava de novo; ordem das chaves do JSON não importa', async () => {
    const key = `pedido-${randomUUID()}`;
    const first = await post(key, body('Repetida SINTETICA'));
    const before = await total();
    const again = await post(key, { name: 'Repetida SINTETICA', kind: 'pf' });
    expect(first.status).toBe(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();
    expect(again).toMatchObject({ status: 201, body: { data: { id: first.body.data.id } } });
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(await total()).toBe(before);
  });

  it('mesma chave com outro corpo, ou em outra rota: 409', async () => {
    const key = `pedido-${randomUUID()}`;
    expect((await post(key, body('Uma SINTETICA'))).status).toBe(201);
    expect(await post(key, body('Outra SINTETICA'))).toMatchObject({ status: 409, body: { code: 'PUBLIC_API_IDEMPOTENCY_KEY_REUSED' } });
    expect((await post(key, { type: 'servico', name: 'X', sku: 'X-9', unit: 'UN', sale_price_cents: 1 }, tokens['dono-1'], '/api/v1/products')).status).toBe(409);
  });

  it('a chave de idempotência é de cada credencial', async () => {
    const key = `pedido-${randomUUID()}`;
    const [one, two] = [await post(key, body('Uma SINTETICA')), await post(key, body('Outra SINTETICA'), tokens['admin-1'])];
    expect([one.status, two.status]).toEqual([201, 201]);
    expect(two.body.data.id).not.toBe(one.body.data.id);
  });

  it('pedido recusado sem gravar aceita o corpo corrigido com a mesma chave', async () => {
    const key = `pedido-${randomUUID()}`;
    expect((await post(key, { ...body('Cpf errado SINTETICA'), document: '11111111111' })).status).toBeGreaterThanOrEqual(400);
    expect((await post(key, body('Cpf corrigido SINTETICA'))).status).toBe(201);
  });

  it('dois pedidos iguais ao mesmo tempo: um grava; o outro repete ou espera, nunca duplica', async () => {
    const key = `pedido-${randomUUID()}`;
    const before = await total();
    const answers = await Promise.all(Array.from({ length: 6 }, () => post(key, body('Corrida SINTETICA'))));
    expect(answers.every(({ status, body: answer }) => status === 201 || answer.code === 'PUBLIC_API_IDEMPOTENCY_IN_PROGRESS')).toBe(true);
    expect(answers.filter(({ status }) => status === 201).length).toBeGreaterThan(0);
    expect(await total()).toBe(before + 1);
  });

  it('a forma canônica do corpo ignora ordem e campo ausente', () => {
    expect(canonicalJson({ b: [1, { d: null, c: undefined }], a: 'x' })).toBe('{"a":"x","b":[1,{"d":null}]}');
  });
});

describe('F7-C2: vendas', () => {
  it('cria e altera orçamento e pedido; "venda" não se cria nem se altera pela API', async () => {
    const token = tokens['dono-1'];
    expect((await t.call(token, 'POST', '/api/v1/sales', { kind: 'venda', contact_id: maria, items: [{ product_id: service, quantity: '1' }] })).status).toBe(400);
    const { version } = (await get('dono-1', `sales/${ownerSale}`)).body.data;
    const changed = await t.call(token, 'PATCH', `/api/v1/sales/${ownerSale}`, { discount: { type: 'percentual', percent_bp: 1_000 }, notes: 'Combinado SINTETICO', version });
    expect(changed, changed.text).toMatchObject({ status: 200, body: { data: { discount: { type: 'percentual', percent_bp: 1_000 }, notes: 'Combinado SINTETICO', totals: { items_cents: 2_000, discount_cents: 200, total_cents: 1_800 } } } });
    const converted = await t.session('dono-1', 'POST', `/api/sales/documents/${ownerSale}/convert`, { to: 'venda', idempotencyKey: `conversao-${randomUUID()}` });
    expect(converted.status, JSON.stringify(converted.body)).toBeLessThan(300);
    const sale = (await get('dono-1', 'sales?kind=venda')).body.data[0];
    expect(await t.call(token, 'PATCH', `/api/v1/sales/${sale.id}`, { notes: 'x' })).toMatchObject({ status: 409, body: { code: 'PUBLIC_API_KIND_NOT_ALLOWED' } });
  });

  it('PEND-179: mudar valor de venda ou preço de item pede a versão lida; sem ela 400, com a velha 409, e nada muda', async () => {
    const token = tokens['dono-1'];
    const path = `/api/v1/sales/${sellerSale}`;
    const seen = (await get('dono-1', `sales/${sellerSale}`)).body.data;
    const items = [{ product_id: service, quantity: '7' }];
    expect(await t.call(token, 'PATCH', path, { items })).toMatchObject({ status: 400, body: { code: 'SALES_VERSION_REQUIRED' } });
    expect(await t.call(token, 'PATCH', path, { items, version: 'ontem' })).toMatchObject({ status: 400, body: { code: 'PUBLIC_API_VALIDATION' } });
    const noted = await t.call(token, 'PATCH', path, { notes: 'Outra pessoa salvou SINTETICO' });
    expect(noted.status, noted.text).toBe(200);
    expect(noted.body.data.version).not.toBe(seen.version);
    expect(await t.call(token, 'PATCH', path, { items, version: seen.version })).toMatchObject({ status: 409, body: { code: 'SALES_DOCUMENT_CHANGED' } });
    expect((await get('dono-1', `sales/${sellerSale}`)).body.data.totals).toEqual(seen.totals);

    const product = (await get('dono-1', `products/${service}`)).body.data;
    const price = { sale_price_cents: product.sale_price_cents + 100 };
    expect(await t.call(token, 'PATCH', `/api/v1/products/${service}`, price)).toMatchObject({ status: 400, body: { code: 'CATALOG_VERSION_REQUIRED' } });
    expect(await t.call(token, 'PATCH', `/api/v1/products/${service}`, { ...price, version: '2020-01-01T00:00:00.000000Z' })).toMatchObject({ status: 409, body: { code: 'CATALOG_ITEM_CHANGED' } });
    expect((await get('dono-1', `products/${service}`)).body.data.sale_price_cents).toBe(product.sale_price_cents);
    const saved = await t.call(token, 'PATCH', `/api/v1/products/${service}`, { ...price, version: product.version });
    expect(saved, saved.text).toMatchObject({ status: 200, body: { data: price } });
    expect((await t.call(token, 'PATCH', `/api/v1/products/${service}`, { sale_price_cents: product.sale_price_cents, version: saved.body.data.version })).status).toBe(200);
  });

  it('desconto acima da alçada do vendedor continua recusado', async () => {
    t.people['vendedor-1'] = presetAccess('vendedor-1');
    await t.sales.transaction(COMPANY_A, (tx) => t.sales.repository.saveSettings(tx, COMPANY_A, { maxDiscountBp: 1_000 }, 'dono-1'));
    const answer = await t.call(tokens['vendedor-1'], 'PATCH', `/api/v1/sales/${sellerSale}`, { discount: { type: 'percentual', percent_bp: 9_000 }, version: (await get('vendedor-1', `sales/${sellerSale}`)).body.data.version });
    expect(answer.status).toBe(403);
    expect((await get('vendedor-1', `sales/${sellerSale}`)).body.data.totals.discount_cents).toBe(0);
  });

  it('campo desconhecido, dinheiro quebrado, JSON inválido: 400 dizendo o campo, sem repetir o valor', async () => {
    const bad = await t.call(tokens['dono-1'], 'POST', '/api/v1/contacts', { kind: 'pf', name: 'Ana SINTETICA', credit_limit_cents: 10.5, segredo: CPF });
    expect(bad).toMatchObject({ status: 400, body: { code: 'PUBLIC_API_VALIDATION' } });
    expect(bad.body.message).toContain('credit_limit_cents');
    expect(bad.text).not.toContain(CPF);
    const broken = await t.app.inject({ method: 'POST', url: '/api/v1/contacts', headers: { authorization: `Bearer ${tokens['dono-1']}`, 'idempotency-key': 'pedido-json-1', 'content-type': 'application/json' }, payload: '{"kind":' });
    expect([broken.statusCode, broken.json().code]).toEqual([400, 'PUBLIC_API_VALIDATION']);
  });
});
