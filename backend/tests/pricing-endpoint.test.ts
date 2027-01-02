import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { pricingRouteAccess } from '../api/src/access-control/route-inventory/f2-precos.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { idempotentPartyId } from '../api/src/parties/index.js';
import { idempotentPricingId, inMemoryPricingApiBackend } from '../api/src/pricing/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { CatalogItemInput } from '../api/src/catalog/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F2-C3: API de preços, vendedores, regras de comissão e configurações de venda, no app de teste
 * sem banco (repositórios em memória; o Postgres real está em pricing-endpoint.integration.test.ts).
 * Pipeline de produção: sessão (JWT) → empresa da sessão → RBAC → perfil de acesso → zod → serviço
 * numa transação → auditoria na transação. Perfis prontos da A2 pelos membros de teste.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

function product(sku: string, overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  return { type: 'produto', format: 'simples', name: `Produto ${sku}`, sku, unit: 'UN', salePriceCents: 1999, fiscal: {}, ...overrides };
}

async function buildFixture(options: { audit?: AuditSink; empty?: boolean; profiles?: Partial<Record<AccessTestMember, EffectiveAccess>> } = {}) {
  const catalog = new InMemoryCatalogRepository();
  const parties = new InMemoryPartiesRepository();
  const backend = inMemoryPricingApiBackend({ catalog, parties });
  const pricing = { backend, today: () => '2026-12-02', ...(options.audit ? { audit: options.audit } : {}) };
  const context = await buildTestApp({}, { ...accessTestMemberData(), pricing });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return options.profiles?.[id as AccessTestMember] ?? preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });

  const item = (sku: string, scope = SCOPE, overrides: Partial<CatalogItemInput> = {}) => catalog.transaction((tx) => catalog.create(tx, scope, product(sku, overrides), 'dono-1'));
  const category = (name: string, scope = SCOPE) => catalog.transaction((tx) => catalog.createCategory(tx, scope, { name }, 'dono-1'));
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, catalog, parties, item, category, send };
}

