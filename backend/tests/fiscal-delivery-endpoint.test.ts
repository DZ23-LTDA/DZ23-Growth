import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalDeliveryRouteAccess } from '../api/src/access-control/route-inventory/f4-envio-fiscal.js';
import { StaticChannelResolver } from '../api/src/dunning/channels/simulated.channels.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { ACCOUNTANT_EMAIL, CUSTOMER_EMAIL, LINK_SECRET, PUBLIC_BASE_URL, deliveryEnv } from './helpers/fiscal-delivery-fakes.js';
import { SINTETICO_EST } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-G2 pela API, no app de teste sem banco: sessão → empresa → RBAC → perfil (403 ANTES de qualquer leitura) → zod → serviço.
 * Enquanto app.ts não registra o plugin (junção do coordenador), o teste o registra no app de teste.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';
const KEY = (n: number) => `chave-endpoint-sintetica-${String(n).padStart(4, '0')}`;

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

async function buildFixture(options: { empty?: boolean; owners?: Record<string, string> } = {}) {
  const env = await deliveryEnv({ environment: 'producao', scope: SCOPE, ...(options.owners ? { owners: options.owners } : {}) });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalDelivery: {
      backend: env.deliveryBackend, storage: env.storage, channels: new StaticChannelResolver({ email: env.channel }), clock: env.clock, audit,
      linkSecret: LINK_SECRET, publicBaseUrl: PUBLIC_BASE_URL,
    },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { env, app: context.app, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const SYSTEM_AUDIT = async () => undefined;

describe('F4-G2: rotas de envio e exportação', () => {
  it('toda rota do plugin tem decisão no fragmento f4-envio-fiscal e vice-versa', async () => {
    const fixture = await buildFixture();
    const registered = fixture.app.routePolicyInventory
      // F7-B7: /api/developer/webhooks/deliveries* é da entrega de webhooks (F7-B5, fragmento f7-webhooks-saida), não do envio fiscal.
      // JUNCAO-F6-W4: /api/reports/exports* é da exportação de relatórios (F6-D2, fragmento f6-relatorios-exportacoes), não do envio fiscal.
      .filter((route) => route.method !== 'HEAD' && !route.path.startsWith('/api/reports/') && !route.path.startsWith('/api/developer/') && /\/(deliveries|delivery-settings|exports|public\/fiscal\/files|download-selection|public\/fiscal\/selection)/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(fiscalDeliveryRouteAccess.routes).sort());
  });

  it('enviar exige fiscal: editar; configurar o envio automático exige fiscal_setup: aprovar (perfil sem a ação → 403 ACCESS_*)', async () => {
    const fixture = await buildFixture();
    const { document } = await fixture.env.issue();
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const send = await fixture.send(member, 'POST', `/api/fiscal/v2/documents/${UNKNOWN_ID}/deliveries`, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
      if (presetAllows(member, 'fiscal', 'edit')) expect(send.statusCode, member).toBe(404);
      else {
        expect(send.statusCode, member).toBe(403);
        expect(errorCode(send.body), member).toMatch(/^(ACCESS_|AUTH_PERMISSION_DENIED)/u);
      }
      const put = await fixture.send(member, 'PUT', `/api/fiscal/v2/delivery-settings/${SINTETICO_EST}`, { autoSendCustomer: false, autoSendAccountant: false, accountantEmail: null });
      if (presetAllows(member, 'fiscal_setup', 'approve')) expect(put.statusCode, member).toBe(200);
      else expect(put.statusCode, member).toBe(403);
      const get = await fixture.send(member, 'GET', `/api/fiscal/v2/delivery-settings/${SINTETICO_EST}`);
      expect(get.statusCode, member).toBe(presetAllows(member, 'fiscal_setup', 'view') ? 200 : 403);
    }
    expect(document.id).toBeTruthy();
  });

  it('envia ao cliente, 201 e depois 200 com replay; só um e-mail; o e-mail não aparece na resposta, na trilha nem no histórico', async () => {
    const fixture = await buildFixture();
    const { document } = await fixture.env.issue();
    const url = `/api/fiscal/v2/documents/${document.id}/deliveries`;
    const first = await fixture.send('financeiro-1', 'POST', url, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    expect(first.statusCode).toBe(201);
    expect(data(first)).toMatchObject({ replay: false, delivery: { outcome: 'enviado', recipientKind: 'cliente', requestedBy: 'financeiro-1', legallyValid: true } });
    const again = await fixture.send('financeiro-1', 'POST', url, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    expect(again.statusCode).toBe(200);
    expect(data(again).replay).toBe(true);
    expect(fixture.env.channel.attempts).toBe(1);
    const list = await fixture.send('contador-1', 'GET', url);
    expect(list.statusCode).toBe(200);
    expect(data(list).deliveries).toHaveLength(1);
    expect(JSON.stringify([first.body, again.body, list.body, fixture.events])).not.toContain(CUSTOMER_EMAIL);

    const invalid = await fixture.send('financeiro-1', 'POST', url, { to: CUSTOMER_EMAIL, idempotencyKey: 'curta' });
    expect([invalid.statusCode, errorCode(invalid.body)]).toEqual([400, 'FISCAL_DELIVERY_IDEMPOTENCY_INVALID']);
    const extra = await fixture.send('financeiro-1', 'POST', url, { idempotencyKey: KEY(2), anexo: true });
    expect(extra.statusCode).toBe(400);
    const accountantWithTo = await fixture.send('financeiro-1', 'POST', url, { recipient: 'contador', to: CUSTOMER_EMAIL, idempotencyKey: KEY(3) });
    expect(accountantWithTo.statusCode).toBe(400);
  });

  it('contador: sem configuração → 409; configurado pelo dono → 201 ao e-mail da configuração', async () => {
    const fixture = await buildFixture();
    const { document } = await fixture.env.issue();
    const url = `/api/fiscal/v2/documents/${document.id}/deliveries`;
    const missing = await fixture.send('financeiro-1', 'POST', url, { recipient: 'contador', idempotencyKey: KEY(1) });
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([409, 'FISCAL_DELIVERY_ACCOUNTANT_NOT_CONFIGURED']);
    const set = await fixture.send('dono-1', 'PUT', `/api/fiscal/v2/delivery-settings/${SINTETICO_EST}`, { autoSendCustomer: false, autoSendAccountant: true, accountantEmail: ACCOUNTANT_EMAIL });
    expect(set.statusCode).toBe(200);
    expect(data(set).settings).toMatchObject({ autoSendAccountant: true, accountantEmail: ACCOUNTANT_EMAIL });
    expect(JSON.stringify(fixture.events)).not.toContain(ACCOUNTANT_EMAIL);
    const sent = await fixture.send('financeiro-1', 'POST', url, { recipient: 'contador', idempotencyKey: KEY(2) });
    expect(sent.statusCode).toBe(201);
    expect(fixture.env.channel.sent.at(-1)!.to).toBe(ACCOUNTANT_EMAIL);
    const bad = await fixture.send('dono-1', 'PUT', `/api/fiscal/v2/delivery-settings/${SINTETICO_EST}`, { autoSendCustomer: false, autoSendAccountant: true, accountantEmail: null });
    expect([bad.statusCode, errorCode(bad.body)]).toEqual([422, 'FISCAL_DELIVERY_SETTINGS_INVALID']);
  });

  it('link do e-mail: público, 302 para URL curta; adulterado → 404 genérico; sem cache', async () => {
    const fixture = await buildFixture();
    const { document } = await fixture.env.issue();
    await fixture.send('financeiro-1', 'POST', `/api/fiscal/v2/documents/${document.id}/deliveries`, { to: CUSTOMER_EMAIL, idempotencyKey: KEY(1) });
    const token = fixture.env.channel.sent[0]!.body.match(/\/api\/public\/fiscal\/files\?t=([A-Za-z0-9_.-]+)/u)![1]!;
    const opened = await fixture.app.inject({ method: 'GET', url: `/api/public/fiscal/files?t=${token}` });
    expect(opened.statusCode).toBe(302);
    expect(opened.headers.location).toMatch(/^https:\/\/armazenamento\.sintetico\//u);
    expect(String(opened.headers['cache-control'])).toContain('no-store');
    expect(fixture.env.storage.signed.at(-1)!.ttlSeconds).toBe(60);
    const bad = await fixture.app.inject({ method: 'GET', url: `/api/public/fiscal/files?t=${token.slice(0, -3)}abc` });
    expect([bad.statusCode, errorCode(bad.body)]).toEqual([404, 'FISCAL_DELIVERY_LINK_INVALID']);
  });

  it('exportação: pede (fiscal: ver), o worker gera, lista, mostra e dá link curto; TTL > 900 → 400', async () => {
    const fixture = await buildFixture();
    const { document } = await fixture.env.issue();
    const request = await fixture.send('contador-1', 'POST', '/api/fiscal/v2/exports', { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect(request.statusCode).toBe(201);
    const id = data(request).export.id as string;
    expect(data(request).export).toMatchObject({ status: 'pendente', environment: 'producao' });
    const same = await fixture.send('contador-1', 'POST', '/api/fiscal/v2/exports', { establishmentId: SINTETICO_EST, competence: '2026-12' });
    expect([same.statusCode, data(same).replay]).toEqual([200, true]);
    const early = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/exports/${id}/download`);
    expect([early.statusCode, errorCode(early.body)]).toEqual([409, 'FISCAL_EXPORT_NOT_READY']);

    expect(await fixture.env.exporter.runPending(SCOPE, { audit: SYSTEM_AUDIT })).toEqual({ processed: 1, failed: 0, purged: 0 });
    const shown = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/exports/${id}`);
    expect(data(shown).export).toMatchObject({ status: 'pronta', fileCount: 1 });
    expect(data(shown).export).not.toHaveProperty('objectKey');
    expect(data(await fixture.send('contador-1', 'GET', '/api/fiscal/v2/exports')).items).toHaveLength(1);
    const download = await fixture.send('contador-1', 'GET', `/api/fiscal/v2/exports/${id}/download`);
    expect(data(download)).toMatchObject({ expiresInSeconds: 300 });
    expect(data(download).url).toMatch(/^https:\/\/armazenamento\.sintetico\//u);
    expect((await fixture.send('contador-1', 'GET', `/api/fiscal/v2/exports/${id}/download?ttlSeconds=901`)).statusCode).toBe(400);
    expect((await fixture.send('contador-1', 'GET', `/api/fiscal/v2/exports/${UNKNOWN_ID}`)).statusCode).toBe(404);
    expect((await fixture.send('contador-1', 'POST', '/api/fiscal/v2/exports', { establishmentId: SINTETICO_EST, competence: '2026-13' })).statusCode).toBe(422);
    expect(document.id).toBeTruthy();
  });

  it('vendedor "só os seus": nota de outro → 404 no envio e no histórico; exportação do vendedor é só dele', async () => {
    const mineOrigin = '77777777-7777-4777-8777-7777777777a1';
    const theirOrigin = '77777777-7777-4777-8777-7777777777a2';
    const fixture = await buildFixture({ owners: { [mineOrigin]: 'vendedor-1', [theirOrigin]: 'vendedor-2' } });
    const theirs = await fixture.env.issue({}, theirOrigin);
    const history = await fixture.send('vendedor-1', 'GET', `/api/fiscal/v2/documents/${theirs.document.id}/deliveries`);
    expect([history.statusCode, errorCode(history.body)]).toEqual([404, 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND']);
    const mine = await fixture.send('vendedor-1', 'POST', '/api/fiscal/v2/exports', { establishmentId: SINTETICO_EST, competence: '2026-12' });
    const id = data(mine).export.id as string;
    expect(data(mine).export.ownerScoped).toBe(true);
    expect((await fixture.send('contador-1', 'GET', `/api/fiscal/v2/exports/${id}`)).statusCode).toBe(200);
    await fixture.env.exporter.runPending(SCOPE, { audit: SYSTEM_AUDIT });
    expect(data(await fixture.send('vendedor-1', 'GET', `/api/fiscal/v2/exports/${id}`)).export).toMatchObject({ status: 'pronta', fileCount: 0 });
  });

  it('sem perfil (acesso vazio) → 403 antes de qualquer leitura', async () => {
    const fixture = await buildFixture({ empty: true });
    for (const [method, url] of [['GET', `/api/fiscal/v2/exports/${UNKNOWN_ID}`], ['POST', `/api/fiscal/v2/documents/${UNKNOWN_ID}/deliveries`], ['GET', `/api/fiscal/v2/delivery-settings/${SINTETICO_EST}`]] as const) {
      const response = await fixture.send('contador-1', method, url, method === 'POST' ? { idempotencyKey: KEY(1) } : undefined);
      expect([response.statusCode, errorCode(response.body)]).toEqual([403, expect.stringMatching(/^ACCESS_/u)]);
    }
  });
});
