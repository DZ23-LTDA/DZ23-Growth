import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryPartiesStore, pricingPartyDefaults } from '../api/src/parties/index.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * F2-C3 (achado da auditoria da onda 1): a API de pessoas confere, ANTES de gravar, que a tabela de
 * preço padrão e o vendedor padrão existem (não excluídos) NA EMPRESA da sessão. Senão: 422 com o
 * código e a próxima ação, e nada é gravado. No Postgres a FK composta da 000950 é a última linha
 * (f2-referencias-precos-catalogo.integration.test.ts); aqui, o repositório em memória.
 * Na edição, só o padrão que MUDA é conferido; `null` limpa.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const actor = 'dono-1';

const owner: EffectiveAccess = {
  profileId: 'preset:dono', profileName: 'Dono', isOwner: true,
  grants: PRESET_PROFILES.dono.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const pricing = new InMemoryPricingRepository();
  const store = inMemoryPartiesStore(undefined, pricingPartyDefaults(pricing));
  const parties = { store };
  const context = await buildTestApp({}, { ...accessTestMemberData(), parties });
  if (!context.app.hasRoute({ method: 'GET', url: '/api/parties' })) await registerPartiesRoutes(context.app, parties);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (request.actor?.id !== actor) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? '(sem ator)'}`);
    return owner;
  });
  fixtures.push({ close: () => context.close() });
  const list = (scope = SCOPE, name = 'Atacado') => pricing.transaction((tx) => pricing.createPriceList(tx, scope, { name, kind: 'fixa', appliesTo: 'todos', active: true }, actor));
  const seller = (scope = SCOPE, name = 'Ana') => pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name, active: true }, actor));
  return { app: context.app, store, pricing, list, seller };
}

let keySeq = 0;
function customer(overrides: Record<string, unknown> = {}) {
  keySeq += 1;
  return { idempotencyKey: `chave-c3-${keySeq}-${Date.now()}`, kind: 'pf', roles: ['customer'], name: `Cliente ${keySeq}`, ...overrides };
}

describe('F2-C3: padrões da pessoa (tabela de preço e vendedor) conferidos antes de gravar', () => {
  it('cria com tabela e vendedor da própria empresa', async () => {
    const { app, list, seller } = await buildFixture();
    const priceList = await list();
    const salesperson = await seller();
    const response = await sendAs(app, actor, { method: 'POST', url: '/api/parties', payload: customer({ defaultPriceListId: priceList.id, defaultSalespersonId: salesperson.id }) });
    expect(response.statusCode, response.body).toBe(201);
    const created = JSON.parse(response.body).data;
    expect(created).toMatchObject({ defaultPriceListId: priceList.id, defaultSalespersonId: salesperson.id });
  });

  it('recusa com 422 tabela inexistente, de outra empresa ou excluída — e não grava', async () => {
    const { app, pricing, list, store } = await buildFixture();
    const foreign = await list(OTHER);
    const deleted = await list(SCOPE, 'Antiga');
    await pricing.transaction((tx) => pricing.softDeletePriceList(tx, SCOPE, deleted.id, actor));
    for (const id of ['00000000-0000-4000-8000-000000000001', foreign.id, deleted.id]) {
      const response = await sendAs(app, actor, { method: 'POST', url: '/api/parties', payload: customer({ defaultPriceListId: id }) });
      expect(response.statusCode, id).toBe(422);
      expect(errorCode(response.body)).toBe('PARTY_DEFAULT_PRICE_LIST_NOT_FOUND');
      expect(JSON.parse(response.body).error.message).toMatch(/tabela de preço/u);
    }
    expect((await store.repository.list(SCOPE, { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it('recusa com 422 vendedor inexistente, de outra empresa ou excluído', async () => {
    const { app, pricing, seller } = await buildFixture();
    const foreign = await seller(OTHER);
    const deleted = await seller(SCOPE, 'Bia');
    await pricing.transaction((tx) => pricing.softDeleteSalesperson(tx, SCOPE, deleted.id, actor));
    for (const id of ['00000000-0000-4000-8000-000000000002', foreign.id, deleted.id]) {
      const response = await sendAs(app, actor, { method: 'POST', url: '/api/parties', payload: customer({ defaultSalespersonId: id }) });
      expect(response.statusCode, id).toBe(422);
      expect(errorCode(response.body)).toBe('PARTY_DEFAULT_SALESPERSON_NOT_FOUND');
    }
  });

  it('na edição confere só o padrão que muda; null limpa; outro campo passa mesmo com padrão já excluído', async () => {
    const { app, pricing, list } = await buildFixture();
    const priceList = await list();
    const created = JSON.parse((await sendAs(app, actor, { method: 'POST', url: '/api/parties', payload: customer({ defaultPriceListId: priceList.id }) })).body).data;

    const bad = await sendAs(app, actor, { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { defaultPriceListId: '00000000-0000-4000-8000-000000000003' } });
    expect(bad.statusCode).toBe(422);
    expect(errorCode(bad.body)).toBe('PARTY_DEFAULT_PRICE_LIST_NOT_FOUND');

    // A tabela gravada foi excluída depois: mudar outro campo não trava.
    await pricing.transaction((tx) => pricing.softDeletePriceList(tx, SCOPE, priceList.id, actor));
    const other = await sendAs(app, actor, { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { notes: 'Liga de manhã' } });
    expect(other.statusCode, other.body).toBe(200);

    const cleared = await sendAs(app, actor, { method: 'PATCH', url: `/api/parties/${created.id}`, payload: { defaultPriceListId: null } });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(JSON.parse(cleared.body).data.defaultPriceListId).toBeUndefined();
  });

  it('sem conferidor ligado (store em memória padrão), qualquer padrão informado é recusado (falha fechada)', async () => {
    const store = inMemoryPartiesStore();
    const context = await buildTestApp({}, { ...accessTestMemberData(), parties: { store } });
    fixtures.push({ close: () => context.close() });
    if (!context.app.hasRoute({ method: 'GET', url: '/api/parties' })) await registerPartiesRoutes(context.app, { store });
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => owner);
    const response = await sendAs(context.app, actor, { method: 'POST', url: '/api/parties', payload: customer({ defaultSalespersonId: '00000000-0000-4000-8000-000000000004' }) });
    expect(response.statusCode).toBe(422);
    expect(errorCode(response.body)).toBe('PARTY_DEFAULT_SALESPERSON_NOT_FOUND');
  });
});