let keySeq = 0;
const key = () => `chave-c3-${++keySeq}-${Date.now()}`;
const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('regras de comissão com "só os seus"', () => {
  it('criar, mudar e excluir regra são da empresa inteira: recusados, exista a regra ou não', async () => {
    const own: EffectiveAccess = { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'commissions', actions: ['view', 'approve'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const { send } = await buildFixture({ profiles: { 'vendedor-1': own } });
    const payload = () => ({ idempotencyKey: key(), salespersonId: null, scope: 'geral', percentBp: 500 });
    const rule = data(await send('dono-1', 'POST', '/api/commission-rules', payload())).rule;
    const answers = [await send('vendedor-1', 'POST', '/api/commission-rules', payload())];
    for (const id of [rule.id, '00000000-0000-4000-8000-0000000000ff']) {
      answers.push(await send('vendedor-1', 'PATCH', `/api/commission-rules/${id}`, { percentBp: 9_000 }), await send('vendedor-1', 'DELETE', `/api/commission-rules/${id}`));
    }
    expect(answers.map((answer) => `${answer.statusCode} ${errorCode(answer.body)}`)).toEqual(answers.map(() => '403 ACCESS_OWN_ONLY'));
    expect(data(await send('dono-1', 'GET', '/api/commission-rules')).items).toEqual([expect.objectContaining({ id: rule.id, percentBp: 500 })]);
  });
});

describe('F2-C3: tabelas de preço', () => {
  it('vendedor lê a tabela de preço, não cria (403); dono cria com item do catálogo; repetir a chave devolve a mesma', async () => {
    const { send, item } = await buildFixture();
    const coffee = await item('CAFE');
    const payload = { idempotencyKey: key(), name: 'Atacado', kind: 'fixa', appliesTo: 'produtos', items: [{ itemId: coffee.id, priceCents: 1500 }] };

    const denied = await send('vendedor-1', 'POST', '/api/price-lists', payload);
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('ACCESS_ACTION_DENIED');

    const created = await send('dono-1', 'POST', '/api/price-lists', payload);
    expect(created.statusCode, created.body).toBe(201);
    const id = data(created).priceList.id;
    const again = await send('dono-1', 'POST', '/api/price-lists', payload);
    expect(again.statusCode).toBe(200);
    expect(data(again).priceList.id).toBe(id);

    const list = await send('vendedor-1', 'GET', '/api/price-lists');
    expect(list.statusCode).toBe(200);
    expect(data(list).items).toEqual([expect.objectContaining({ id, name: 'Atacado', itemCount: 1 })]);
    const detail = await send('vendedor-1', 'GET', `/api/price-lists/${id}`);
    expect(data(detail).priceList.items).toEqual([{ itemId: coffee.id, priceCents: 1500 }]);
    // Atendente (vendas: ver) lê; contador (sem vendas nem produtos) não.
    expect((await send('atendente-1', 'GET', '/api/price-lists')).statusCode).toBe(200);
    expect((await send('contador-1', 'GET', '/api/price-lists')).statusCode).toBe(403);
  });

  it('recusa com 422 item inexistente, de outra empresa ou excluído e variação de outro item — nada gravado', async () => {
    const { send, item, catalog } = await buildFixture();
    const shirt = await item('CAM', SCOPE, { format: 'com_variacao', variants: [{ attributes: { cor: 'azul' }, sku: 'CAM-AZ' }] });
    const cap = await item('BON', SCOPE, { format: 'com_variacao', variants: [{ attributes: { cor: 'preto' }, sku: 'BON-PR' }] });
    const foreign = await item('OUTRA', OTHER);
    const gone = await item('VELHO');
    await catalog.transaction((tx) => catalog.softDelete(tx, SCOPE, gone.id, 'dono-1'));
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['inexistente', { itemId: '00000000-0000-4000-8000-0000000000aa', priceCents: 1 }, 'PRICING_ITEM_NOT_FOUND'],
      ['outra empresa', { itemId: foreign.id, priceCents: 1 }, 'PRICING_ITEM_NOT_FOUND'],
      ['excluído', { itemId: gone.id, priceCents: 1 }, 'PRICING_ITEM_NOT_FOUND'],
      ['variação de outro item', { itemId: shirt.id, variantId: cap.variants[0]!.id, priceCents: 1 }, 'PRICING_VARIANT_NOT_FOUND'],
    ];
    for (const [label, line, code] of cases) {
      const response = await send('dono-1', 'POST', '/api/price-lists', { idempotencyKey: key(), name: `L ${label}`, kind: 'fixa', items: [line] });
      expect(response.statusCode, label).toBe(422);
      expect(errorCode(response.body), label).toBe(code);
    }
    expect(data(await send('dono-1', 'GET', '/api/price-lists')).items).toEqual([]);
    // Variação do próprio item é aceita.
    const ok = await send('dono-1', 'POST', '/api/price-lists', { idempotencyKey: key(), name: 'Varejo', kind: 'fixa', items: [{ itemId: shirt.id, variantId: shirt.variants[0]!.id, priceCents: 2500 }] });
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it('itens em lote (PUT), mais de 5 000 → 422; editar, excluir e 404 de tabela de outra empresa', async () => {
    const { send, item, backend } = await buildFixture();
    const a = await item('A');
    const b = await item('B');
    const created = data(await send('dono-1', 'POST', '/api/price-lists', { idempotencyKey: key(), name: 'Promo', kind: 'percentual', adjustmentBp: -1000 })).priceList;
    const replaced = await send('dono-1', 'PUT', `/api/price-lists/${created.id}/items`, { items: [{ itemId: a.id, priceCents: 100 }, { itemId: b.id, priceCents: 200 }], version: created.version });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(data(replaced).priceList.items).toHaveLength(2);
    const tooMany = await send('dono-1', 'PUT', `/api/price-lists/${created.id}/items`, { items: Array.from({ length: 5001 }, () => ({ itemId: a.id, priceCents: 1 })), version: data(replaced).priceList.version });
    // FIX-REV-E: sem versão → 400; com a versão velha → 409 que diz quem mudou e o que vale agora; nada é gravado.
    const noVersion = await send('dono-1', 'PUT', `/api/price-lists/${created.id}/items`, { items: [] });
    expect([noVersion.statusCode, errorCode(noVersion.body)]).toEqual([400, 'PRICE_LIST_VERSION_REQUIRED']);
    const stale = await send('dono-1', 'PUT', `/api/price-lists/${created.id}/items`, { items: [], version: created.version });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'PRICE_LIST_CHANGED']);
    expect(JSON.parse(stale.body).error.details).toMatchObject({ current: { version: data(replaced).priceList.version, itemCount: 2 } });
    expect(data(await send('dono-1', 'GET', `/api/price-lists/${created.id}`)).priceList.items).toHaveLength(2);
    expect(tooMany.statusCode).toBe(422);
    expect(errorCode(tooMany.body)).toBe('PRICE_LIST_TOO_MANY_ITEMS');
    const patched = await send('dono-1', 'PATCH', `/api/price-lists/${created.id}`, { name: 'Promo dezembro', validTo: '2026-12-31' });
    expect(data(patched).priceList).toMatchObject({ name: 'Promo dezembro', validTo: '2026-12-31' });
    expect(errorCode((await send('dono-1', 'PATCH', `/api/price-lists/${created.id}`, {})).body)).toBe('PRICING_PATCH_EMPTY');

    const foreign = await backend.memory.pricing.transaction((tx) => backend.memory.pricing.createPriceList(tx, OTHER, { name: 'Outra', kind: 'fixa', appliesTo: 'todos', active: true }, 'x'));
    expect((await send('dono-1', 'GET', `/api/price-lists/${foreign.id}`)).statusCode).toBe(404);
    expect((await send('dono-1', 'DELETE', `/api/price-lists/${created.id}`)).statusCode).toBe(204);
    expect((await send('dono-1', 'GET', `/api/price-lists/${created.id}`)).statusCode).toBe(404);
  });
});

describe('F2-C3: vendedores', () => {
  it('userId precisa ser membro ativo da empresa (422); membro vira vendedor; vendedor lê, não cria', async () => {
    const { send } = await buildFixture();
    const outsider = await send('dono-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'Fulano', userId: 'usuario-de-fora' });
    expect(outsider.statusCode).toBe(422);
    expect(errorCode(outsider.body)).toBe('SALESPERSON_USER_NOT_MEMBER');
    const member = await send('dono-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'Vera', userId: 'vendedor-1', defaultCommissionBp: 300 });
    expect(member.statusCode, member.body).toBe(201);
    const id = data(member).salesperson.id;
    expect((await send('vendedor-1', 'GET', '/api/salespeople')).statusCode).toBe(200);
    expect((await send('vendedor-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'X' })).statusCode).toBe(403);
    const moved = await send('dono-1', 'PATCH', `/api/salespeople/${id}`, { userId: 'usuario-de-fora' });
    expect(errorCode(moved.body)).toBe('SALESPERSON_USER_NOT_MEMBER');
    const unlinked = await send('dono-1', 'PATCH', `/api/salespeople/${id}`, { userId: null });
    expect(unlinked.statusCode, unlinked.body).toBe(200);
    expect(data(unlinked).salesperson.userId).toBeUndefined();
  });
});

describe('F2-C3: regras de comissão', () => {
  it('vendedor vê a regra "todos" e a dele, não a do colega (lista e detalhe); não cria', async () => {
    const { send } = await buildFixture();
    const own = data(await send('dono-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'Vera', userId: 'vendedor-1' })).salesperson;
    const colleague = data(await send('dono-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'Caio' })).salesperson;
    const rule = (salespersonId: string | null, percentBp: number) => send('dono-1', 'POST', '/api/commission-rules', { idempotencyKey: key(), salespersonId, scope: 'geral', percentBp });
    const forAll = data(await rule(null, 200)).rule;
    const mine = data(await rule(own.id, 500)).rule;
    const theirs = data(await rule(colleague.id, 900)).rule;

    const seen = data(await send('vendedor-1', 'GET', '/api/commission-rules')).items.map((item: { id: string }) => item.id).sort();
    expect(seen).toEqual([forAll.id, mine.id].sort());
    expect((await send('vendedor-1', 'GET', `/api/commission-rules/${mine.id}`)).statusCode).toBe(200);
    // F2-FIX6 (BAIXO): a regra do colega responde igual à inexistente (404), sem revelar que existe.
    const other = await send('vendedor-1', 'GET', `/api/commission-rules/${theirs.id}`);
    const missing = await send('vendedor-1', 'GET', '/api/commission-rules/00000000-0000-4000-8000-0000000000ff');
    expect(other.statusCode).toBe(404);
    expect(errorCode(other.body)).toBe('COMMISSION_RULE_NOT_FOUND');
    expect(missing.statusCode).toBe(404);
    expect(JSON.parse(other.body).error.message).toBe(JSON.parse(missing.body).error.message);
    expect(data(await send('dono-1', 'GET', '/api/commission-rules')).items).toHaveLength(3);
    expect((await send('vendedor-1', 'POST', '/api/commission-rules', { idempotencyKey: key(), salespersonId: null, scope: 'geral', percentBp: 1 })).statusCode).toBe(403);
    // Financeiro aprova comissões: cria regra.
    expect((await send('financeiro-1', 'POST', '/api/commission-rules', { idempotencyKey: key(), salespersonId: null, scope: 'geral', percentBp: 1 })).statusCode).toBe(201);
  });

  it('item e categoria da regra precisam existir na empresa (422); vendedor de outra empresa 422', async () => {
    const { send, item, category, backend } = await buildFixture();
    const coffee = await item('CAFE');
    const drinks = await category('Bebidas');
    const foreignCategory = await category('Outra', OTHER);
    const foreignSeller = await backend.memory.pricing.transaction((tx) => backend.memory.pricing.createSalesperson(tx, OTHER, { name: 'Zé', active: true }, 'x'));
    const create = (body: Record<string, unknown>) => send('dono-1', 'POST', '/api/commission-rules', { idempotencyKey: key(), salespersonId: null, percentBp: 300, ...body });
    expect((await create({ scope: 'item', itemId: coffee.id })).statusCode).toBe(201);
    expect((await create({ scope: 'categoria', categoryId: drinks.id })).statusCode).toBe(201);
    expect(errorCode((await create({ scope: 'item', itemId: '00000000-0000-4000-8000-0000000000bb' })).body)).toBe('PRICING_ITEM_NOT_FOUND');
    expect(errorCode((await create({ scope: 'categoria', categoryId: foreignCategory.id })).body)).toBe('PRICING_CATEGORY_NOT_FOUND');
    const seller = await create({ scope: 'geral', salespersonId: foreignSeller.id });
    expect(seller.statusCode).toBe(422);
    expect(errorCode(seller.body)).toBe('COMMISSION_RULE_SALESPERSON_NOT_FOUND');
    // Edição: trocar para item inexistente → 422.
    const rule = data(await create({ scope: 'geral' })).rule;
    const moved = await send('dono-1', 'PATCH', `/api/commission-rules/${rule.id}`, { scope: 'item', itemId: '00000000-0000-4000-8000-0000000000cc' });
    expect(errorCode(moved.body)).toBe('PRICING_ITEM_NOT_FOUND');
  });
});

describe('F2-C3: preço unitário', () => {
  it('com a tabela padrão do cliente devolve source lista_item; sem cliente, o preço do item; cliente inexistente 422', async () => {
    const { send, item, parties, backend } = await buildFixture();
    const coffee = await item('CAFE');
    const list = data(await send('dono-1', 'POST', '/api/price-lists', { idempotencyKey: key(), name: 'Atacado', kind: 'fixa', items: [{ itemId: coffee.id, priceCents: 1500 }] })).priceList;
    const client = await parties.transaction(() => parties.create(undefined, SCOPE, { kind: 'pf', roles: ['customer'], name: 'Cliente', ownerId: 'dono-1', defaultPriceListId: list.id }, 'dono-1'));
    void backend;
    const withParty = await send('vendedor-1', 'GET', `/api/pricing/unit-price?itemId=${coffee.id}&partyId=${client.id}`);
    expect(withParty.statusCode, withParty.body).toBe(200);
    expect(data(withParty)).toEqual({ unitPriceCents: 1500, source: 'lista_item', priceListId: list.id });
    expect(data(await send('vendedor-1', 'GET', `/api/pricing/unit-price?itemId=${coffee.id}`))).toEqual({ unitPriceCents: 1999, source: 'item', priceListId: null });
    // Fora da validade da tabela: ignora a tabela.
    await send('dono-1', 'PATCH', `/api/price-lists/${list.id}`, { validTo: '2026-11-30' });
    expect(data(await send('vendedor-1', 'GET', `/api/pricing/unit-price?itemId=${coffee.id}&partyId=${client.id}`)).source).toBe('item');
    const ghost = await send('vendedor-1', 'GET', `/api/pricing/unit-price?itemId=${coffee.id}&partyId=00000000-0000-4000-8000-0000000000dd`);
    expect(ghost.statusCode).toBe(422);
    expect(errorCode(ghost.body)).toBe('PRICING_PARTY_NOT_FOUND');
    const noItem = await send('vendedor-1', 'GET', '/api/pricing/unit-price?itemId=00000000-0000-4000-8000-0000000000ee');
    expect(errorCode(noItem.body)).toBe('PRICING_ITEM_NOT_FOUND');
  });
});

describe('F2-C3: configurações de venda e numeração', () => {
  it('nextNumbers só avança: menor que o atual → 409 SEQUENCE_CANNOT_GO_BACK e nada muda; vendedor 403', async () => {
    const { send } = await buildFixture();
    const initial = await send('dono-1', 'GET', '/api/sales/settings');
    expect(initial.statusCode, initial.body).toBe(200);
    expect(data(initial).settings).toMatchObject({ maxDiscountBp: 10000, defaultValidityDays: 30, nextNumbers: { orcamento: 1, pedido: 1, venda: 1, contrato: 1 } });

    const saved = await send('dono-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 1500, quoteFooter: 'Validade de 15 dias.', nextNumbers: { venda: 1001 } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(data(saved).settings).toMatchObject({ maxDiscountBp: 1500, quoteFooter: 'Validade de 15 dias.', nextNumbers: { venda: 1001, orcamento: 1 } });

    const back = await send('dono-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 100, nextNumbers: { venda: 500 } });
    expect(back.statusCode).toBe(409);
    expect(errorCode(back.body)).toBe('SEQUENCE_CANNOT_GO_BACK');
    // Nada mudou (nem o desconto que veio junto).
    expect(data(await send('dono-1', 'GET', '/api/sales/settings')).settings).toMatchObject({ maxDiscountBp: 1500, nextNumbers: { venda: 1001 } });

    expect((await send('vendedor-1', 'GET', '/api/sales/settings')).statusCode).toBe(403);
    expect((await send('vendedor-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 10000 })).statusCode).toBe(403);
    expect(errorCode((await send('dono-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 20000 })).body)).toBe('VALIDATION_ERROR'); // F2-FIX6: faixa já no zod (400)
  });
});

describe('R-F6-73: regras de venda para quem vê vendas', () => {
  it('vendedor lê SÓ desconto máximo, validade padrão e rodapé; as configurações completas seguem fechadas; sem vendas → 403', async () => {
    const { send } = await buildFixture();
    const before = await send('vendedor-1', 'GET', '/api/sales/rules');
    expect(before.statusCode, before.body).toBe(200);
    expect(data(before)).toEqual({ rules: { maxDiscountBp: 10000, defaultValidityDays: 30 } });
    await send('dono-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 1500, defaultValidityDays: 12, defaultInstallments: 3, quoteFooter: 'Rodapé SINTETICO', nextNumbers: { venda: 1001 } });
    // Igualdade exata: numeração, parcelas padrão ou qualquer campo novo aqui reprova.
    expect(data(await send('vendedor-1', 'GET', '/api/sales/rules'))).toEqual({ rules: { maxDiscountBp: 1500, defaultValidityDays: 12, quoteFooter: 'Rodapé SINTETICO' } });
    expect((await send('vendedor-1', 'GET', '/api/sales/settings')).statusCode).toBe(403);
    const denied = await send('contador-1', 'GET', '/api/sales/rules');
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'ACCESS_ACTION_DENIED']);
  });
});

describe('F2-C3: auditoria e inventário', () => {
  it('escrita grava o evento na trilha; falha da trilha desfaz a escrita (503, nada gravado)', async () => {
    const events: string[] = [];
    const recording: AuditSink = { record: async (_request, event) => { events.push(event.action); } };
    const ok = await buildFixture({ audit: recording });
    await ok.send('dono-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'Vera' });
    await ok.send('dono-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 500 });
    expect(events).toEqual(['salesperson.create', 'sales.settings.update']);

    const failing: AuditSink = { record: async () => { throw new Error('trilha fora'); } };
    const broken = await buildFixture({ audit: failing });
    const response = await broken.send('dono-1', 'POST', '/api/salespeople', { idempotencyKey: key(), name: 'Vera' });
    expect(response.statusCode).toBe(503);
    expect(errorCode(response.body)).toBe('AUDIT_WRITE_FAILED');
    expect(data(await broken.send('dono-1', 'GET', '/api/salespeople')).items).toEqual([]);
    const settings = await broken.send('dono-1', 'PUT', '/api/sales/settings', { maxDiscountBp: 500, nextNumbers: { venda: 50 } });
    expect(settings.statusCode).toBe(503);
    expect(data(await broken.send('dono-1', 'GET', '/api/sales/settings')).settings).toMatchObject({ maxDiscountBp: 10000, nextNumbers: { venda: 1 } });
  });

  it('toda rota do fragmento f2-precos está registrada e o perfil vazio recebe 403 ACCESS_* antes do corpo', async () => {
    const { app, send } = await buildFixture({ empty: true });
    const uuid = '44444444-4444-4444-8444-444444444444';
    for (const route of Object.keys(pricingRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      expect(app.hasRoute({ method, url: path }), route).toBe(true);
      const response = await send('admin-1', method, path.replace(':id', uuid), method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body) ?? '', route).toMatch(/^ACCESS_/u);
    }
  });
});

describe('ids de idempotência (HKDF-SHA256, CodeQL js/insufficient-password-hash)', () => {
  const UUID_V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  it('determinístico, formato UUID versão 8, e muda com empresa, pessoa, tipo e chave', () => {
    const base = idempotentPricingId(SCOPE, 'dono-1', 'price_list', 'chave-0001');
    expect(base).toMatch(UUID_V8);
    expect(idempotentPricingId(SCOPE, 'dono-1', 'price_list', 'chave-0001')).toBe(base);
    expect(new Set([
      base,
      idempotentPricingId(OTHER, 'dono-1', 'price_list', 'chave-0001'),
      idempotentPricingId(SCOPE, 'admin-1', 'price_list', 'chave-0001'),
      idempotentPricingId(SCOPE, 'dono-1', 'salesperson', 'chave-0001'),
      idempotentPricingId(SCOPE, 'dono-1', 'price_list', 'chave-0002'),
    ]).size).toBe(5);
    const party = idempotentPartyId(SCOPE, 'dono-1', 'chave-0001');
    expect(party).toMatch(UUID_V8);
    expect(idempotentPartyId(SCOPE, 'dono-1', 'chave-0001')).toBe(party);
    expect(idempotentPartyId(OTHER, 'dono-1', 'chave-0001')).not.toBe(party);
  });
});
