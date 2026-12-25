import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { serviceOrderExecutionRouteAccess } from '../api/src/access-control/route-inventory/f5-os-execucao.js';
import { serviceOrderBillingRouteAccess } from '../api/src/access-control/route-inventory/f5-os-faturamento.js';
import { serviceOrdersRouteAccess } from '../api/src/access-control/route-inventory/f5-ordens-servico.js';
import { registerServiceOrderRoutes } from '../api/src/plugins/service-orders.js';
import { createServiceOrderModule, inMemoryServiceOrderBackend } from '../api/src/service-orders/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { MemoryServiceOrderStorage, base64, serviceOrderContext, syntheticJpeg, syntheticPdf, syntheticPng } from './helpers/service-order-sintetico.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';

/*
 * F5-E1: rotas da ordem de serviço no app de teste sem banco (repositório em memória). Desde a junção da onda 1, o app.ts
 * real registra o plugin (opção `serviceOrders` do app de teste).
 *   sessão (401) → empresa da sessão → RBAC → perfil `service_orders` (403 ACCESS_* ANTES de ler o corpo e de qualquer
 *   leitura) → zod (400, mensagem em português) → serviço ("só os seus" pelo técnico OU vendedor; OS alheia, de outra
 *   empresa ou inexistente → o MESMO 404).
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER_COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const CUSTOMER = '11111111-1111-4111-8111-111111111111';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';
const UNIT_1 = '33333333-3333-4333-8333-333333333331';

const MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'admin-1': { role: 'manager', preset: 'administrador' },
  'financeiro-1': { role: 'financial', preset: 'financeiro' },
  'vendedor-1': { role: 'sales', preset: 'vendedor' },
  'vendedor-2': { role: 'sales', preset: 'vendedor' },
  'tecnico-1': { role: 'operator', preset: 'tecnico' },
  'tecnico-2': { role: 'operator', preset: 'tecnico' },
  'atendente-1': { role: 'operator', preset: 'atendente' },
  'comprador-1': { role: 'operator', preset: 'comprador' },
  'leitura-1': { role: 'viewer', preset: 'somente_leitura' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof MEMBERS;
const MEMBER_IDS = Object.keys(MEMBERS) as Member[];

function memberData() {
  return {
    usersFallbackData: {
      users: MEMBER_IDS.map((id) => ({
        id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: MEMBERS[id].role, status: 'active' as const })),
    },
  };
}

function preset(member: Member): EffectiveAccess {
  const profile = PRESET_PROFILES[MEMBERS[member].preset];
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

async function buildFixture(options: { empty?: boolean } = {}) {
  const clock = { now: () => new Date('2026-12-13T12:00:00.000Z') };
  const backend = inMemoryServiceOrderBackend();
  for (const scope of [SCOPE, OTHER_COMPANY]) {
    backend.repository.addParty(scope, CUSTOMER);
    backend.repository.addBusinessUnit(scope, UNIT_1);
    // FIX-F5-O1: técnico e vendedor precisam ser membros ativos da empresa.
    for (const member of MEMBER_IDS) backend.repository.addMember(scope, member);
  }
  const storage = new MemoryServiceOrderStorage();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  // Junção F5 onda 1: o app.ts real registra o plugin; o teste só troca backend, armazenamento, relógio e trilha.
  const context = await buildTestApp({}, { ...memberData(), serviceOrders: { backend, storage, clock, audit } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as Member);
  });
  fixtures.push({ close: () => context.close() });
  const module = createServiceOrderModule({ backend, storage, clock });
  const send = async (actor: Member, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${await accessTestToken(actor)}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  const openDirect = async (input: { technicianMemberId?: string | null; vendorMemberId?: string | null; businessUnitId?: string | null }, key: string, scope = SCOPE) =>
    (await module.orders.open(serviceOrderContext(scope, 'dono-1'), { customerPartyId: CUSTOMER, reportedIssue: 'Defeito SINTETICO', ...input }, key)).order;
  return { app: context.app, backend, storage, events, send, module, openDirect };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const fill = (path: string) => path.replace(':attachmentId', UNKNOWN).replace(':id', UNKNOWN);

describe('F5-E1: rotas da ordem de serviço', () => {
  it('toda rota do plugin tem decisão no fragmento f5-ordens-servico e vice-versa', async () => {
    const fixture = await buildFixture();
    // F5-E3: as rotas da execução (`/api/service-orders/:id/{schedule,parts,labor}…`) são do fragmento f5-os-execucao.
    // F5-E4 (junção O6): as do faturamento (`/api/service-orders/:id/billing…`) são do fragmento f5-os-faturamento.
    const execution = new Set([...Object.keys(serviceOrderExecutionRouteAccess.routes), ...Object.keys(serviceOrderBillingRouteAccess.routes)]);
    const registered = fixture.app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/service-orders') && !execution.has(`${route.method} ${route.path}`))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(serviceOrdersRouteAccess.routes).sort());
    // FIX-O7 (P-b): +1, GET /api/service-orders/technicians (técnicos da empresa para o formulário da OS).
    // FIX-O11C: +1, PATCH /api/service-orders/checklist-templates/:id (editar, reordenar, desativar o modelo de checklist).
    expect(registered).toHaveLength(19);
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido, id inexistente: sempre 403)', async () => {
    const fixture = await buildFixture({ empty: true });
    for (const route of Object.keys(serviceOrdersRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', string];
      const response = await fixture.send('admin-1', method, fill(path), method === 'GET' || method === 'DELETE' ? undefined : { lixo: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
    expect(fixture.storage.objects.size).toBe(0);
  });

  it('cada perfil pronto só faz o que o A1 deu: técnico não abre nem cancela; atendente vê e (FIX-PEND-89) edita, sem abrir nem cancelar; financeiro não executa', async () => {
    const fixture = await buildFixture();
    const order = await fixture.openDirect({ technicianMemberId: 'tecnico-1' }, 'chave-rota-matriz-sintetico');
    const expectations: Array<[Member, 'GET' | 'POST' | 'PATCH' | 'PUT', string, unknown, number]> = [
      ['tecnico-1', 'POST', '/api/service-orders', { lixo: true }, 403],
      ['tecnico-1', 'POST', `/api/service-orders/${order.id}/cancel`, { lixo: true }, 403],
      // FIX-PEND-89: o atendente ganhou o Editar das OS (para agendar): passa do portão e o corpo inválido dá 400; não abre nem cancela.
      ['atendente-1', 'POST', `/api/service-orders/${order.id}/transition`, { lixo: true }, 400],
      ['atendente-1', 'POST', '/api/service-orders', { lixo: true }, 403],
      ['atendente-1', 'POST', `/api/service-orders/${order.id}/cancel`, { lixo: true }, 403],
      ['atendente-1', 'GET', `/api/service-orders/${order.id}`, undefined, 200],
      ['financeiro-1', 'PATCH', `/api/service-orders/${order.id}`, { lixo: true }, 403],
      ['comprador-1', 'GET', '/api/service-orders', undefined, 403],
      ['leitura-1', 'GET', '/api/service-orders', undefined, 200],
      ['vendedor-1', 'PUT', '/api/service-orders/settings', { acceptanceRequired: false }, 403],
      ['tecnico-1', 'POST', '/api/service-orders/checklist-templates', { name: 'x', items: [{ key: 'a', label: 'A', type: 'sim_nao' }] }, 403],
    ];
    for (const [member, method, url, payload, status] of expectations) {
      const response = await fixture.send(member, method, url, payload);
      expect(response.statusCode, `${member} ${method} ${url}`).toBe(status);
    }
  });

  it('abre, edita, executa, fotografa, aceita pelo HTTP; totais vêm do servidor', async () => {
    const fixture = await buildFixture();
    const created = await fixture.send('vendedor-1', 'POST', '/api/service-orders', {
      idempotencyKey: 'chave-http-abrir-0001-sintetico', customerPartyId: CUSTOMER, technicianMemberId: 'tecnico-1',
      reportedIssue: 'Não liga SINTETICO', items: [{ kind: 'servico', description: 'Diagnóstico', qtyMilli: 1500, unitPriceCents: 3333 }],
    });
    expect(created.statusCode).toBe(201);
    const order = data(created).order;
    expect(order).toMatchObject({ number: 'OS-000001', vendorMemberId: 'vendedor-1', totalCents: 5000, status: 'aberta' });
    const replay = await fixture.send('vendedor-1', 'POST', '/api/service-orders', {
      idempotencyKey: 'chave-http-abrir-0001-sintetico', customerPartyId: CUSTOMER, technicianMemberId: 'tecnico-1',
      reportedIssue: 'Não liga SINTETICO', items: [{ kind: 'servico', description: 'Diagnóstico', qtyMilli: 1500, unitPriceCents: 3333 }],
    });
    expect([replay.statusCode, data(replay).replayed, data(replay).order.id]).toEqual([200, true, order.id]);

    const patched = await fixture.send('tecnico-1', 'PATCH', `/api/service-orders/${order.id}`, { expectedVersion: 1, diagnosis: 'Fonte SINTETICO' });
    expect([patched.statusCode, data(patched).order.version]).toEqual([200, 2]);
    const stale = await fixture.send('tecnico-1', 'PATCH', `/api/service-orders/${order.id}`, { expectedVersion: 1, diagnosis: 'Atrasada' });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'SERVICE_ORDER_CONCURRENT_UPDATE']);

    const photo = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/photos`, { mimeType: 'image/jpeg', filename: 'painel.jpg', contentBase64: base64(syntheticJpeg()) });
    expect(photo.statusCode).toBe(201);
    const fakePhoto = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/photos`, { mimeType: 'image/jpeg', filename: 'foto.jpg', contentBase64: base64(syntheticPdf()) });
    expect([fakePhoto.statusCode, errorCode(fakePhoto.body)]).toEqual([422, 'SERVICE_ORDER_PHOTO_INVALID']);
    const link = await fixture.send('tecnico-1', 'GET', `/api/service-orders/${order.id}/attachments/${data(photo).photo.id}/download`);
    expect([link.statusCode, data(link).expiresInSeconds]).toEqual([200, 300]);

    for (const to of ['em_execucao', 'aguardando_aceite']) {
      const moved = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/transition`, { to });
      expect(moved.statusCode, to).toBe(200);
    }
    const forbiddenTarget = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/transition`, { to: 'faturada' });
    expect([forbiddenTarget.statusCode, errorCode(forbiddenTarget.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect(JSON.parse(forbiddenTarget.body).error.message).toMatch(/pedido/iu);

    const preview = data(await fixture.send('tecnico-1', 'GET', `/api/service-orders/${order.id}/acceptance-preview`));
    const accepted = await fixture.send('tecnico-1', 'POST', `/api/service-orders/${order.id}/acceptance`, {
      signerName: 'Cliente SINTETICO', signaturePngBase64: base64(syntheticPng()), contentSha256: preview.contentSha256,
    });
    expect(accepted.statusCode).toBe(200);
    expect(data(accepted).order).toMatchObject({ status: 'concluida', acceptance: { kind: 'assinatura', contentSha256: preview.contentSha256 } });
    expect(fixture.events.map((event) => event.action)).toEqual(expect.arrayContaining(['service_orders.opened', 'service_orders.accepted']));
    expect(JSON.stringify(fixture.events)).not.toContain('Cliente SINTETICO');

    const history = data(await fixture.send('vendedor-1', 'GET', `/api/service-orders/${order.id}/events`));
    expect(history.events.map((event: { kind: string }) => event.kind)).toEqual(['aberta', 'atualizada', 'foto_incluida', 'transicao', 'transicao', 'aceite']);
  });

  it('técnico só vê e mexe nas próprias OS; OS alheia, de outra empresa e inexistente dão o MESMO 404', async () => {
    const fixture = await buildFixture();
    const mine = await fixture.openDirect({ technicianMemberId: 'tecnico-1', vendorMemberId: 'vendedor-1' }, 'chave-rota-minha-sintetico');
    const alheia = await fixture.openDirect({ technicianMemberId: 'tecnico-2', vendorMemberId: 'vendedor-2' }, 'chave-rota-alheia-sintetico');
    const fromOtherCompany = await fixture.openDirect({ technicianMemberId: 'tecnico-1' }, 'chave-rota-outra-empresa-sintetico', OTHER_COMPANY);

    const list = data(await fixture.send('tecnico-1', 'GET', '/api/service-orders'));
    expect(list.orders.map((order: { id: string }) => order.id)).toEqual([mine.id]);
    expect((await fixture.send('tecnico-1', 'GET', `/api/service-orders/${mine.id}`)).statusCode).toBe(200);
    expect((await fixture.send('vendedor-1', 'GET', `/api/service-orders/${mine.id}`)).statusCode).toBe(200);

    const strip = (body: string) => { const parsed = JSON.parse(body); return { status: parsed.success, error: parsed.error }; };
    const reference = await fixture.send('tecnico-1', 'GET', `/api/service-orders/${UNKNOWN}`);
    expect([reference.statusCode, errorCode(reference.body)]).toEqual([404, 'SERVICE_ORDER_NOT_FOUND']);
    for (const [member, id] of [['tecnico-1', alheia.id], ['tecnico-1', fromOtherCompany.id], ['vendedor-1', alheia.id], ['dono-1', fromOtherCompany.id]] as const) {
      const response = await fixture.send(member, 'GET', `/api/service-orders/${id}`);
      expect(response.statusCode, `${member} ${id}`).toBe(404);
      expect(strip(response.body), `${member} ${id}`).toEqual(strip(reference.body));
    }
    // Pessoa que não é técnico nem vendedor da OS (tecnico-1 na OS do tecnico-2): o mesmo 404 para a alheia e a
    // inexistente, também nas escritas. (O vendedor não tem "editar": receberia 403 antes de qualquer leitura.)
    expect((await fixture.send('vendedor-1', 'POST', `/api/service-orders/${alheia.id}/transition`, { to: 'em_execucao' })).statusCode).toBe(403);
    for (const url of [`/api/service-orders/${alheia.id}/transition`, `/api/service-orders/${UNKNOWN}/transition`]) {
      const response = await fixture.send('tecnico-1', 'POST', url, { to: 'em_execucao' });
      expect([response.statusCode, errorCode(response.body)], url).toEqual([404, 'SERVICE_ORDER_NOT_FOUND']);
    }
    const tecnicoWrite = await fixture.send('tecnico-1', 'PATCH', `/api/service-orders/${alheia.id}`, { expectedVersion: 1, diagnosis: 'x' });
    expect(strip(tecnicoWrite.body)).toEqual(strip(reference.body));
  });

  it('corpo inválido → 400 VALIDATION_ERROR com mensagem em português; settings só pelo dono/administrador', async () => {
    const fixture = await buildFixture();
    const invalid = await fixture.send('dono-1', 'POST', '/api/service-orders', { idempotencyKey: 'curta', customerPartyId: 'x' });
    expect([invalid.statusCode, errorCode(invalid.body)]).toEqual([400, 'VALIDATION_ERROR']);
    expect(JSON.parse(invalid.body).error.message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    const settings = await fixture.send('admin-1', 'PUT', '/api/service-orders/settings', { acceptanceRequired: false });
    expect([settings.statusCode, data(settings).settings.acceptanceRequired]).toEqual([200, false]);
    expect(data(await fixture.send('tecnico-1', 'GET', '/api/service-orders/settings')).settings.acceptanceRequired).toBe(false);
    const financeiro = await fixture.send('financeiro-1', 'PUT', '/api/service-orders/settings', { acceptanceRequired: true });
    expect(financeiro.statusCode).toBe(403);
  });

  it('cancelar exige service_orders: excluir (vendedor e técnico não têm) e motivo', async () => {
    const fixture = await buildFixture();
    const order = await fixture.openDirect({ technicianMemberId: 'tecnico-1', vendorMemberId: 'vendedor-1' }, 'chave-rota-cancelar-sintetico');
    expect((await fixture.send('vendedor-1', 'POST', `/api/service-orders/${order.id}/cancel`, { reason: 'x' })).statusCode).toBe(403);
    const noReason = await fixture.send('admin-1', 'POST', `/api/service-orders/${order.id}/cancel`, {});
    expect(noReason.statusCode).toBe(400);
    const cancelled = await fixture.send('admin-1', 'POST', `/api/service-orders/${order.id}/cancel`, { reason: 'Cliente desistiu SINTETICO' });
    expect([cancelled.statusCode, data(cancelled).order.status]).toEqual([200, 'cancelada']);
    const again = await fixture.send('admin-1', 'POST', `/api/service-orders/${order.id}/transition`, { to: 'em_execucao' });
    expect([again.statusCode, errorCode(again.body)]).toEqual([409, 'SERVICE_ORDER_INVALID_TRANSITION']);
  });

  it('FIX-F5-O1 (M1): membro SEM unidade não vê a OS de unidade (lista sem ela; 404 no detalhe, edição, anexo e aceite); o dono vê todas', async () => {
    const fixture = await buildFixture();
    const inUnit = await fixture.openDirect({ technicianMemberId: 'tecnico-1', businessUnitId: UNIT_1 }, 'chave-rota-m1-unidade-sintetico');
    const noUnit = await fixture.openDirect({ technicianMemberId: 'tecnico-1' }, 'chave-rota-m1-sem-unidade-sintetico');
    const photo = await fixture.module.attachments.addPhoto(serviceOrderContext(SCOPE, 'dono-1'), inUnit.id, { mimeType: 'image/jpeg', body: syntheticJpeg('m1') });

    for (const member of ['admin-1', 'tecnico-1'] as const) {
      const list = data(await fixture.send(member, 'GET', '/api/service-orders'));
      expect(list.orders.map((order: { id: string }) => order.id), member).toEqual([noUnit.id]);
      expect(list.total, member).toBe(1);
      const attempts: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, unknown]> = [
        ['GET', `/api/service-orders/${inUnit.id}`, undefined],
        ['PATCH', `/api/service-orders/${inUnit.id}`, { expectedVersion: 2, diagnosis: 'Invasão SINTETICO' }],
        ['GET', `/api/service-orders/${inUnit.id}/events`, undefined],
        ['POST', `/api/service-orders/${inUnit.id}/photos`, { mimeType: 'image/jpeg', contentBase64: base64(syntheticJpeg('m1-outra')) }],
        ['DELETE', `/api/service-orders/${inUnit.id}/photos/${photo.photo.id}`, undefined],
        ['GET', `/api/service-orders/${inUnit.id}/attachments/${photo.photo.id}/download`, undefined],
        ['GET', `/api/service-orders/${inUnit.id}/acceptance-preview`, undefined],
        ['POST', `/api/service-orders/${inUnit.id}/acceptance`, { signerName: 'Cliente SINTETICO', contentSha256: 'a'.repeat(64) }],
        ['POST', `/api/service-orders/${inUnit.id}/transition`, { to: 'em_execucao' }],
      ];
      for (const [method, url, payload] of attempts) {
        const response = await fixture.send(member, method, url, payload);
        expect([response.statusCode, errorCode(response.body)], `${member} ${method} ${url}`).toEqual([404, 'SERVICE_ORDER_NOT_FOUND']);
      }
    }
    // Nada mudou na OS da unidade; o dono (empresa inteira) vê as duas.
    const owner = data(await fixture.send('dono-1', 'GET', '/api/service-orders'));
    expect(owner.orders.map((order: { id: string }) => order.id).sort()).toEqual([inUnit.id, noUnit.id].sort());
    expect(data(await fixture.send('dono-1', 'GET', `/api/service-orders/${inUnit.id}`)).order).toMatchObject({ version: 2, businessUnitId: UNIT_1 });
    // Sem unidade, abrir pedindo a unidade é recusado; sem pedir, a OS nasce sem unidade.
    const denied = await fixture.send('admin-1', 'POST', '/api/service-orders', { idempotencyKey: 'chave-rota-m1-abrir-negada', customerPartyId: CUSTOMER, reportedIssue: 'x', businessUnitId: UNIT_1 });
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, 'SERVICE_ORDER_BUSINESS_UNIT_DENIED']);
    const opened = await fixture.send('admin-1', 'POST', '/api/service-orders', { idempotencyKey: 'chave-rota-m1-abrir-livre', customerPartyId: CUSTOMER, reportedIssue: 'x' });
    expect([opened.statusCode, data(opened).order.businessUnitId]).toEqual([201, null]);
  });

  it('FIX-F5-O1: upload de foto e aceite têm teto de pedidos por minuto (config.rateLimit, padrão de fiscal-certificates)', async () => {
    const app = Fastify();
    const configs = new Map<string, unknown>();
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) configs.set(`${method} ${route.url}`, (route.config as { rateLimit?: unknown } | undefined)?.rateLimit);
    });
    await registerServiceOrderRoutes(app, { backend: inMemoryServiceOrderBackend(), storage: new MemoryServiceOrderStorage(), audit: { record: async () => undefined } });
    await app.ready();
    expect(configs.get('POST /api/service-orders/:id/photos')).toEqual({ max: 30, timeWindow: '1 minute' });
    expect(configs.get('POST /api/service-orders/:id/acceptance')).toEqual({ max: 10, timeWindow: '1 minute' });
    await app.close();
  });

  it('FIX-F5-O1: a OpenAPI de cada operação lista só os erros dela (sem a lista copiada entre todas as rotas)', async () => {
    const app = Fastify();
    const responses = new Map<string, Record<string, { description?: string; properties?: { error?: { properties?: { code?: { enum?: string[] } } } } }>>();
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) responses.set(`${method} ${route.url}`, (route.schema as { response?: never } | undefined)?.response ?? {});
    });
    await registerServiceOrderRoutes(app, { backend: inMemoryServiceOrderBackend(), storage: new MemoryServiceOrderStorage(), audit: { record: async () => undefined } });
    await app.ready();
    await app.close();
    const codes = (route: string, status: number) => responses.get(route)?.[String(status)]?.properties?.error?.properties?.code?.enum ?? null;
    // Rotas sem :id não têm 404; leitura não tem 409/422; a lista não tem 503 de escrita.
    for (const route of ['GET /api/service-orders', 'GET /api/service-orders/settings', 'GET /api/service-orders/checklist-templates']) {
      for (const status of [404, 409, 422]) expect(codes(route, status), `${route} ${status}`).toBeNull();
    }
    expect(codes('GET /api/service-orders/:id', 404)).toEqual(['SERVICE_ORDER_NOT_FOUND']);
    expect(codes('GET /api/service-orders/:id', 409)).toBeNull();
    // Cada escrita com os seus conflitos.
    expect(codes('POST /api/service-orders/:id/acceptance', 409)).toEqual(expect.arrayContaining(['SERVICE_ORDER_ALREADY_ACCEPTED', 'SERVICE_ORDER_CONTENT_CHANGED']));
    expect(codes('POST /api/service-orders/:id/transition', 409)).not.toContain('SERVICE_ORDER_ALREADY_ACCEPTED');
    expect(codes('POST /api/service-orders/:id/transition', 409)).not.toContain('SERVICE_ORDER_PHOTO_LIMIT');
    expect(codes('POST /api/service-orders/:id/photos', 409)).toContain('SERVICE_ORDER_PHOTO_LIMIT');
    expect(codes('DELETE /api/service-orders/:id/photos/:attachmentId', 404)).toEqual(['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_ATTACHMENT_NOT_FOUND']);
    expect(codes('PATCH /api/service-orders/:id', 404)).toEqual(['SERVICE_ORDER_NOT_FOUND']);
    expect(codes('POST /api/service-orders', 422)).toContain('SERVICE_ORDER_MEMBER_NOT_FOUND');
    expect(codes('POST /api/service-orders', 422)).not.toContain('SERVICE_ORDER_PHOTO_INVALID');
    expect(codes('PUT /api/service-orders/:id/checklist', 422)).toEqual(['SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND', 'SERVICE_ORDER_CHECKLIST_ANSWER_INVALID']);
    // FIX-O12D (T-O11-07): o PATCH do modelo tem 404 próprio (id do caminho) e o 422 só de regra, sem "de outra empresa".
    expect(codes('PATCH /api/service-orders/checklist-templates/:id', 404)).toEqual(['SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN']);
    expect(codes('PATCH /api/service-orders/checklist-templates/:id', 422)).toEqual(['SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID']);
    expect(responses.get('PATCH /api/service-orders/checklist-templates/:id')?.['422']?.description).not.toMatch(/outra empresa/u);
    expect(codes('POST /api/service-orders/:id/photos', 503)).toContain('SERVICE_ORDER_STORAGE_UNAVAILABLE');
    expect(codes('PATCH /api/service-orders/:id', 503)).not.toContain('SERVICE_ORDER_STORAGE_UNAVAILABLE');
    // As descrições dizem o que a operação faz de errado, não um texto genérico de todas.
    expect(responses.get('POST /api/service-orders/:id/acceptance')?.['409']?.description).toMatch(/aceite/u);
    expect(responses.get('POST /api/service-orders/:id/photos')?.['409']?.description).toMatch(/foto/u);
  });

  it('checklist pelo HTTP: modelo da empresa e respostas da OS', async () => {
    const fixture = await buildFixture();
    const order = await fixture.openDirect({ technicianMemberId: 'tecnico-1' }, 'chave-rota-checklist-sintetico');
    const template = await fixture.send('admin-1', 'POST', '/api/service-orders/checklist-templates', { name: 'Entrada SINTETICO', items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao' }] });
    expect(template.statusCode).toBe(201);
    const templates = data(await fixture.send('tecnico-1', 'GET', '/api/service-orders/checklist-templates'));
    expect(templates.templates).toHaveLength(1);
    const answered = await fixture.send('tecnico-1', 'PUT', `/api/service-orders/${order.id}/checklist`, { templateId: data(template).template.id, answers: [{ itemKey: 'liga', value: true }] });
    expect([answered.statusCode, data(answered).order.checklist[0].value]).toEqual([200, true]);
  });

  it('FIX-O11C: PATCH do modelo edita, desativa e reativa; "só os seus" recebe 403; corpo fora das regras → 400/422', async () => {
    const fixture = await buildFixture();
    const created = data(await fixture.send('admin-1', 'POST', '/api/service-orders/checklist-templates', { name: 'Entrada SINTETICO', items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao' }] })).template;
    const edited = await fixture.send('admin-1', 'PATCH', `/api/service-orders/checklist-templates/${created.id}`, {
      name: 'Entrada nova SINTETICO', items: [{ key: 'obs', label: 'Observação', type: 'texto', required: true }, { key: 'liga', label: 'Liga?', type: 'sim_nao' }],
    });
    expect(edited.statusCode).toBe(200);
    expect(data(edited).template).toMatchObject({ id: created.id, name: 'Entrada nova SINTETICO', active: true });
    expect(data(edited).template.items.map((item: { key: string; required: boolean }) => [item.key, item.required])).toEqual([['obs', true], ['liga', false]]);
    expect(data(await fixture.send('admin-1', 'PATCH', `/api/service-orders/checklist-templates/${created.id}`, { active: false })).template.active).toBe(false);
    expect(data(await fixture.send('tecnico-1', 'GET', '/api/service-orders/checklist-templates')).templates[0].active).toBe(false);
    expect((await fixture.send('tecnico-1', 'PATCH', `/api/service-orders/checklist-templates/${created.id}`, { active: true })).statusCode).toBe(403);
    expect((await fixture.send('admin-1', 'PATCH', `/api/service-orders/checklist-templates/${created.id}`, { extra: 1 })).statusCode).toBe(400);
    expect((await fixture.send('admin-1', 'PATCH', `/api/service-orders/checklist-templates/${created.id}`, {})).statusCode).toBe(422);
    // FIX-O12D (T-O11-07): modelo do caminho inexistente → 404 com código e mensagem próprios.
    const unknown = await fixture.send('admin-1', 'PATCH', '/api/service-orders/checklist-templates/00000000-0000-4000-8000-000000000000', { active: true });
    expect(unknown.statusCode).toBe(404);
    expect(JSON.parse(unknown.body).error).toMatchObject({ code: 'SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN', message: 'Modelo de checklist não encontrado nesta empresa. Atualize a lista de modelos.' });
  });

  it('FIX-O12D (T-O11-07): modelo de OUTRA empresa no caminho do PATCH responde 404 igual ao inexistente; o PUT do checklist com modelo alheio segue 422', async () => {
    const fixture = await buildFixture();
    const foreign = await fixture.module.checklist.createTemplate(serviceOrderContext(OTHER_COMPANY, 'dono-1'), { name: 'Alheio SINTETICO', items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao' }] });
    const other = await fixture.send('admin-1', 'PATCH', `/api/service-orders/checklist-templates/${foreign.id}`, { active: false });
    const unknown = await fixture.send('admin-1', 'PATCH', '/api/service-orders/checklist-templates/00000000-0000-4000-8000-000000000000', { active: false });
    expect(other.statusCode).toBe(404);
    expect(JSON.parse(other.body).error).toEqual(JSON.parse(unknown.body).error);
    expect(JSON.parse(other.body).error.code).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN');
    // O modelo do CORPO do checklist da OS (de outra empresa) continua 422.
    const order = await fixture.openDirect({ technicianMemberId: 'tecnico-1' }, 'chave-rota-checklist-alheio-sintetico');
    const put = await fixture.send('admin-1', 'PUT', `/api/service-orders/${order.id}/checklist`, { templateId: foreign.id, answers: [{ itemKey: 'liga', value: true }] });
    expect(put.statusCode).toBe(422);
    expect(JSON.parse(put.body).error.code).toBe('SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND');
  });
});

/*
 * FIX-O7 lote A (P-b, servidor): a OS escolhe o técnico pelo NOME (antes, "código do membro" digitado) e o detalhe mostra o nome.
 *   GET /api/service-orders/technicians   ordens de serviço: ver   { items: [{ id, name }] } — membros ativos da empresa, por nome e id;
 *   detalhe da OS: `technicianName` (null sem técnico ou quando o nome não é conhecido).
 * Dado pessoal mínimo: só id e nome (sem e-mail, telefone, documento ou papel). Cadastro de trabalho: visível sem filtro.
 */
