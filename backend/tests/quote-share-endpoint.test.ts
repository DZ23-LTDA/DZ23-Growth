import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { quoteShareRouteAccess } from '../api/src/access-control/route-inventory/f2-orcamento-link.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSalesQuoteShareRoutes } from '../api/src/plugins/sales-quote-share.js';
import { registerSalesRoutes } from '../api/src/plugins/sales.js';
import { InMemoryQuoteShareLinks, SimulatedQuoteEmailSender } from '../api/src/sales/quote-share.service.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C9: rotas do orçamento por link, sem banco (Postgres real em quote-share.integration.test.ts):
 *   - fragmento f2-orcamento-link = exatamente as rotas do plugin; as públicas declaradas como `public`
 *     com motivo, as internas por perfil (`sales.edit`) antes do corpo (perfil vazio: 403 ACCESS_*);
 *   - vendedor "só os seus" não gera link do orçamento de colega (404 como o inexistente);
 *   - fluxo pela API: gerar → abrir sem sessão → aprovar → segunda decisão 409 → converter → 404;
 *   - resposta pública sem custo, observação interna, dono nem ids internos;
 *   - 30 por minuto por IP nas públicas (429 com Retry-After); 20 e-mails por hora por empresa.
 */
const tenant = 'tenant-c9';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const BASE = 'https://app.exemplo.test';

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vendedor2: { id: 'user-vendedor-2', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  atendente: { id: 'user-atendente', companyRole: 'operator', tenantRole: 'operator', preset: 'atendente' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { email?: boolean } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: actor.preset === 'vazio' ? empty : presets[actor.preset] });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore();
  const links = new InMemoryQuoteShareLinks();
  const email = new SimulatedQuoteEmailSender();
  const auditStore = new InMemoryAuditTrailStore();
  const audit = new AuditTrailService({ repository: auditStore, nodeEnv: 'test' });

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000, costPriceCents: 3000,
  }, 'user-dono'));

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSalesRoutes(app, {
    receivables: new RecordingReceivablesPort(scopeA),
    commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(),
    store,
    lookups: { parties, catalog, pricing },
    audit,
    today: () => '2026-12-02',
  });
  await registerSalesQuoteShareRoutes(app, {
    store,
    links,
    parties,
    seller: { seller: async () => ({ name: 'Loja do Teste', city: 'Curitiba', state: 'PR' }) },
    ...(options.email === false ? {} : { email }),
    audit,
    publicBaseUrl: BASE,
    ipHashSecret: 'segredo-de-teste-do-hash-de-ip-com-32-caracteres',
    now: () => new Date('2026-12-02T15:00:00.000Z'),
    today: () => '2026-12-02',
  });
  await app.ready();
  return { app, store, links, email, auditStore, cliente, item };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, ip = '203.0.113.10') {
  const response = await app.inject({
    method,
    url,
    remoteAddress: ip,
    headers: actor ? { 'x-test-actor': actor } : {},
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  return { status: response.statusCode, headers: response.headers, body: (response.body ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-c9-${String(++keySequence).padStart(6, '0')}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Fixture = Awaited<ReturnType<typeof buildFixture>>;

async function quote(f: Fixture, actor = 'vendedor') {
  const response = await call(f.app, actor, 'POST', '/api/sales/documents', {
    kind: 'orcamento',
    idempotencyKey: key(),
    partyId: f.cliente.id,
    validUntil: '2026-12-20',
    items: [{ itemId: f.item.id, quantity: '2' }],
    notes: 'Entrega em 5 dias.',
    internalNotes: 'Margem apertada.',
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { id: string; number: number };
}

async function share(f: Fixture, id: string, actor = 'vendedor') {
  const response = await call(f.app, actor, 'POST', `/api/sales/documents/${id}/share`, {});
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const url = response.body.data.url as string;
  return { url, token: url.slice(`${BASE}/orcamento/`.length), expiresAt: response.body.data.expiresAt as string };
}

describe('F2-C9: acesso', () => {
  it('o fragmento f2-orcamento-link tem decisão para exatamente as rotas do plugin; públicas com motivo, internas por sales.edit', async () => {
    const registered: string[] = [];
    const app = Fastify();
    apps.push(app);
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) if (method !== 'HEAD') registered.push(`${method} ${route.url}`);
    });
    await registerSalesQuoteShareRoutes(app, { store: inMemorySalesStore(), links: new InMemoryQuoteShareLinks(), parties: new InMemoryPartiesRepository(), seller: { seller: async () => ({ name: 'x' }) }, publicBaseUrl: BASE, ipHashSecret: 'x'.repeat(32) });
    await app.ready();
    expect(registered.sort()).toEqual(Object.keys(quoteShareRouteAccess.routes).sort());
    expect(quoteShareRouteAccess.name).toBe('f2-orcamento-link');
    for (const [route, decision] of Object.entries(quoteShareRouteAccess.routes)) {
      if (route.includes('/api/public/')) {
        expect(decision.kind, route).toBe('public');
        if (decision.kind !== 'profile') expect(decision.reason.length).toBeGreaterThan(20);
      } else {
        expect(decision, route).toMatchObject({ kind: 'profile', probe: 'deny', checks: [['sales', 'edit']] });
      }
    }
  });

  it('sem sessão: 401 nas internas; perfil vazio e atendente (só ver): 403 ACCESS_* antes do corpo', async () => {
    const f = await buildFixture();
    const doc = await quote(f);
    expect((await call(f.app, null, 'POST', `/api/sales/documents/${doc.id}/share`, {})).status).toBe(401);
    const problems: string[] = [];
    for (const route of Object.keys(quoteShareRouteAccess.routes).filter((name) => !name.includes('/api/public/'))) {
      const [method, path] = route.split(' ') as ['POST' | 'DELETE', string];
      for (const actor of ['vazio', 'atendente']) {
        const response = await call(f.app, actor, method, path.replace(':id', uuid(9)), method === 'DELETE' ? undefined : { lixo: true });
        if (response.status !== 403 || !response.body.error?.code.startsWith('ACCESS_')) problems.push(`${actor} ${route} → ${response.status} ${response.body.error?.code}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('vendedor "só os seus" não gera, revoga nem envia link do orçamento de colega (404 como o inexistente)', async () => {
    const f = await buildFixture();
    const doc = await quote(f, 'vendedor');
    const shared = await share(f, doc.id);
    for (const [method, path, payload] of [
      ['POST', 'share', {}],
      ['DELETE', 'share', undefined],
      ['POST', 'send-email', { to: 'cliente@exemplo.test', url: shared.url }],
    ] as const) {
      const response = await call(f.app, 'vendedor2', method, `/api/sales/documents/${doc.id}/${path}`, payload);
      expect([response.status, response.body.error?.code], `${method} ${path}`).toEqual([404, 'SALES_DOCUMENT_NOT_FOUND']);
    }
    expect(f.email.outbox).toHaveLength(0);
    expect((await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`)).status).toBe(200);
  });
});

describe('F2-C9: fluxo pela API', () => {
  it('gerar → abrir sem sessão → aprovar → segunda decisão 409 → converter → 404', async () => {
    const f = await buildFixture();
    const doc = await quote(f);
    const shared = await share(f, doc.id);
    expect(shared.expiresAt).toBe('2026-12-21T02:59:59.999Z');
    expect(JSON.stringify(f.links.dump())).not.toContain(shared.token);

    const view = await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body.data.quote).toMatchObject({ number: doc.number, status: 'enviado', notes: 'Entrega em 5 dias.' });
    // FUSO-3: o fuso da empresa vai junto, para a página pública escrever o dia da resposta como a empresa lê.
    expect(view.body.data.timeZone).toBe('America/Sao_Paulo');
    const json = JSON.stringify(view.body);
    for (const forbidden of ['costCents', 'internalNotes', 'Margem apertada', 'ownerId', 'user-vendedor', doc.id, f.item.id, f.cliente.id]) {
      expect(json, forbidden).not.toContain(forbidden);
    }

    const decided = await call(f.app, null, 'POST', `/api/public/quotes/${shared.token}/decision`, { decision: 'aprovado', name: 'Maria Souza' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body.data).toMatchObject({ decision: 'aprovado', status: 'aprovado' });
    expect((await call(f.app, 'vendedor', 'GET', `/api/sales/documents/${doc.id}`)).body.data.status).toBe('aprovado');
    const row = f.auditStore.rows.find((entry) => entry.action === 'sales.quote.public_decision')!;
    expect(row).toMatchObject({ actorKind: 'system', tenantId: tenant, companyId: companyA, recordId: doc.id });
    expect(row.summary).toContain('Maria Souza');

    const second = await call(f.app, null, 'POST', `/api/public/quotes/${shared.token}/decision`, { decision: 'recusado', name: 'Maria Souza' });
    expect([second.status, second.body.error?.code]).toEqual([409, 'QUOTE_ALREADY_DECIDED']);

    const converted = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${doc.id}/convert`, { to: 'venda', idempotencyKey: key() });
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    const gone = await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`);
    expect([gone.status, gone.body.error?.code]).toEqual([404, 'QUOTE_LINK_NOT_FOUND']);
  });

  it('FIX-REV-E: a empresa mudou o orçamento com a página do cliente aberta → 409 QUOTE_CHANGED e nada fica decidido', async () => {
    const f = await buildFixture();
    const doc = await quote(f);
    const shared = await share(f, doc.id);
    const seen = (await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`)).body.data.quote.version as string;
    const { version } = (await call(f.app, 'vendedor', 'GET', `/api/sales/documents/${doc.id}`)).body.data as { version: string };
    const patched = await f.app.inject({ method: 'PATCH', url: `/api/sales/documents/${doc.id}`, headers: { 'x-test-actor': 'vendedor' }, payload: { freightCents: 900, version } });
    expect(patched.statusCode, patched.body).toBe(200);
    const url = `/api/public/quotes/${shared.token}/decision`;
    const stale = await call(f.app, null, 'POST', url, { decision: 'aprovado', name: 'Maria Souza', version: seen });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'QUOTE_CHANGED']);
    expect((await call(f.app, 'vendedor', 'GET', `/api/sales/documents/${doc.id}`)).body.data.status).toBe('enviado');
    const again = (await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`)).body.data.quote.version as string;
    expect((await call(f.app, null, 'POST', url, { decision: 'aprovado', name: 'Maria Souza', version: again })).status).toBe(200);
  });

  it('revogar: o link some (404) e a ação fica na trilha', async () => {
    const f = await buildFixture();
    const doc = await quote(f);
    const shared = await share(f, doc.id);
    const revoked = await call(f.app, 'vendedor', 'DELETE', `/api/sales/documents/${doc.id}/share`);
    expect([revoked.status, revoked.body.data]).toEqual([200, { revoked: 1 }]);
    expect((await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`)).status).toBe(404);
    expect(f.auditStore.rows.map((row) => row.action)).toEqual(expect.arrayContaining(['sales.quote.share', 'sales.quote.share_revoke']));
  });

  it('token mal formado e decisão inválida: 404 e 400 sem revelar nada', async () => {
    const f = await buildFixture();
    const bad = await call(f.app, null, 'GET', '/api/public/quotes/nao-e-token');
    expect([bad.status, bad.body.error?.code]).toEqual([404, 'QUOTE_LINK_NOT_FOUND']);
    const doc = await quote(f);
    const shared = await share(f, doc.id);
    const invalid = await call(f.app, null, 'POST', `/api/public/quotes/${shared.token}/decision`, { decision: 'aprovado' });
    expect([invalid.status, invalid.body.error?.code]).toEqual([400, 'QUOTE_DECISION_INVALID']);
    const extra = await call(f.app, null, 'POST', `/api/public/quotes/${shared.token}/decision`, { decision: 'aprovado', name: 'Ana', status: 'convertido' });
    expect(extra.status).toBe(400);
  });
});

describe('F2-C9: limites', () => {
  it('30 por minuto por IP nas rotas públicas: a 31ª responde 429 QUOTE_LINK_RATE_LIMITED com Retry-After; outro IP segue', async () => {
    const f = await buildFixture();
    const doc = await quote(f);
    const shared = await share(f, doc.id);
    for (let index = 0; index < 30; index += 1) {
      expect((await call(f.app, null, 'GET', `/api/public/quotes/${index % 2 === 0 ? shared.token : 'x'.repeat(43)}`, undefined, '198.51.100.20')).status).not.toBe(429);
    }
    const limited = await call(f.app, null, 'POST', `/api/public/quotes/${shared.token}/decision`, { decision: 'aprovado', name: 'Ana' }, '198.51.100.20');
    expect([limited.status, limited.body.error?.code]).toEqual([429, 'QUOTE_LINK_RATE_LIMITED']);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await call(f.app, null, 'GET', `/api/public/quotes/${shared.token}`, undefined, '198.51.100.21')).status).toBe(200);
  });

  it('e-mail: exige o link ativo; 20 por hora por empresa, o 21º 429; sem porta configurada, 503', async () => {
    const f = await buildFixture();
    const doc = await quote(f);
    const noLink = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${doc.id}/send-email`, { to: 'cliente@exemplo.test', url: `${BASE}/orcamento/${'C'.repeat(43)}` });
    expect([noLink.status, noLink.body.error?.code]).toEqual([409, 'QUOTE_LINK_REQUIRED']);
    const shared = await share(f, doc.id);
    for (let index = 0; index < 20; index += 1) {
      const sent = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${doc.id}/send-email`, { to: `cliente${index}@exemplo.test`, url: shared.url });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    }
    const limited = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${doc.id}/send-email`, { to: 'mais@exemplo.test', url: shared.url });
    expect([limited.status, limited.body.error?.code]).toEqual([429, 'QUOTE_EMAIL_RATE_LIMITED']);
    expect(f.email.outbox).toHaveLength(20);
    expect(f.auditStore.rows.filter((row) => row.action === 'sales.quote.email')).toHaveLength(20);

    const without = await buildFixture({ email: false });
    const other = await quote(without);
    const otherLink = await share(without, other.id);
    const notConfigured = await call(without.app, 'vendedor', 'POST', `/api/sales/documents/${other.id}/send-email`, { to: 'cliente@exemplo.test', url: otherLink.url });
    expect([notConfigured.status, notConfigured.body.error?.code]).toEqual([503, 'QUOTE_EMAIL_NOT_CONFIGURED']);
  });
});
