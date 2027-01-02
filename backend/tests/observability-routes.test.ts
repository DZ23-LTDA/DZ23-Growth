import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';

async function token(payload: Partial<JwtClaimsPayload> = {}, subject = 'manager-1'): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    ...payload,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer(issuer).setAudience(audience).setSubject(subject)
    .setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode(secret));
}

async function platformToken(companyId = 'company-1'): Promise<string> {
  return token({ role: 'platform_owner', allowedRoles: ['platform_owner'], allowedCompanyIds: [{ companyId, tenantId: 'tenant_1' }], isPlatformActor: true }, 'platform_owner-1');
}

describe('observability incident routes', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('requires authentication and write permission', async () => {
    // Memória vetorial em porta local que ninguém atende: a leitura da Sofia a consulta, e nada sai da máquina.
    const context = await buildTestApp({ QDRANT_URL: 'http://127.0.0.1:1', QDRANT_INTERNAL_URL: 'http://127.0.0.1:1' });
    // F1-FIX9 item 7: o app de teste não tem banco. A leitura da Sofia consulta o banco por
    // `withTenantScope`; um banco falso que devolve listas vazias deixa a resposta ser a de uma
    // empresa sem dados (200), em vez de um 500 que "não 403" aceitava.
    const emptyQuery: unknown = new Proxy(() => undefined, {
      get: (_target, property) => (property === 'then' ? (resolve: (rows: unknown[]) => void) => resolve([]) : () => emptyQuery),
      apply: () => emptyQuery,
    });
    const withTenantScope = vi.spyOn(context.app.database, 'withTenantScope').mockImplementation(
      async (_scope, work) => (work as (db: unknown) => Promise<unknown>)(emptyQuery),
    );
    const anonymous = await context.app.inject({ method: 'GET', url: '/api/observability/incidents' });
    const anonymousSofia = await context.app.inject({ method: 'GET', url: '/api/observability/sofia' });
    const anonymousEvaluation = await context.app.inject({ method: 'POST', url: '/api/observability/sofia/evaluations', payload: { messageId: 'message-1', score: 1 } });
    const viewer = await token({ role: 'viewer', allowedRoles: ['viewer'] }, 'viewer-1');
    const denied = await context.app.inject({ method: 'POST', url: '/api/observability/incidents', headers: { authorization: `Bearer ${viewer}` }, payload: { service: 'api', severity: 'critical', message: 'down', source: 'manual' } });
    const deniedSofia = await context.app.inject({ method: 'GET', url: '/api/observability/sofia', headers: { authorization: `Bearer ${viewer}` } });
    const deniedEvaluation = await context.app.inject({ method: 'POST', url: '/api/observability/sofia/evaluations', headers: { authorization: `Bearer ${viewer}` }, payload: { messageId: 'message-1', score: 1 } });
    const owner = await token();
    const incidentsAfter = await context.app.inject({ method: 'GET', url: '/api/observability/incidents', headers: { authorization: `Bearer ${owner}` } });
    await context.close();

    expect(anonymous.statusCode).toBe(401);
    expect(anonymousSofia.statusCode).toBe(401);
    expect(anonymousEvaluation.statusCode).toBe(401);

    // As duas rotas de ESCRITA seguem negadas para somente-leitura: é isto que
    // o nome deste teste promete.
    expect(denied.statusCode).toBe(403);
    expect(deniedEvaluation.statusCode).toBe(403);

    // A rota de LEITURA exige `workspace:data:read`, e um papel somente-leitura
    // passa a tê-la desde 2026-08-23 — antes o avaliador RBAC não tinha ramo
    // para `viewer` e negava tudo. Afirmar 403 aqui misturava leitura com
    // escrita; o que importa é que a permissão deixou de ser o bloqueio.
    expect(deniedSofia.statusCode, deniedSofia.body).toBe(200);
    expect(withTenantScope).toHaveBeenCalled();
    // Negado não grava: o incidente recusado não aparece para o dono.
    expect(incidentsAfter.statusCode).toBe(200);
    expect(incidentsAfter.json().data).toEqual([]);
  });

  it('opens, lists, resolves and keeps the canonical envelope', async () => {
    const context = await buildTestApp();
    const bearer = await token();
    const headers = { authorization: `Bearer ${bearer}` };
    const created = await context.app.inject({
      method: 'POST', url: '/api/observability/incidents', headers,
      payload: { service: 'api', severity: 'critical', message: 'Provider unavailable', source: 'manual' },
    });
    const incident = created.json().data;
    const listed = await context.app.inject({ method: 'GET', url: '/api/observability/incidents', headers });
    const resolved = await context.app.inject({ method: 'POST', url: `/api/observability/incidents/${incident.id}/resolve`, headers });
    await context.close();

    expect(created.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({ success: true, data: [expect.objectContaining({ id: incident.id, status: 'open' })] });
    expect(resolved.json()).toMatchObject({ success: true, data: { id: incident.id, status: 'resolved', resolvedAt: expect.any(String) } });
    expect(JSON.stringify(resolved.json())).not.toContain('openedBy');
    expect(JSON.stringify(resolved.json())).not.toContain('tenant_1');
  });

  it('creates, lists, disables and removes a validated integration without returning its secret', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })));
    const context = await buildTestApp();
    const headers = { authorization: `Bearer ${await token()}` };
    const created = await context.app.inject({ method: 'POST', url: '/api/observability/integrations', headers, payload: { provider: 'grafana', label: 'Grafana', endpoint: 'https://grafana.example.com/api/health', apiKey: 'write-only-secret' } });
    const integration = created.json().data;
    const listed = await context.app.inject({ method: 'GET', url: '/api/observability/integrations', headers });
    const disabled = await context.app.inject({ method: 'PATCH', url: `/api/observability/integrations/${integration.id}`, headers, payload: { enabled: false } });
    const removed = await context.app.inject({ method: 'DELETE', url: `/api/observability/integrations/${integration.id}`, headers });
    await context.close();

    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ success: true, data: { credentialConfigured: true, enabled: true, status: 'connected' } });
    expect(listed.json()).toMatchObject({ success: true, data: [expect.objectContaining({ id: integration.id })] });
    expect(disabled.json()).toMatchObject({ success: true, data: { enabled: false } });
    expect(removed.json()).toMatchObject({ success: true, data: { removed: true } });
    expect(JSON.stringify([created.json(), listed.json(), disabled.json()])).not.toContain('write-only-secret');
  });

  it('only lets a platform owner import declared metrics and prevents cross-company reads', async () => {
    const context = await buildTestApp({}, { membershipFallbackData: {
      tenantMemberships: [
        { actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
        { actorId: 'platform_owner-1', tenantId: 'tenant_1', role: 'platform_owner', status: 'active' },
      ],
      companyMemberships: [
        { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-a', role: 'manager', status: 'active' },
        { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-b', role: 'manager', status: 'active' },
        { actorId: 'platform_owner-1', tenantId: 'tenant_1', companyId: 'company-a', role: 'platform_owner', status: 'active' },
      ],
    } });
    const headersA = { authorization: `Bearer ${await token({ allowedCompanyIds: [{ companyId: 'company-a', tenantId: 'tenant_1' }] })}` };
    const headersB = { authorization: `Bearer ${await token({ allowedCompanyIds: [{ companyId: 'company-b', tenantId: 'tenant_1' }] })}` };
    const platformHeaders = { authorization: `Bearer ${await platformToken('company-a')}` };
    const payload = {
      source: 'prometheus', observedAt: new Date(Date.now() - 16 * 60_000).toISOString(),
      services: [{ id: 'api', name: 'API', category: 'integration', status: 'operational', uptime30d: 99.9, latencyMs: 42, lastCheckAt: new Date().toISOString() }],
      queues: [{ id: 'outbound', name: 'Saída', pending: 2, processing: 1, failed: 0, rate: 3.5 }],
      jobs: [{ id: 'job-1', service: 'whatsapp', action: 'send', status: 'success', durationMs: 120, createdAt: new Date().toISOString() }],
    };
    const denied = await context.app.inject({ method: 'POST', url: '/api/observability/metrics?companyId=company-a', headers: headersA, payload });
    const created = await context.app.inject({ method: 'POST', url: '/api/observability/metrics?companyId=company-a', headers: platformHeaders, payload });
    const companyA = await context.app.inject({ method: 'GET', url: '/api/observability/metrics?companyId=company-a', headers: headersA });
    const companyB = await context.app.inject({ method: 'GET', url: '/api/observability/metrics?companyId=company-b', headers: headersB });
    const incidentsAfterEvaluation = await context.app.inject({ method: 'GET', url: '/api/observability/incidents?companyId=company-a', headers: headersA });
    await context.close();

    expect(denied.statusCode).toBe(403);
    expect(created.statusCode).toBe(200);
    expect(companyA.json()).toMatchObject({ success: true, data: {
      source: 'prometheus', provenance: 'platform_admin_import', freshness: 'stale', ageSeconds: expect.any(Number),
      services: [{ id: 'api' }], queues: [{ id: 'outbound' }], jobs: [{ id: 'job-1' }],
      policy: {
        provenance: 'technical_policy', externalNotificationConfigured: false, freshness: 'stale', ageSeconds: expect.any(Number),
        targets: { maxSnapshotAgeSeconds: 900, minServiceAvailability30dPercent: 99.5, maxServiceLatencyMs: 2_000, maxQueueFailedCount: 0 },
        objectives: expect.any(Array),
        signals: [expect.objectContaining({ key: 'telemetry:snapshot:stale', action: { code: 'refresh_metrics_ingestion', description: expect.any(String) } })],
      },
    } });
    expect(companyA.json().data.ageSeconds).toBeGreaterThanOrEqual(960);
    expect(companyB.json()).toMatchObject({ success: true, data: null });
    expect(incidentsAfterEvaluation.json()).toMatchObject({ success: true, data: [] });
    expect(JSON.stringify(companyA.json())).not.toContain('company-a');
    expect(JSON.stringify(companyA.json())).not.toContain('platform_owner-1');
  });
});
