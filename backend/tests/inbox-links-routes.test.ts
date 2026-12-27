import { afterEach, describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AccessDeniedError, accessDeniedMessage } from '../api/src/access-control/require-access.js';
import { inboxLinksRouteAccess } from '../api/src/access-control/route-inventory/f7-atendimento-vinculos.js';
import { inMemoryCrmStore } from '../api/src/crm/crm.service.js';
import { InMemoryLinksStore } from '../api/src/inbox/links/index.js';
import { InMemoryChargesRepository } from '../api/src/payments/charges/index.js';
import { registerInboxLinksRoutes } from '../api/src/plugins/inbox-links.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { CHARGES_SECRET, FakePaymentProvider, chargeInstallment, fakePaymentRouter } from './helpers/charges-fixtures.js';
import { NFE_RULE, NOW, TODAY, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import type { CrmStore } from '../api/src/crm/crm.service.js';
import type { LinksStore, PartyLinkStatus } from '../api/src/inbox/links/index.js';
import type { ConversationListQuery } from '../api/src/inbox/links/conversation-list.repository.js';
import type { InboxLinksPluginDependencies } from '../api/src/plugins/inbox-links.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/* F7-B2: as rotas no app de teste, com os serviços reais em memória. Dados SINTETICOS; provedores falsos. */
const COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const CONVERSATION = '7f1c0000-0000-4000-8000-0000000000c1';
const FOREIGN = '7f1c0000-0000-4000-8000-0000000000c2';
const CONTACT = '7f1c0000-0000-4000-8000-0000000000d1';
const QUEUE = '7f1c0000-0000-4000-8000-0000000000f1';
const PARCELA = '22222222-2222-4222-8222-222222222222';
const PHONE = '5511987654321';
const BASE = '/api/inbox/v2/conversations';
const KEY = 'chave-qualquer-0000';
const LINK = '7f1c0000-0000-4000-8000-0000000000b9';
const data = (response: { body: string }) => JSON.parse(response.body).data;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const only = (...grants: Array<[EffectiveAccess['grants'][number]['resource'], EffectiveAccess['grants'][number]['actions'], boolean?]>): EffectiveAccess => ({
  ...EMPTY_ACCESS, grants: grants.map(([resource, actions, ownOnly = false]) => ({ resource, actions, ownOnly })),
});

const fixtures: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!();
});

