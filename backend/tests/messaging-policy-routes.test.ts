import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { messagingPolicyRouteAccess } from '../api/src/access-control/route-inventory/f7-politica-mensagens.js';
import { InMemoryMessagingPolicyRepository, readMetaTemplate } from '../api/src/messaging-policy/index.js';
import { registerMessagingPolicyRoutes } from '../api/src/plugins/messaging-policy.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { MessagingPolicyPluginDependencies } from '../api/src/plugins/messaging-policy.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/* F7-A3 (REQ-F7-007, 008 e 009): rotas no app de teste, com o repositório em memória. Dados SINTETICOS. */
const COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const CONTACT = '00000000-0000-4000-8000-000000000001';
const COLLEAGUE = '00000000-0000-4000-8000-000000000002';
const FOREIGN = '00000000-0000-4000-8000-000000000003';
const PARTY = '00000000-0000-4000-8000-000000000004';
const PARTY_OTHER = '00000000-0000-4000-8000-000000000005';
const url = (id = CONTACT) => `/api/messaging/contacts/${id}/consents`;
const GRANT = { action: 'concedido', purpose: 'todas', origin: 'presencial', noticeText: 'Aceito receber mensagens da Loja SINTETICA.' };
const data = (response: { body: string }) => JSON.parse(response.body).data;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const only = (grants: EffectiveAccess['grants']): EffectiveAccess => ({ ...EMPTY_ACCESS, grants });

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function montar(access?: EffectiveAccess) {
  const repository = new InMemoryMessagingPolicyRepository();
  const contact = (id: string, phone: string, scope = COMPANY, assignees: string[] = []) => {
    repository.contacts.push({ ...scope, id, channel: 'meta_whatsapp', externalId: phone, phone, partyId: null, mergedIntoId: null, assignees });
    repository.identities.push({ ...scope, contactId: id, kind: 'telefone', value: phone, replaced: false });
  };
  contact(CONTACT, '5511987654321', COMPANY, ['atendente-1']);
  contact(COLLEAGUE, '5511987654322', COMPANY, ['colega']);
  contact(FOREIGN, '5511987654323', { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' });
  for (const [id, ownerId] of [[PARTY, 'atendente-1'], [PARTY_OTHER, 'colega']] as const) {
    repository.parties.push({ ...COMPANY, id, phone: '5511911112222', ownerId, active: true, dunningOptedOut: false, dunningChannels: null });
  }
  const catalog = { fetchAll: vi.fn(async () => [readMetaTemplate({ id: '1', name: 'aviso', language: 'pt_BR', status: 'APPROVED', category: 'UTILITY', components: [{ type: 'BODY', text: 'Oi {{1}}' }] })!]) };
  const deps: MessagingPolicyPluginDependencies = { backend: { repository, transaction: (scope, work) => repository.transaction(scope, work) }, catalog };
  const context = await buildTestApp({}, { ...accessTestMemberData(), messagingPolicy: deps } as Parameters<typeof buildTestApp>[1]);
  // Funciona antes e depois da junção (app.ts e helpers/app.ts).
  if (!context.app.hasRoute({ method: 'GET', url: '/api/messaging/templates' })) await registerMessagingPolicyRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => access ?? preset(request.actor?.id as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, target: string, payload?: unknown) => sendAs(context.app, actor, { method, url: target, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, repository, catalog, send, trail: () => context.auditTrail.rows.filter((row) => row.action.startsWith('messaging.')) };
}

describe('F7-A3: rotas de consentimento e modelos', () => {
  it('o fragmento cobre exatamente as rotas registradas', async () => {
    const { app } = await montar();
    expect(messagingPolicyRouteAccess.name).toBe('f7-politica-mensagens');
    expect(Object.keys(messagingPolicyRouteAccess.routes).sort()).toEqual([
      'GET /api/messaging/contacts/:id/consents', 'GET /api/messaging/parties/:id/consents', 'GET /api/messaging/templates',
      'POST /api/messaging/contacts/:id/consents', 'POST /api/messaging/parties/:id/consents', 'POST /api/messaging/templates/sync',
    ]);
    for (const route of Object.keys(messagingPolicyRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      expect(app.hasRoute({ method, url: path }), route).toBe(true);
    }
  });

  it('sem sessão → 401; perfil sem a ação → 403 antes do corpo e da existência', async () => {
    const vazio = await montar(EMPTY_ACCESS);
    for (const route of Object.keys(messagingPolicyRouteAccess.routes)) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const target = path.replace(':id', FOREIGN);
      expect((await vazio.app.inject({ method, url: target })).statusCode, route).toBe(401);
      const response = await vazio.send('dono-1', method, target, method === 'POST' ? { lixo: true } : undefined);
      expect([response.statusCode, errorCode(response.body)], route).toEqual([403, 'ACCESS_ACTION_DENIED']);
    }
    const { send } = await montar();
    expect((await send('leitura-1', 'POST', url(), { lixo: true })).statusCode).toBe(403);
    expect((await send('atendente-1', 'POST', '/api/messaging/templates/sync', {})).statusCode).toBe(403);
  });

  it('dar, consultar e revogar, com trilha sem dado pessoal', async () => {
    const { send, trail } = await montar();
    const created = await send('atendente-1', 'POST', url(), GRANT);
    expect(created.statusCode, created.body).toBe(201);
    expect(data(created)).toMatchObject({ replayed: false, event: { action: 'concedido', noticeText: GRANT.noticeText, createdBy: 'atendente-1' }, status: { utilidade: { status: 'concedido' } } });
    const removed = await send('atendente-1', 'POST', url(), { action: 'revogado' });
    expect(removed.statusCode, removed.body).toBe(201);
    const view = data(await send('atendente-1', 'GET', url()));
    expect(view).toMatchObject({ status: { utilidade: { status: 'revogado' }, marketing: { status: 'revogado' } }, dunningOptOut: false, window: { open: false, closesAt: null }, hasMore: false });
    expect(view.events.map((event: { action: string }) => event.action)).toEqual(['revogado', 'concedido']);
    expect(trail().map((row) => row.action)).toEqual(['messaging.consent.granted', 'messaging.consent.revoked']);
    expect(JSON.stringify([trail(), view])).not.toContain('5511987654321');
  });

  it('corpo inválido → 400; sem o texto mostrado → 422', async () => {
    const { send, repository } = await montar();
    for (const body of [{}, { action: 'talvez' }, { ...GRANT, purpose: 'tudo' }, { ...GRANT, origin: 'palavra' }, { ...GRANT, extra: 1 }, { ...GRANT, noticeText: 'x'.repeat(2001) }]) {
      expect((await send('atendente-1', 'POST', url(), body)).statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    const missing = await send('atendente-1', 'POST', url(), { ...GRANT, noticeText: undefined });
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([422, 'MESSAGING_CONSENT_NOTICE_REQUIRED']);
    expect(repository.events).toHaveLength(0);
  });

  it('outra empresa, inexistente e id malformado → o mesmo 404', async () => {
    const { send } = await montar();
    for (const id of [FOREIGN, '00000000-0000-4000-8000-0000000000ff', 'nao-e-uuid']) {
      for (const [method, body] of [['GET', undefined], ['POST', GRANT]] as const) {
        const response = await send('dono-1', method, url(id), body);
        expect([response.statusCode, errorCode(response.body)], `${method} ${id}`).toEqual([404, 'MESSAGING_CONTACT_NOT_FOUND']);
      }
    }
  });

  it('"só as suas" em conversas e em clientes: do colega → 404', async () => {
    const { send } = await montar(only([
      { resource: 'inbox', actions: ['view', 'edit'], ownOnly: true }, { resource: 'customers', actions: ['view', 'edit'], ownOnly: true },
    ]));
    expect((await send('atendente-1', 'GET', url())).statusCode).toBe(200);
    expect((await send('atendente-1', 'GET', url(COLLEAGUE))).statusCode).toBe(404);
    expect((await send('atendente-1', 'POST', url(COLLEAGUE), GRANT)).statusCode).toBe(404);
    expect((await send('atendente-1', 'POST', `/api/messaging/parties/${PARTY}/consents`, GRANT)).statusCode).toBe(201);
    expect((await send('atendente-1', 'POST', `/api/messaging/parties/${PARTY_OTHER}/consents`, GRANT)).statusCode).toBe(404);
  });

  it('modelos: sincronizar exige configurações: editar; a lista traz situação e variáveis', async () => {
    const { send, catalog, trail } = await montar();
    expect(data(await send('atendente-1', 'GET', '/api/messaging/templates'))).toEqual({ items: [], lastSyncedAt: null });
    const synced = await send('dono-1', 'POST', '/api/messaging/templates/sync', {});
    expect(synced.statusCode, synced.body).toBe(200);
    expect(data(synced)).toEqual({ total: 1, approved: 1, removed: 0 });
    expect(catalog.fetchAll).toHaveBeenCalledWith(COMPANY);
    const list = data(await send('atendente-1', 'GET', '/api/messaging/templates'));
    expect(list.items).toMatchObject([{ name: 'aviso', language: 'pt_BR', category: 'utilidade', status: 'APPROVED', variables: ['1'], usable: true }]);
    expect(list.lastSyncedAt).not.toBeNull();
    expect(trail().map((row) => row.action)).toEqual(['messaging.templates.synced']);
  });
});