describe('FIX-O7 (P-b): técnicos da OS', () => {
  const named = async () => {
    const fixture = await buildFixture();
    fixture.backend.repository.addMember(SCOPE, 'tecnico-1', 'Técnica Ana SINTETICO');
    fixture.backend.repository.addMember(SCOPE, 'tecnico-2', 'Bruno Técnico SINTETICO');
    fixture.backend.repository.addMember(SCOPE, 'admin-1', 'Administradora SINTETICO');
    // Mesma pessoa com outro nome na OUTRA empresa: nunca aparece aqui.
    fixture.backend.repository.addMember(OTHER_COMPANY, 'vendedor-9', 'Pessoa da empresa B SINTETICO');
    return fixture;
  };

  it('lista só os membros ativos desta empresa, por nome e id, só com id e name', async () => {
    const fixture = await named();
    const response = await fixture.send('tecnico-1', 'GET', '/api/service-orders/technicians');
    expect(response.statusCode).toBe(200);
    const items = data(response).items as Array<{ id: string; name: string }>;
    expect(items.every((item) => Object.keys(item).sort().join(',') === 'id,name')).toBe(true);
    expect(items.map((item) => item.name)).toEqual([...items.map((item) => item.name)].sort((a, b) => a.localeCompare(b, 'pt-BR')));
    expect(items.find((item) => item.id === 'tecnico-1')?.name).toBe('Técnica Ana SINTETICO');
    expect(items.find((item) => item.id === 'tecnico-2')?.name).toBe('Bruno Técnico SINTETICO');
    expect(items.map((item) => item.id)).not.toContain('vendedor-9');
    expect(response.body).not.toMatch(/@|email|phone|telefone|document|role/iu);
    expect(fixture.app.routePolicyInventory.some((route) => route.method === 'GET' && route.path === '/api/service-orders/technicians')).toBe(true);
    expect(serviceOrdersRouteAccess.routes['GET /api/service-orders/technicians']).toMatchObject({ kind: 'profile', checks: [['service_orders', 'view']], probe: 'deny' });
  });

  it('sem service_orders: ver → 403 antes de qualquer leitura (consulta inválida também); consulta desconhecida de quem vê → 400', async () => {
    const fixture = await named();
    for (const url of ['/api/service-orders/technicians', '/api/service-orders/technicians?email=1']) {
      const denied = await fixture.send('comprador-1', 'GET', url);
      expect([denied.statusCode, errorCode(denied.body)], url).toEqual([403, 'ACCESS_ACTION_DENIED']);
    }
    const bad = await fixture.send('tecnico-1', 'GET', '/api/service-orders/technicians?email=1');
    expect([bad.statusCode, errorCode(bad.body)]).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('o detalhe da OS traz technicianName (o nome, nunca o id no lugar); sem técnico → null', async () => {
    const fixture = await named();
    const withTech = await fixture.openDirect({ technicianMemberId: 'tecnico-1' }, 'chave-rota-nome-tecnico-sintetico');
    const detail = data(await fixture.send('admin-1', 'GET', `/api/service-orders/${withTech.id}`)).order;
    expect(detail).toMatchObject({ technicianMemberId: 'tecnico-1', technicianName: 'Técnica Ana SINTETICO' });
    const without = await fixture.openDirect({ technicianMemberId: null }, 'chave-rota-sem-tecnico-sintetico');
    expect(data(await fixture.send('admin-1', 'GET', `/api/service-orders/${without.id}`)).order.technicianName).toBeNull();
    // Editar o técnico devolve o nome do novo na mesma resposta.
    const edited = await fixture.send('admin-1', 'PATCH', `/api/service-orders/${withTech.id}`, { expectedVersion: detail.version, technicianMemberId: 'tecnico-2' });
    expect([edited.statusCode, data(edited).order.technicianName]).toEqual([200, 'Bruno Técnico SINTETICO']);
  });
});