async function montar(access?: EffectiveAccess, status: PartyLinkStatus = 'confirmado') {
  let current = access;
  const h = await salesFiscalHarness(COMPANY);
  const store = new InMemoryLinksStore();
  store.parties.push({ ...COMPANY, id: h.cliente.id, name: 'Cliente SINTETICO', roles: ['customer'], ownerId: 'dono-1', active: true, anonymized: false, deleted: false, phones: [PHONE], document: { kind: 'cpf', value: '52998224725' } });
  store.contacts.push({ ...COMPANY, id: CONTACT, channel: 'meta_whatsapp', externalId: PHONE, displayName: 'Pessoa SINTETICA', phone: PHONE, partyId: status === 'confirmado' ? h.cliente.id : null,
    partyLinkStatus: status, partyLinkedBy: null, partyLinkedAt: null, createdAt: new Date(NOW), mergedIntoId: null });
  for (const [id, companyId] of [[CONVERSATION, ACCESS_TEST_COMPANY], [FOREIGN, 'company-2']] as const) {
    store.conversations.push({ tenantId: ACCESS_TEST_TENANT, companyId, id, contactId: CONTACT, assigneeActorId: null, channel: 'meta_whatsapp', providerConversationId: null, updatedAt: new Date(NOW) });
  }
  store.target = async (_tx, _scope, kind, id) => ({ ...COMPANY, kind, id, ownerId: 'dono-1', pdv: false, unitId: null, costCenterIds: [], bankAccountId: null });
  const charges = new InMemoryChargesRepository({ now: () => new Date(NOW) });
  charges.seedCompany(COMPANY, 'Empresa SINTETICA');
  charges.seedInstallment(COMPANY, { ...chargeInstallment({ installmentId: PARCELA, ownerId: 'dono-1', amountCents: 9980, dueDate: '2026-12-30' }), partyId: h.cliente.id });
  const pages: ConversationListQuery[] = [];
  const times = new Map<string, number | null>([[QUEUE, null]]);
  const deps: InboxLinksPluginDependencies = {
    store: store as LinksStore<unknown>, now: () => new Date(NOW),
    conversations: {
      page: async (_scope, query) => { pages.push(query); return { items: [], nextCursor: null }; },
      responseTime: async (_scope, id) => (times.has(id) ? { minutes: times.get(id)! } : undefined),
      setResponseTime: async (_scope, id, minutes) => (times.has(id) ? (times.set(id, minutes), { minutes }) : undefined),
    },
    sales: { store: h.store as InboxLinksPluginDependencies['sales']['store'] & object, lookups: { parties: h.parties, catalog: h.catalog, pricing: new InMemoryPricingRepository() },
      receivables: new RecordingReceivablesPort(COMPANY), commissions: new RecordingCommissionsPort(), today: () => TODAY },
    crm: { store: inMemoryCrmStore() as CrmStore<unknown>, lookups: { parties: h.parties, pricing: new InMemoryPricingRepository() } },
    charges: {
      options: () => ({ backend: { repository: charges, publicScope: charges, transaction: (_scope, work) => charges.atomically(() => work(undefined)) }, router: fakePaymentRouter(new FakePaymentProvider()),
        tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test', now: () => new Date(NOW) }),
      // A regra real é a de payments-charges.ts (junção); aqui, o mesmo avaliador de acesso.
      authorize: (actorId, effective) => (installment, action) => {
        const decision = decideAccess(actorId, effective, { resource: 'charges', action, record: { ownerId: installment.ownerId } });
        if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'charges', action }));
      },
    },
    fiscal: {
      parts: { backend: h.fiscal, origins: h.origins, composer: h.issuanceComposer, providers: h.providers, preview: h.preview, calculations: h.calculationSink, quota: h.quota, clock: { now: () => new Date(NOW) },
        drafts: h.drafts, links: h.links as NonNullable<InboxLinksPluginDependencies['fiscal']['parts']['links']>, issuer: async () => null },
      ownOnly: async (request) => (await request.server.access.forRequest(request)).isOwner !== true,
    },
    installmentParty: async (_scope, id) => (id === PARCELA ? h.cliente.id : null), titles: async () => [],
  };
  const context = await buildTestApp({}, { ...accessTestMemberData(), inboxLinks: deps } as Parameters<typeof buildTestApp>[1]);
  // Funciona antes e depois da junção (app.ts e helpers/app.ts).
  if (!context.app.hasRoute({ method: 'GET', url: BASE })) await registerInboxLinksRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => current ?? preset(request.actor?.id as AccessTestMember));
  // O app de teste não tem assinatura; a recusa (402) tem teste próprio.
  vi.spyOn(context.app.billing.licenses, 'validateLicense').mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof context.app.billing.licenses.validateLicense>>);
  fixtures.push(() => context.close());
  const send = async (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown, key: string | null = KEY) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${await accessTestToken(actor)}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(payload === undefined ? {} : { payload: payload as object }),
  });
  const panel = async (actor: AccessTestMember = 'dono-1') => data(await send(actor, 'GET', `${BASE}/${CONVERSATION}/panel`));
  const act = async (name: string, payload: unknown, actor: AccessTestMember = 'dono-1') => send(actor, 'POST', `${BASE}/${CONVERSATION}/actions/${name}`, payload, (await panel(actor)).actions[name]?.key ?? KEY);
  return { useAccess: (next: EffectiveAccess) => { current = next; }, h, app: context.app, store, charges, pages, times, send, panel, act, items: [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 4990 }], context };
}
const target = (path: string, id = CONVERSATION) => path.replace(':id', path.includes('/queues/') ? QUEUE : id);

