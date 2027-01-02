import { SignJWT } from 'jose';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

// F3-J3 (passo 2): o teste do "Testar conexão" do Admin Master abria um TLS de verdade com api.deepseek.com:443
// (pego pela barreira de rede, evidencias/F03/J3/63-barreira-rede-tentativas.jsonl). Teste nunca chama a rede real:
// a sonda de saída é trocada por uma resposta "sem sonda" (mesmo contrato de collectProviderEgressFor).
const egressProbe = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../api/src/routes/platform/provider-egress.health.js', async (importOriginal) => {
  const original = await importOriginal<typeof ProviderEgressModule>();
  return {
    ...original,
    collectProviderEgressFor: async (providerId: string) => {
      egressProbe.calls.push(providerId);
      return { status: 'unavailable' as const, checkedAt: new Date(0).toISOString(), probes: [] };
    },
  };
});

import type * as ProviderEgressModule from '../api/src/routes/platform/provider-egress.health.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

const secret = 'placeholder-jwt-secret-at-least-32-chars';
const issuer = 'dz23-auth-test';
const audience = 'dz23-api-test';
const now = Math.floor(Date.now() / 1000);

async function token(payload: Partial<JwtClaimsPayload> = {}, subject = 'platform_owner-1'): Promise<string> {
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'platform_owner',
    allowedRoles: ['platform_owner'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    isPlatformActor: true,
    amr: ['webauthn'],
    auth_time: now,
    ...payload,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt(payload.iat ?? now)
    .setExpirationTime(payload.exp ?? now + 3600)
    .sign(new TextEncoder().encode(secret));
}

/**
 * Uma aplicação, não uma por requisição.
 *
 * Este helper construía um app Fastify inteiro a cada chamada, e o teste dos
 * envelopes canônicos consulta oito rotas — oito aplicações num teste só. O
 * arquivo levava 65 segundos contra um limite de 20 por teste e tombava sempre
 * que a suíte rodava em paralelo, com uma falha que não era do produto.
 *
 * Compartilhar é seguro aqui: todas as chamadas são GET, contra o mesmo
 * ambiente, sobre repositórios em memória que ninguém altera.
 */
let compartilhado: Awaited<ReturnType<typeof buildTestApp>> | undefined;

afterAll(async () => {
  await compartilhado?.close();
  compartilhado = undefined;
});

async function get(url: string, bearer?: string) {
  compartilhado ??= await buildTestApp({
    STRIPE_SECRET_KEY: 'sk_test_configured_not_a_real_secret_value',
    STRIPE_WEBHOOK_SECRET: 'whsec_configured_not_a_real_secret_value',
    STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional_test',
    STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly_test',
    STRIPE_PRICE_PROFESSIONAL_SIX_MONTH: 'price_professional_six_month_test',
    STRIPE_PRICE_PROFESSIONAL_YEARLY: 'price_professional_yearly_test',
    STRIPE_PRODUCT_BUSINESS: 'prod_business_test',
    STRIPE_PRICE_BUSINESS_MONTHLY: 'price_business_monthly_test',
    STRIPE_PRICE_BUSINESS_SIX_MONTH: 'price_business_six_month_test',
    STRIPE_PRICE_BUSINESS_YEARLY: 'price_business_yearly_test',
    DEEPSEEK_API_KEY: 'sk-test-configured-not-a-real-secret-value',
    WHATSAPP_ACCESS_TOKEN: 'EAATestConfiguredNotARealSecretValue',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_BUSINESS_ACCOUNT_ID: '9876543210',
    WHATSAPP_VERIFY_TOKEN: 'verify-token-not-real',
    WHATSAPP_APP_SECRET: 'meta-app-secret-not-real',
    WHATSAPP_API_VERSION: 'v23.0',
    RESEND_API_KEY: 're_configured_not_a_real_secret_value',
    SMTP_FROM: 'DZ23 <no-reply@dz23.com.br>',
  });

  return compartilhado.app.inject({
    method: 'GET',
    url,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
}

async function getWithEnv(url: string, env: Record<string, string>, bearer?: string) {
  const context = await buildTestApp(env);
  const response = await context.app.inject({
    method: 'GET',
    url,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });

  await context.close();
  return response;
}

describe('Platform admin API routes', () => {
  it('requires authentication for platform endpoints', async () => {
    for (const url of ['/api/platform/overview', '/api/platform/ai-memory']) {
      const response = await get(url);
      expect(response.statusCode, url).toBe(401);
      expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });
    }
  });

  it('denies non-platform actors', async () => {
    for (const [role, subject] of [
      ['manager', 'manager-1'],
      ['tenant_admin', 'tenant_admin-1'],
      ['tenant_owner', 'tenant_owner-1'],
    ] as const) {
      const bearer = await token({ role, allowedRoles: [role], isPlatformActor: undefined }, subject);
      for (const url of ['/api/platform/integrations', '/api/platform/ai-memory', '/api/platform/integrations/evolution/instances']) {
        const response = await get(url, bearer);
        expect(response.statusCode, `${role} ${url}`).toBe(403);
        expect(response.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
      }
    }
  });

  it('requires a recent WebAuthn step-up even from the platform owner', async () => {
    const passwordOnlyOwner = await token({ amr: ['password'], auth_time: now });

    const response = await get('/api/platform/overview', passwordOnlyOwner);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_STEP_UP_REQUIRED' });
  });

  it('protects the cross-tenant Evolution inventory from ordinary tenant actors', async () => {
    const manager = await token({ role: 'manager', allowedRoles: ['manager'], isPlatformActor: undefined }, 'manager-1');

    const denied = await get('/api/platform/integrations/evolution/instances', manager);
    const allowed = await get('/api/platform/integrations/evolution/instances', await token());

    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'AUTH_PERMISSION_DENIED' });
    expect(allowed.statusCode).toBe(503);
    expect(allowed.json()).toMatchObject({ code: 'EVOLUTION_API_KEY_REQUIRED' });
  });

  it('returns platform integrations without leaking secret values', async () => {
    const signed = await token();
    const response = await get('/api/platform/integrations', signed);
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: expect.arrayContaining([
        expect.objectContaining({ id: 'stripe', status: 'connected', secret: null }),
        expect.objectContaining({ id: 'meta_whatsapp', status: 'connected', secret: null }),
        expect.objectContaining({ id: 'smtp', status: 'connected', secret: null }),
      ]),
    });
    expect(body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'stripe',
        requirements: expect.arrayContaining([
          expect.objectContaining({ key: 'STRIPE_SECRET_KEY', configured: true, secret: true }),
          expect.objectContaining({ key: 'STRIPE_WEBHOOK_SECRET', configured: true, secret: true }),
          expect.objectContaining({ key: 'STRIPE_PRICE_PROFESSIONAL_MONTHLY', configured: true, secret: false }),
        ]),
      }),
      expect.objectContaining({
        id: 'meta_whatsapp',
        requirements: expect.arrayContaining([
          expect.objectContaining({ key: 'WHATSAPP_ACCESS_TOKEN', configured: true, secret: true }),
          expect.objectContaining({ key: 'WHATSAPP_PHONE_NUMBER_ID', configured: true, secret: false }),
          expect.objectContaining({ key: 'WHATSAPP_APP_SECRET', configured: true, secret: true }),
        ]),
      }),
    ]));
    expect(serialized).not.toContain('sk_test_configured');
    expect(serialized).not.toContain('whsec_configured');
    expect(serialized).not.toContain('EAATestConfigured');
    expect(serialized).not.toContain('verify-token-not-real');
    expect(serialized).not.toContain('meta-app-secret-not-real');
    expect(serialized).not.toContain('re_configured');
    expect(serialized).not.toContain('KEY47c8e1a3b962fd05481a7c2369edb081');
    expect(serialized).not.toContain(signed);
    expect(serialized).not.toContain('authorization');
  });

  it('lists exactly the nine v1 providers plus the platform infrastructure (F0-B5b)', async () => {
    const response = await get('/api/platform/integrations', await token());
    const ids = (response.json().data as Array<{ id: string }>).map((item) => item.id).sort();

    expect(response.statusCode).toBe(200);
    expect(ids).toEqual([
      // provedores da v1 (mesma lista do registro de integrações)
      'deepseek', 'evolution', 'focus_nfe', 'google_workspace', 'meta_whatsapp', 'ollama_cloud', 'resend', 'smtp', 'stripe',
      // infraestrutura da plataforma
      'grafana', 'minio', 'posthog', 'qdrant', 'sentry', 'web_push',
    ].sort());
  });

  it('does not report placeholder env values as connected integrations', async () => {
    const signed = await token();
    const response = await getWithEnv('/api/platform/integrations', {
      STRIPE_SECRET_KEY: 'placeholder-stripe-secret-key',
      STRIPE_WEBHOOK_SECRET: 'placeholder-stripe-webhook-secret',
      DEEPSEEK_API_KEY: 'placeholder-deepseek-api-key',
      WHATSAPP_ACCESS_TOKEN: 'placeholder-whatsapp-access-token',
      WHATSAPP_PHONE_NUMBER_ID: 'placeholder-whatsapp-phone-number-id',
      RESEND_API_KEY: 'placeholder-resend-api-key',
    }, signed);
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'stripe', status: 'not_configured' }),
      expect.objectContaining({ id: 'deepseek', status: 'not_configured' }),
      expect.objectContaining({ id: 'meta_whatsapp', status: 'not_configured' }),
      expect.objectContaining({ id: 'smtp', status: 'not_configured' }),
    ]));
  });

  it('serves the Admin Master endpoints with canonical envelopes', async () => {
    const signed = await token();
    const urls = [
      '/api/platform/overview',
      '/api/platform/tenants',
      '/api/platform/companies',
      '/api/platform/users',
      '/api/platform/webhooks',
      '/api/platform/services',
      '/api/platform/health',
      '/api/platform/audit',
      '/api/platform/logs',
      '/api/platform/feature-flags',
      '/api/platform/billing',
      '/api/platform/security-alerts',
      '/api/platform/settings',
    ];

    for (const url of urls) {
      const response = await get(url, signed);
      const body = response.json();

      expect(response.statusCode, url).toBe(200);
      expect(body).toMatchObject({
        success: true,
        error: null,
        requestId: expect.any(String),
        timestamp: expect.any(String),
      });
    }
  });

  it('declares billing metrics unavailable instead of representing missing aggregation as zero revenue', async () => {
    const response = await get('/api/platform/billing', await token());

    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      metricsAvailable: false,
      source: 'billing-plans-without-subscription-aggregation',
      mrr: 0,
      arr: 0,
      activeSubscriptions: 0,
    });
  });

  it('returns real sanitized runtime health only to platform actors', async () => {
    const signed = await token();
    const response = await get('/api/platform/health', signed);
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body.data).toMatchObject({
      collectedAt: expect.any(String),
      uptimeSeconds: expect.any(Number),
      cpu: { cores: expect.any(Number), loadPercent: expect.any(Number), loadAverage: expect.any(Array) },
      memory: { totalBytes: expect.any(Number), usedBytes: expect.any(Number), usedPercent: expect.any(Number) },
      disk: { totalBytes: expect.any(Number), usedBytes: expect.any(Number), usedPercent: expect.any(Number), status: expect.stringMatching(/^(available|unavailable)$/u) },
      process: { uptimeSeconds: expect.any(Number), residentMemoryBytes: expect.any(Number), heapUsedBytes: expect.any(Number), cpuPercent: expect.any(Number) },
      containers: { status: 'unavailable', reason: expect.any(String) },
      email: { status: expect.stringMatching(/^(ok|not_configured)$/u) },
    });
    expect(serialized).not.toContain(process.cwd());
    expect(serialized).not.toContain('hostname');
    expect(serialized).not.toContain('127.0.0.1');
  });

  it('returns Admin Master action contracts with explicit ok fields', async () => {
    const signed = await token();
    const context = await buildTestApp({
      DEEPSEEK_API_KEY: 'sk-live-configured-platform-admin-contract-value',
    });

    const testResponse = await context.app.inject({
      method: 'POST',
      url: '/api/platform/integrations/deepseek/test',
      headers: { authorization: `Bearer ${signed}` },
    });
    const rotateResponse = await context.app.inject({
      method: 'POST',
      url: '/api/platform/integrations/deepseek/rotate',
      headers: { authorization: `Bearer ${signed}` },
    });
    const retryResponse = await context.app.inject({
      method: 'POST',
      url: '/api/platform/webhooks/meta-whatsapp/retry',
      headers: { authorization: `Bearer ${signed}` },
    });

    await context.close();

    expect(egressProbe.calls).toContain('deepseek');
    expect(testResponse.statusCode).toBe(200);
    expect(testResponse.json().data).toMatchObject({
      id: 'deepseek',
      ok: false,
      latencyMs: expect.any(Number),
      status: 'connected',
      configurationValid: true,
      connectivityVerified: true,
      credentialVerified: false,
      verificationLevel: expect.stringMatching(/^configuration(?:_and_network)?$/u),
    });
    expect(rotateResponse.statusCode).toBe(200);
    expect(rotateResponse.json().data).toMatchObject({
      id: 'deepseek',
      ok: false,
      rotationStarted: false,
      manualRotationRequired: true,
    });
    // Canal não é aviso: só se repete o que está parado, e a resposta nunca finge que repetiu.
    expect(retryResponse.statusCode).toBe(404);
    expect(retryResponse.json().error).toMatchObject({ code: 'PLATFORM_STOPPED_WORK_NOT_FOUND' });
  });

  it('records and reads sanitized secret rotation evidence through the protected platform contract', async () => {
    const actorId = '11111111-1111-4111-8111-111111111111';
    const context = await buildTestApp({
      SECRET_ROTATION_FINGERPRINT_KEY: 'platform-route-rotation-hmac-key-at-least-32-bytes',
      DEEPSEEK_API_KEY: 'server-only-provider-key-never-returned',
    }, {
      membershipFallbackData: {
        tenantMemberships: [{ actorId, tenantId: 'tenant_1', role: 'platform_owner', status: 'active' }],
        companyMemberships: [{ actorId, tenantId: 'tenant_1', companyId: 'company-1', role: 'platform_owner', status: 'active' }],
      },
      usersFallbackData: { users: [{ id: actorId, email: 'rotation-admin@dz23.test', status: 'active', profile: { displayName: 'Rotation Admin' }, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' }] },
    });
    const records: Array<Record<string, unknown>> = [];
    const client = {
      select: () => ({ from: () => ({ where: () => ({
        orderBy: () => ({ limit: () => ({ execute: async () => records }) }),
        limit: () => ({ execute: async () => [] }),
      }) }) }),
      insert: () => ({ values: (record: Record<string, unknown>) => ({ execute: async () => { records.push(record); } }) }),
    };
    const session = await context.sessions.createSession({ userId: actorId, tenantId: 'tenant_1', companyIds: ['company-1'], role: 'platform_owner', expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString() });
    const signed = await token({ sessionId: session.id }, actorId);
    vi.spyOn(context.database, 'getClient').mockReturnValue(client as never);
    const body = {
      rotatedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString(),
      evidenceRef: 'audit://rotation/deepseek-route-test', evidenceSha256: 'a'.repeat(64),
      revocationEvidenceRef: 'audit://revocation/deepseek-route-test', revocationEvidenceSha256: 'b'.repeat(64),
      validationState: 'operator_attested',
      validationEvidenceRef: 'audit://validation/deepseek-route-test', validationEvidenceSha256: 'c'.repeat(64),
    };
    try {
      const post = await context.app.inject({ method: 'POST', url: '/api/platform/security/secret-rotation/ai-providers/attest', headers: { authorization: `Bearer ${signed}` }, payload: body });
      expect(post.statusCode).toBe(200);
      expect(post.json().data).toMatchObject({ scope: 'ai-providers', status: 'operator_attested', actorId, evidenceRef: body.evidenceRef });
      const get = await context.app.inject({ method: 'GET', url: '/api/platform/security/secret-rotation', headers: { authorization: `Bearer ${signed}` } });
      expect(get.statusCode).toBe(200);
      expect(get.json().data.attestations).toEqual(expect.arrayContaining([expect.objectContaining({ scope: 'ai-providers', status: 'operator_attested' })]));
      expect(get.json().data).toMatchObject({
        rotationGateOk: false,
        providerVerification: {
          required: true,
          receiptValidationConfigured: false,
          verifiedScopes: 0,
          operatorAttestedScopes: 1,
        },
      });
      const serialized = JSON.stringify({ post: post.json(), get: get.json() });
      expect(serialized).not.toContain('server-only-provider-key-never-returned');
      expect(serialized).not.toContain('secretFingerprint');
      expect(serialized).not.toContain('evidenceSha256');
    } finally {
      await context.close();
    }
  });

  it('returns tenant-scoped Admin Master companies and users from real services', async () => {
    const signed = await token();
    const [tenantsResponse, companiesResponse, usersResponse] = await Promise.all([
      get('/api/platform/tenants', signed),
      get('/api/platform/companies', signed),
      get('/api/platform/users', signed),
    ]);

    expect(tenantsResponse.statusCode).toBe(200);
    expect(companiesResponse.statusCode).toBe(200);
    expect(usersResponse.statusCode).toBe(200);

    expect(tenantsResponse.json().data).toEqual([
      expect.objectContaining({
        id: 'tenant_1',
        companies: 1,
        users: 8,
        status: 'active',
      }),
    ]);
    expect(companiesResponse.json().data).toEqual([
      expect.objectContaining({
        id: 'company-1',
        tenantId: 'tenant_1',
        name: 'Company One',
        status: 'active',
      }),
    ]);
    expect(usersResponse.json().data).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'platform_owner-1',
        tenantId: 'tenant_1',
        role: 'platform_owner',
        status: 'active',
      }),
    ]));
  });
});

