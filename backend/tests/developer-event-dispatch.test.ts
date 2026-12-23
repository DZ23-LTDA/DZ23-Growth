import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryWebhookDeliveryRepository, registeredWebhook } from '../api/src/integration-events/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type * as Undici from 'undici';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

// A saída de verdade é a do undici, com o endereço conferido fixado na conexão: é ela que o teste troca, nunca o fetch global.
const outgoing = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('undici', async (original) => ({ ...await original<typeof Undici>(), fetch: outgoing.fetch }));

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';

async function token(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience(audience).setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode(secret));
}

describe('developer event dispatcher', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('dispatches only matching webhooks from the authenticated company and never exposes the secret', async () => {
    const fetcher = outgoing.fetch.mockImplementation(async () => new Response('{"accepted":true}', { status: 202 }));
    // FIX-F7-W2: quem troca o fetch global (instrumentação, por exemplo) não tira do envio o endereço fixado.
    const globalFetch = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', globalFetch);
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    const records: Array<Record<string, unknown>> = [];
    context.app.workspaceRecords.create = vi.fn(async (input) => {
      const record = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
      records.push(record);
      return record;
    });
    context.app.workspaceRecords.list = vi.fn(async (input) => {
      const items = records.filter((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && (!input.recordTypes?.length || input.recordTypes.includes(String(item.recordType))));
      return { items, total: items.length, page: input.page, pageSize: input.pageSize };
    });
    context.app.workspaceRecords.update = vi.fn(async (input) => {
      const record = records.find((item) => item.id === input.id && item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource);
      if (!record) return undefined;
      Object.assign(record, input.data);
      return record;
    });
    context.app.workspaceRecords.delete = vi.fn(async (input) => {
      const index = records.findIndex((item) => item.id === input.id && item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource);
      if (index < 0) return false;
      records.splice(index, 1);
      return true;
    });
    const headersA = { authorization: `Bearer ${await token()}` };
    const createdA = await context.app.inject({ method: 'POST', url: '/api/developer/webhooks', headers: headersA, payload: { name: 'Webhook A', url: 'https://93.184.216.34/hook-a', events: ['contact.created'], active: true, environment: 'sandbox', retryPolicy: 'none', timeoutMs: 2000, headers: {} } });
    await context.app.workspaceRecords.create({ tenantId: 'tenant-b', companyId: 'company-b', resource: 'modules', actorId: 'manager-b', data: { recordType: 'developer_webhook', name: 'Webhook B', url: 'https://93.184.216.35/hook-b', events: ['contact.created'], active: true, environment: 'sandbox', retryPolicy: 'none', timeoutMs: 2000, headers: {} } });
    expect(createdA.statusCode, createdA.body).toBe(200);
    const oneTimeSecret = createdA.json().data.oneTimeSecret as string;

    const dispatched = await context.app.inject({ method: 'POST', url: '/api/developer/events/dispatch', headers: headersA, payload: { event: 'contact.created', environment: 'sandbox' } });
    const logs = await context.app.inject({ method: 'GET', url: '/api/developer/logs', headers: headersA });
    const cleared = await context.app.inject({ method: 'DELETE', url: '/api/developer/logs', headers: headersA });
    const afterClear = await context.app.inject({ method: 'GET', url: '/api/developer/logs', headers: headersA });
    await context.close();

    expect(dispatched.statusCode, dispatched.body).toBe(200);
    expect(dispatched.json()).toMatchObject({ success: true, data: { matched: 1, deliveries: [expect.objectContaining({ ok: true, status: 202, attempts: 1 })] } });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(globalFetch).not.toHaveBeenCalled();
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual', dispatcher: expect.anything() });
    expect(logs.json()).toMatchObject({ success: true, data: [expect.objectContaining({ type: 'webhook', status: 202, environment: 'sandbox' })] });
    expect(cleared.json()).toMatchObject({ success: true, data: { deleted: 1 } });
    expect(afterClear.json()).toMatchObject({ success: true, data: [] });
    expect(records).toContainEqual(expect.objectContaining({ recordType: 'developer_audit_event', action: 'logs.cleared', status: 1, tenantId: 'tenant_1', companyId: 'company-1' }));
    expect(context.app.workspaceRecords.list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant_1', companyId: 'company-1', recordTypes: ['developer_webhook_delivery'] }));
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/hook-a');
    expect(JSON.stringify(dispatched.json())).not.toContain(oneTimeSecret);
    expect(JSON.stringify(dispatched.json())).not.toContain('tenant_1');
  });
});

/* F7-B5: as rotas do portal com eventos reais: catálogo, acesso de quem cadastra, andamento, reenvio e retomada. Dados SINTETICOS. */
describe('F7-B5: destinos e entregas no portal', () => {
  const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
  const limited = (...resources: Array<EffectiveAccess['grants'][number]['resource']>): EffectiveAccess => ({ profileId: 'p', profileName: 'p', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: resources.map((resource) => ({ resource, actions: ['view', 'edit'], ownOnly: false })) });

  async function setup() {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    const { app } = context;
    const records: Array<Record<string, unknown>> = [];
    const same = (input: { id: string; tenantId: string; companyId: string }) => records.find((item) => item.id === input.id && item.tenantId === input.tenantId && item.companyId === input.companyId);
    app.workspaceRecords.create = vi.fn(async (input) => { const record = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource }; records.push(record); return record; });
    app.workspaceRecords.get = vi.fn(async (input) => same(input));
    app.workspaceRecords.update = vi.fn(async (input) => { const record = same(input); return record && Object.assign(record, input.data); });
    app.workspaceRecords.list = vi.fn(async (input) => { const items = records.filter((item) => !input.recordTypes?.length || input.recordTypes.includes(String(item.recordType))); return { items, total: items.length, page: 1, pageSize: 100 }; });
    const deliveries = app.webhookDeliveries as InMemoryWebhookDeliveryRepository;
    expect(deliveries).toBeInstanceOf(InMemoryWebhookDeliveryRepository);
    const headers = { authorization: `Bearer ${await token()}` };
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) => app.inject({ method, url: `/api/developer/webhooks${url}`, headers, ...(payload ? { payload } : {}) });
    const create = (extra: Record<string, unknown> = {}) => call('POST', '', { name: 'Destino SINTETICO', url: 'https://93.184.216.34/x', events: ['sale.confirmed'], environment: 'production', ...extra });
    /** O destino da memória com uma entrega que esgotou, e pausado. */
    async function exhausted(id: string) {
      const now = new Date();
      deliveries.register(scope, registeredWebhook({ id, createdBy: 'manager-1', createdAt: now, data: { ...same({ ...scope, id }), subscribedAt: {} } })!);
      deliveries.addFact(scope, { sourceKind: 'trilha', sourceId: 'f1', type: 'sale.confirmed', area: 'sales', recordId: 'venda-1', occurredAt: new Date(now.getTime() + 1) });
      const destinations = await deliveries.destinations(scope, now);
      await deliveries.capture(scope, destinations.map((item) => ({ ...item, areas: new Set(['sales'] as const) })));
      let at = now.getTime();
      for (let attempt = 0; attempt < 7; attempt += 1) {
        const claim = await deliveries.claim(scope, new Date(at));
        await deliveries.complete(scope, claim!, { kind: 'falhou', status: 500, code: 'WEBHOOK_RESPONSE_NOT_OK' }, new Date(at));
        at += 86_400_001;
      }
      return (await deliveries.list(scope, {}))[0]!.id;
    }
    return { ...context, app, records, call, create, exhausted };
  }

  it('aceita os eventos novos, guarda desde quando e quem responde, e não devolve segredo nem controle interno', async () => {
    const s = await setup();
    const created = await s.create();
    expect(created.statusCode, created.body).toBe(200);
    const stored = s.records.find((item) => item.recordType === 'developer_webhook')!;
    expect(stored).toMatchObject({ responsibleId: 'manager-1', subscribedAt: { 'sale.confirmed': expect.any(String) } });
    const since = (stored.subscribedAt as Record<string, string>)['sale.confirmed'];
    await s.call('PATCH', `/${String(stored.id)}`, { events: ['sale.confirmed', 'title.paid'] });
    expect(stored.subscribedAt).toMatchObject({ 'sale.confirmed': since, 'title.paid': expect.any(String) });
    const listed = await s.call('GET', '');
    await s.close();
    const secret = created.json().data.oneTimeSecret as string;
    expect(JSON.stringify(created.json().data.webhook) + listed.body).not.toMatch(/secretDigest|secretCredential|ciphertext|subscribedAt|responsibleId/u);
    expect(listed.body).not.toContain(secret);
    expect(JSON.stringify(s.records)).not.toContain(secret);
  });

  it('religar recomeça a contagem: o que aconteceu desligado não é enviado', async () => {
    const s = await setup();
    await s.create();
    const stored = s.records.find((item) => item.recordType === 'developer_webhook')!;
    stored.subscribedAt = { 'sale.confirmed': '2020-01-01T00:00:00.000Z' };
    await s.call('POST', `/${String(stored.id)}/toggle`);
    expect(stored).toMatchObject({ active: false, subscribedAt: { 'sale.confirmed': '2020-01-01T00:00:00.000Z' } });
    await s.call('POST', `/${String(stored.id)}/toggle`);
    await s.close();
    expect(Date.parse((stored.subscribedAt as Record<string, string>)['sale.confirmed']!)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('quem não vê a área não cadastra, não acrescenta e não religa o tipo dela', async () => {
    const s = await setup();
    await s.create();
    const stored = s.records.find((item) => item.recordType === 'developer_webhook')!;
    vi.spyOn(s.app.access, 'forRequest').mockResolvedValue(limited('settings', 'customers'));
    const answers = [await s.create({ events: ['contact.created', 'title.paid'] }), await s.call('PATCH', `/${String(stored.id)}`, { url: 'https://93.184.216.35/outro' }), await s.call('PATCH', `/${String(stored.id)}`, { events: ['fiscal_document.authorized'] })];
    const allowed = await s.create({ events: ['contact.created'] });
    await s.close();
    expect(answers.map((answer) => [answer.statusCode, answer.json().error?.code])).toEqual([[403, 'WEBHOOK_EVENT_ACCESS_DENIED'], [403, 'WEBHOOK_EVENT_ACCESS_DENIED'], [403, 'WEBHOOK_EVENT_ACCESS_DENIED']]);
    expect(allowed.statusCode).toBe(200);
    expect(stored.url).toBe('https://93.184.216.34/x');
  });

  it('mostra a pausa, reenvia e retoma; outra empresa ou id desconhecido → 404', async () => {
    const s = await setup();
    await s.create();
    const id = String(s.records.find((item) => item.recordType === 'developer_webhook')!.id);
    const deliveryId = await s.exhausted(id);
    const listed = await s.call('GET', '');
    expect(listed.json().data[0].delivery).toMatchObject({ status: 'pausado', pauseCode: 'WEBHOOK_DESTINATION_FAILING', consecutiveFailures: 7 });
    const failed = await s.call('GET', '/deliveries?state=nao_entregue');
    expect(failed.json().data).toEqual([expect.objectContaining({ id: deliveryId, state: 'nao_entregue', attempts: 7, status: 500, errorCode: 'WEBHOOK_RESPONSE_NOT_OK', recordId: 'venda-1' })]);
    const resent = [await s.call('POST', `/deliveries/${deliveryId}/resend`), await s.call('POST', `/deliveries/${deliveryId}/resend`), await s.call('POST', `/deliveries/${randomUUID()}/resend`)];
    const resumed = [await s.call('POST', `/${id}/resume`), await s.call('POST', `/${id}/resume`), await s.call('POST', `/${randomUUID()}/resume`)];
    await s.close();
    expect(resent.map((answer) => [answer.statusCode, answer.json().error?.code])).toEqual([[200, undefined], [409, 'WEBHOOK_DELIVERY_NOT_RESENDABLE'], [404, 'WEBHOOK_DELIVERY_NOT_FOUND']]);
    expect(resumed.map((answer) => [answer.statusCode, answer.json().error?.code])).toEqual([[200, undefined], [409, 'WEBHOOK_NOT_PAUSED'], [404, 'DEVELOPER_RECORD_NOT_FOUND']]);
  });

  it('sem acesso às configurações: lista vazia e nenhuma mudança', async () => {
    const s = await setup();
    await s.create();
    const id = String(s.records.find((item) => item.recordType === 'developer_webhook')!.id);
    const deliveryId = await s.exhausted(id);
    vi.spyOn(s.app.access, 'forRequest').mockResolvedValue(limited('sales'));
    const answers = [await s.call('GET', '/deliveries'), await s.call('POST', `/deliveries/${deliveryId}/resend`), await s.call('POST', `/${id}/resume`)];
    await s.close();
    expect(answers[0]!.json().data).toEqual([]);
    expect(answers.slice(1).map((answer) => answer.statusCode)).toEqual([403, 403]);
  });
});