describe('F7-B2: rotas da conversa ao negócio', () => {
  it('o fragmento cobre exatamente as rotas registradas', async () => {
    const { app } = await montar();
    const routes = Object.keys(inboxLinksRouteAccess.routes);
    expect(routes).toHaveLength(16); // FIX-F7-W2C: +1 (GET /api/inbox/v2/attendants).
    for (const route of routes) {
      const [method, url] = route.split(' ') as [HttpMethod, string];
      expect(app.hasRoute({ method, url }), route).toBe(true);
    }
  });

  it('sem sessão → 401; sem a ação → 403 antes do corpo, da chave e da existência', async () => {
    const empty = await montar(EMPTY_ACCESS);
    for (const route of Object.keys(inboxLinksRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      expect((await empty.app.inject({ method, url: target(path, FOREIGN) })).statusCode, route).toBe(401);
      const response = await empty.send('dono-1', method, target(path, FOREIGN), method === 'GET' ? undefined : { lixo: true }, null);
      expect([response.statusCode, errorCode(response.body)], route).toEqual([403, 'ACCESS_ACTION_DENIED']);
    }
  });

  it('cada ação exige a fonte E o atendimento: tirar um dos dois → 403, com corpo inválido', async () => {
    // Um app para as 16 rotas: as leituras não gravam e o corpo inválido barra as escritas, então nada sobra de um pedido para o outro. Só o acesso muda.
    const t = await montar(EMPTY_ACCESS);
    for (const [route, decision] of Object.entries(inboxLinksRouteAccess.routes)) {
      if (decision.kind !== 'profile') throw new Error(route);
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const parties: Parameters<typeof only> = path.includes('/contact/') ? [['customers', ['view']]] : [];
      const full = decision.checks.map(([resource, action]): Parameters<typeof only>[number] => [resource, [action]]);
      for (let index = 0; index < full.length + parties.length; index += 1) {
        t.useAccess(only(...[...full, ...parties].filter((_grant, at) => at !== index)));
        const response = await t.send('vendedor-1', method, target(path), method === 'GET' ? undefined : { lixo: true }, null);
        expect([response.statusCode, errorCode(response.body)], `${route} sem ${index}`).toEqual([403, 'ACCESS_ACTION_DENIED']);
      }
      t.useAccess(only(...full, ...parties));
      expect((await t.send('vendedor-1', method, target(path), method === 'GET' ? undefined : { lixo: true }, null)).statusCode, route).not.toBe(403);
    }
  });

  it('perfis prontos: atendente não vende nem cobra; financeiro não tem atendimento; leitura não age', async () => {
    const t = await montar();
    for (const [actor, action] of [['atendente-1', 'sale'], ['atendente-1', 'charge'], ['financeiro-1', 'charge'], ['financeiro-1', 'invoice'], ['leitura-1', 'sale'], ['vendedor-1', 'invoice']] as const) {
      expect((await t.send(actor, 'POST', `${BASE}/${CONVERSATION}/actions/${action}`, { lixo: true })).statusCode, `${actor} ${action}`).toBe(403);
    }
    expect((await t.send('vendedor-1', 'POST', `${BASE}/${CONVERSATION}/contact/link`, {})).statusCode).toBe(403);
    expect((await t.send('atendente-1', 'PUT', `/api/inbox/queues/${QUEUE}/response-time`, { minutes: 5 })).statusCode).toBe(403);
  });

  it('conversa de outra empresa → 404 igual ao da inexistente, em toda rota dela', async () => {
    const t = await montar();
    const bodies: Record<string, unknown> = { opportunity: { title: 'X' }, quote: { items: t.items }, sale: { items: t.items }, charge: { installmentId: PARCELA, kind: 'pix' },
      'invoice-preview': { saleId: CONTACT, type: 'nfe' }, invoice: { saleId: CONTACT, type: 'nfe', previewHash: 'a'.repeat(64) }, confirm: { partyId: t.h.cliente.id }, link: { partyId: t.h.cliente.id }, 'chosen-opportunity': { opportunityId: null } };
    for (const route of Object.keys(inboxLinksRouteAccess.routes).filter((item) => item.includes('conversations/:id'))) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const answers = await Promise.all([FOREIGN, CONTACT].map(async (id) => {
        const response = await t.send('dono-1', method, target(path, id), bodies[path.split('/').at(-1)!]);
        return [response.statusCode, errorCode(response.body), JSON.parse(response.body).error.message];
      }));
      expect(answers[0], route).toEqual([404, 'INBOX_CONVERSATION_NOT_FOUND', 'Conversa não encontrada.']);
      expect(answers[1], route).toEqual(answers[0]);
    }
    expect((await t.h.salesRepository.list(COMPANY, {})).total).toBe(0);
  });

  it('jornada pela rota: 201, repetir → 200 com o mesmo id', async () => {
    const t = await montar();
    const { actions } = await t.panel();
    const sale = await t.act('sale', { items: t.items, fiscalOperationRuleId: NFE_RULE });
    expect(sale.statusCode, sale.body).toBe(201);
    expect(data(sale)).toMatchObject({ replayed: false, record: { kind: 'venda', partyId: t.h.cliente.id, totals: { totalCents: 9980 } } });
    const again = await t.send('dono-1', 'POST', `${BASE}/${CONVERSATION}/actions/sale`, { items: t.items, fiscalOperationRuleId: NFE_RULE }, actions.sale.key);
    expect([again.statusCode, data(again).record.id]).toEqual([200, data(sale).record.id]);
    const charge = await t.act('charge', { installmentId: PARCELA, kind: 'pix' });
    expect([charge.statusCode, data(charge).record.amountCents]).toEqual([201, 9980]);
    const body = { saleId: data(sale).record.id, type: 'nfe' };
    const { previewHash } = data(await t.act('invoice-preview', body));
    const invoice = await t.act('invoice', { ...body, previewHash });
    expect(invoice.statusCode, invoice.body).toBe(201);
    expect(data(invoice).record).not.toHaveProperty('issueIdempotencyKeyHash');
    expect((await t.panel()).timeline.links.map((link: { kind: string }) => link.kind)).toEqual(['venda', 'cobranca', 'nota']);
    expect((t.context.auditTrail as InMemoryAuditTrailStore).rows.some((row) => row.action.startsWith('sales.'))).toBe(true);
  });

  it('corpo: cliente, tipo ou chave no corpo, chave ausente ou curta, uuid torto → 400', async () => {
    const t = await montar();
    const url = `${BASE}/${CONVERSATION}/actions/sale`;
    for (const body of [{}, { items: t.items, partyId: t.h.cliente.id }, { items: t.items, kind: 'venda' }, { items: t.items, idempotencyKey: KEY }]) expect((await t.send('dono-1', 'POST', url, body)).statusCode).toBe(400);
    for (const key of [null, 'curta']) expect((await t.send('dono-1', 'POST', url, { items: t.items }, key)).statusCode).toBe(400);
    expect((await t.send('dono-1', 'GET', `${BASE}/x/panel`)).statusCode).toBe(400);
    expect((await t.h.salesRepository.list(COMPANY, {})).total).toBe(0);
  });

  it('sugerido: confirmar libera a venda; recusar desliga; o documento sai mascarado', async () => {
    const t = await montar(undefined, 'sugerido');
    // Outro cadastro com o mesmo telefone: dúvida, que só a pessoa resolve.
    t.store.parties.push({ ...t.store.parties[0]!, id: CONTACT, name: 'Irmão SINTETICO' });
    const before = await t.panel('atendente-1');
    expect(before.contact).toMatchObject({ restricted: false, status: 'ambiguo', party: null });
    expect(before.contact.suggestions).toHaveLength(2);
    expect(JSON.stringify(before)).not.toContain('52998224725');
    const refused = await t.act('sale', { items: t.items });
    expect([refused.statusCode, errorCode(refused.body)]).toEqual([409, 'INBOX_ACTION_NEEDS_CONTACT']);
    const confirmed = await t.send('atendente-1', 'POST', `${BASE}/${CONVERSATION}/contact/confirm`, { partyId: t.h.cliente.id });
    expect([confirmed.statusCode, data(confirmed).contact.partyLinkStatus]).toEqual([200, 'confirmado']);
    expect((await t.act('sale', { items: t.items })).statusCode).toBe(201);
    const off = await t.send('atendente-1', 'POST', `${BASE}/${CONVERSATION}/contact/refuse`);
    expect([off.statusCode, data(off).contact.partyLinkStatus]).toEqual([200, 'recusado']);
    expect((await t.panel()).actions.sale).toEqual({ allowed: false, reason: 'confirmar_cadastro' });
  });

  it('PONTOS-W2: a oportunidade escolhida fica no servidor e o colega a vê no painel; tirar vale para os dois', async () => {
    const t = await montar();
    const url = `${BASE}/${CONVERSATION}/chosen-opportunity`;
    const [first, second] = [data(await t.act('opportunity', { title: 'Plano anual SINTETICO' })).record.id, data(await t.act('opportunity', { title: 'Plano mensal SINTETICO' })).record.id];
    const shown = async (actor: AccessTestMember) => (await t.panel(actor)).opportunities.items.filter((item: { linked: boolean }) => item.linked).map((item: { id: string }) => item.id);
    const chosen = await t.send('dono-1', 'PUT', url, { opportunityId: first });
    expect([chosen.statusCode, data(chosen)]).toEqual([200, { opportunityId: first }]);
    for (const actor of ['dono-1', 'admin-1'] as const) expect(await shown(actor), actor).toEqual([first]);
    expect((await t.panel()).canChooseOpportunity).toBe(true);
    expect((await t.send('admin-1', 'PUT', url, { opportunityId: second })).statusCode).toBe(200);
    expect(await shown('dono-1')).toEqual([second]);
    expect((await t.send('dono-1', 'PUT', url, { opportunityId: null })).statusCode).toBe(200);
    expect(await shown('admin-1')).toEqual([]);
    for (const body of [{}, { opportunityId: 'x' }, { opportunityId: first, partyId: first }]) expect((await t.send('dono-1', 'PUT', url, body)).statusCode).toBe(400);
  });

  it('PONTOS-W2: quem só lê o atendimento vê a oportunidade e o painel diz que não pode trocar', async () => {
    const t = await montar(only(['inbox', ['view']], ['sales', ['view']]));
    expect((await t.panel('leitura-1')).canChooseOpportunity).toBe(false);
  });

  it('quem não vê o cadastro ligado não o desliga', async () => {
    const t = await montar(only(['inbox', ['view', 'edit']], ['customers', ['view'], true]));
    const response = await t.send('atendente-1', 'POST', `${BASE}/${CONVERSATION}/contact/refuse`);
    expect([response.statusCode, errorCode(response.body)]).toEqual([404, 'INBOX_LINK_PARTY_NOT_FOUND']);
    expect(t.store.contacts[0]!.partyLinkStatus).toBe('confirmado');
  });

  it('venda criada: o custo só vai para quem pode ver custo', async () => {
    for (const [access, visible] of [[only(['inbox', ['view']], ['customers', ['view']], ['sales', ['view', 'create']]), false], [undefined, true]] as const) {
      const t = await montar(access);
      const item = await t.h.catalog.transaction((tx) => t.h.catalog.create(tx, COMPANY, { type: 'produto', format: 'simples', name: 'Banco SINTETICO', sku: 'BANCO', unit: 'UN', salePriceCents: 4990, costPriceCents: 3000, fiscal: { ncm: '94036000', origin: 0 } }, 'teste'));
      const sale = await t.act('sale', { items: [{ itemId: item.id, quantity: '1', unitPriceCents: 4990 }] });
      expect(sale.statusCode, sale.body).toBe(201);
      expect('costCents' in data(sale).record.items[0]).toBe(visible);
    }
  });

  it('painel pela sessão: sem unidade ligada não vê venda do caixa de uma loja; "só as suas" vale para as notas', async () => {
    const t = await montar(only(['inbox', ['view']], ['customers', ['view']], ['sales', ['view']], ['fiscal', ['view']]));
    const till = await t.h.sales.create(t.h.salesContext('dono-1'), { kind: 'venda', idempotencyKey: 'caixa-1', partyId: t.h.cliente.id, items: t.items, origin: 'pdv' });
    const manual = await t.h.sales.create(t.h.salesContext('dono-1'), { kind: 'venda', idempotencyKey: 'balcao-1', partyId: t.h.cliente.id, items: t.items, fiscalOperationRuleId: NFE_RULE });
    const body = { type: 'nfe' as const };
    const { previewHash } = await t.h.service.preview(t.h.actor('dono-1'), { kind: 'venda', id: manual.id }, body);
    await t.h.service.issue(t.h.actor('dono-1'), { kind: 'venda', id: manual.id }, { ...body, previewHash, idempotencyKey: 'nota-SINTETICO-0001' });
    t.store.target = async (_tx, _scope, kind, id) => ({ ...COMPANY, kind, id, ownerId: 'dono-1', pdv: kind === 'venda', unitId: kind === 'venda' ? 'loja-1' : null, costCenterIds: [], bankAccountId: null });
    // Ligada à conversa também não aparece para quem é de outra unidade.
    await t.store.insertLink(undefined, COMPANY, { id: LINK, conversationId: CONVERSATION, kind: 'venda', targetId: till.id, idempotencyKey: 'vinculo-caixa-1', createdAt: new Date(NOW), createdBy: 'dono-1', unlinkedAt: null, unlinkedBy: null });
    const panel = await t.panel('vendedor-1');
    expect(JSON.stringify(panel)).not.toContain(till.id);
    expect(panel.sales.items.map((item: { id: string }) => item.id)).toEqual([manual.id]);
    expect(panel.invoices).toEqual({ restricted: false, items: [], hasMore: false });
    vi.spyOn(t.app.access, 'forRequest').mockImplementation(async () => preset('dono-1'));
    const all = await t.panel('dono-1');
    expect([all.sales.items.length, all.invoices.items.length]).toEqual([2, 1]);
  });

  it('sem licença válida: não cria nem muda; o painel continua', async () => {
    const t = await montar();
    vi.spyOn(t.app.billing.licenses, 'validateLicense').mockResolvedValue({ allowed: false } as Awaited<ReturnType<typeof t.app.billing.licenses.validateLicense>>);
    expect((await t.act('sale', { items: t.items })).statusCode).toBe(402);
    expect((await t.send('dono-1', 'POST', `${BASE}/${CONVERSATION}/contact/refuse`)).statusCode).toBe(402);
    expect((await t.send('dono-1', 'GET', `${BASE}/${CONVERSATION}/panel`)).statusCode).toBe(200);
  });

  it('lista: filtros, limite até 100 e "só as suas" pela sessão', async () => {
    const t = await montar();
    expect((await t.send('atendente-1', 'GET', `${BASE}?limit=100&status=open&channel=web_chat&assignee=me&queueId=${QUEUE}`)).statusCode).toBe(200);
    expect(t.pages[0]).toEqual({ limit: 100, filter: { status: 'open', channel: 'web_chat', queueId: QUEUE, assigneeActorId: 'atendente-1' } });
    for (const query of ['limit=101', 'limit=0', 'status=x', 'extra=1']) expect((await t.send('atendente-1', 'GET', `${BASE}?${query}`)).statusCode, query).toBe(400);
    const own = await montar(only(['inbox', ['view'], true]));
    await own.send('vendedor-1', 'GET', `${BASE}?assignee=none`);
    expect(own.pages[0]).toEqual({ limit: 50, ownerId: 'vendedor-1', filter: { assigneeActorId: null } });
  });

  it('tempo de resposta da fila: ler, mudar e tirar; fila inexistente → 404', async () => {
    const t = await montar();
    const url = `/api/inbox/queues/${QUEUE}/response-time`;
    expect(data(await t.send('atendente-1', 'GET', url))).toEqual({ minutes: null });
    for (const minutes of [30, null]) expect(data(await t.send('dono-1', 'PUT', url, { minutes }))).toEqual({ minutes });
    for (const minutes of [0, 10_081, 1.5, '30']) expect((await t.send('dono-1', 'PUT', url, { minutes })).statusCode).toBe(400);
    for (const method of ['GET', 'PUT'] as const) expect((await t.send('dono-1', method, url.replace(QUEUE, CONTACT), method === 'PUT' ? { minutes: 5 } : undefined)).statusCode).toBe(404);
  });
});