describe('estornos de cobrança desconhecida (REQ-F3-020)', () => {
  const ID = '77777777-7777-4777-8777-777777777777';

  it('só a administração master lista e encerra; o motivo é escrito e sem dado de pessoa; o que não está na lista → 404', async () => {
    const { app, close } = await buildTestApp();
    try {
      const scope = vi.spyOn(app.database, 'withPlatformScope');
      const call = async (method: 'GET' | 'POST', url: string, bearer?: string, payload?: object) => {
        const response = await app.inject({ method, url, ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}), ...(payload ? { payload } : {}) });
        return { status: response.statusCode, body: response.json() as { data?: unknown; error?: { code: string } } };
      };
      const list = '/api/platform/unknown-refunds';
      const end = `${list}/${ID}/close`;
      const owner = await token({ role: 'tenant_owner', allowedRoles: ['tenant_owner'], isPlatformActor: undefined }, 'tenant_owner-1');
      for (const [bearer, status] of [[undefined, 401], [owner, 403]] as const) {
        expect((await call('GET', list, bearer)).status).toBe(status);
        expect((await call('POST', end, bearer, { reason: 'empresa avisada' })).status).toBe(status);
      }
      const master = await token();
      for (const payload of [{}, { reason: 'x' }, { reason: 'falei com ana@exemplo.test' }, { reason: 'empresa avisada', valor: 1 }]) expect((await call('POST', end, master, payload)).status).toBe(400);
      expect((await call('POST', `${list}/x/close`, master, { reason: 'empresa avisada' })).status).toBe(400);
      expect(scope).not.toHaveBeenCalled();

      scope.mockResolvedValueOnce({ rows: [{ id: ID, provider: 'stripe', provider_charge_id: 'pi_1', event_id: 'evt_1', refund_total_cents: '5000', received_at: new Date(0), total: '1' }] } as never);
      expect((await call('GET', list, master)).body.data).toEqual({ total: 1, items: [{ id: ID, provider: 'stripe', providerChargeId: 'pi_1', eventId: 'evt_1', refundTotalCents: 5_000, receivedAt: '1970-01-01T00:00:00.000Z' }] });
      scope.mockResolvedValueOnce({ rows: [{ closed: true }] } as never).mockResolvedValueOnce({ rows: [{ closed: false }] } as never);
      expect(await call('POST', end, master, { reason: 'empresa avisada' })).toMatchObject({ status: 200, body: { data: { id: ID } } });
      expect(await call('POST', end, master, { reason: 'empresa avisada' })).toMatchObject({ status: 404, body: { error: { code: 'UNKNOWN_REFUND_NOT_FOUND' } } });
    } finally { await close(); }
  });
});
