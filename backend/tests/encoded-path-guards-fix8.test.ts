import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { errorCode } from './helpers/access-members.js';
import { segBilling } from './helpers/billing-stripe-events.js';
import { cobrancaComPlano, cobrancaComPlanoPara } from './helpers/entitlements.js';
import { confirmedToken } from './helpers/identity-confirmation.js';

import { OMNICHANNEL_WORKER_SERVICE_NAME } from '../api/src/omnichannel/outbound-dispatch.service.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F1-FIX8 item 1 (ALTO): o Fastify decodifica o caminho antes de escolher a rota, mas `request.url`
 * continua cru. Um hook que decidia por `request.url.startsWith('/api/developer/')` deixava
 * `/api/%64eveloper/api-keys` cair na rota e pular a guarda: o vendedor criava chave de API.
 *
 * A classe inteira: toda guarda que decide por caminho tem de decidir pela rota que casou
 * (`request.routeOptions.url`), não pelo texto cru. Cada guarda abaixo tem o seu caso codificado.
 */
const tenant = 'tenant_1';
const company = 'company-1';
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

async function token(actorId: string, role: 'manager' | 'viewer' = 'manager', sessionId?: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = {
    tenantId: tenant, role, allowedRoles: [role], allowedCompanyIds: [{ companyId: company, tenantId: tenant }],
    ...(sessionId ? { sessionId } : {}),
  };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode(jwtSecret));
}

/** Variações do mesmo caminho: codificação (maiúscula e minúscula), barra dupla, `/./` e barra final. */
function variants(path: string): string[] {
  const [, first = '', ...rest] = path.split('/'); // '' , 'api', ...
  const second = rest[0] ?? '';
  const tail = rest.slice(1).join('/');
  const encodedFirstLetter = `%${second.charCodeAt(0).toString(16)}${second.slice(1)}`;
  // Codifica de propósito só a PRIMEIRA letra "l" (variante de encoding parcial).
  const firstL = second.indexOf('l');
  const encodeFirstL = (hex: string) => (firstL < 0 ? second : `${second.slice(0, firstL)}${hex}${second.slice(firstL + 1)}`);
  const upperHex = encodeFirstL('%6C');
  const lowerHex = encodeFirstL('%6c');
  const join = (segment: string) => `/${first}/${segment}${tail ? `/${tail}` : ''}`;
  return [
    join(encodedFirstLetter),
    join(upperHex),
    join(lowerHex),
    `/%${first.charCodeAt(0).toString(16).toUpperCase()}${first.slice(1)}/${second}${tail ? `/${tail}` : ''}`,
    `${path}/`,
    `/${path}`,
    `/${first}//${second}${tail ? `/${tail}` : ''}`,
    `/${first}/./${second}${tail ? `/${tail}` : ''}`,
  ];
}

const sellerMembers = {
  'dono-1': 'company_owner',
  'vendedor-1': 'sales',
} as const;

async function developerApp(env: NodeJS.ProcessEnv = {}, options: Pick<NonNullable<Parameters<typeof buildTestApp>[1]>, 'billing' | 'licenseGate'> = {}) {
  const ids = Object.keys(sellerMembers) as Array<keyof typeof sellerMembers>;
  return buildTestApp(env, {
    billing: cobrancaComPlano('business', tenant, company),
    ...options,
    usersFallbackData: {
      users: ids.map((id) => ({
        id, email: `${id}@dz23.com.br`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: sellerMembers[id], status: 'active' as const })),
    },
  });
}

async function routeExists(app: FastifyInstance, method: string, url: string): Promise<boolean> {
  const response = await app.inject({ method: method as 'GET', url });
  return !(response.statusCode === 404 && response.json()?.error?.code === 'ROUTE_NOT_FOUND');
}

describe('F1-FIX8 item 1: guarda da API de desenvolvedor decide pela rota que casou', () => {
  const developerMutations = [
    { url: '/api/developer/api-keys', payload: { name: 'Chave ERP', environment: 'sandbox', permissions: ['contacts:read'] } },
    { url: '/api/developer/webhooks', payload: { name: 'Webhook fora', url: 'https://93.184.216.34/hook', events: ['invoice.paid'], environment: 'sandbox' } },
  ];

  it('o auditor: sem codificação 403, com %64eveloper também 403 (e a chave não é criada)', async () => {
    const context = await developerApp();
    const createKey = vi.spyOn(context.app.developerApiKeys, 'create');
    try {
      const headers = { authorization: `Bearer ${await token('vendedor-1')}` };
      const plain = await context.app.inject({ method: 'POST', url: '/api/developer/api-keys', headers, payload: developerMutations[0]!.payload });
      expect(plain.statusCode, plain.body).toBe(403);
      const encoded = await context.app.inject({ method: 'POST', url: '/api/%64eveloper/api-keys', headers, payload: developerMutations[0]!.payload });
      expect(encoded.statusCode, encoded.body).toBe(403);
      expect(createKey).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it.each(developerMutations)('vendedor recebe 403 em toda variação de $url que chega à rota', async ({ url, payload }) => {
    const context = await developerApp();
    const createKey = vi.spyOn(context.app.developerApiKeys, 'create');
    try {
      const headers = { authorization: `Bearer ${await token('vendedor-1')}` };
      let reached = 0;
      for (const variant of variants(url)) {
        const response = await context.app.inject({ method: 'POST', url: variant, headers, payload });
        if (await routeExists(context.app, 'POST', variant)) {
          reached += 1;
          expect(response.statusCode, `${variant}: ${response.body}`).toBe(403);
        } else {
          expect(response.statusCode, `${variant}: ${response.body}`).toBe(404);
        }
      }
      // As três formas codificadas no segmento e a do primeiro segmento sempre casam a rota.
      expect(reached).toBeGreaterThanOrEqual(4);
      expect(createKey).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it('o dono continua criando a chave pelo caminho codificado (a guarda não bloqueia quem pode)', async () => {
    const context = await developerApp();
    try {
      const create = (accessToken: string) => context.app.inject({
        method: 'POST', url: '/api/%64eveloper/api-keys', headers: { authorization: `Bearer ${accessToken}` }, payload: developerMutations[0]!.payload,
      });
      const plain = await token('dono-1');
      const refused = await create(plain);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.body).toContain('AUTH_STEP_UP_REQUIRED');
      const response = await create(await confirmedToken(context.app, plain));
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      await context.close();
    }
  });

  it('o direito api.public é conferido também pelo caminho codificado (GET)', async () => {
    const context = await developerApp();
    const requireFeature = vi.spyOn(context.app.billing.features, 'requireModuleFeature');
    try {
      const headers = { authorization: `Bearer ${await token('dono-1')}` };
      for (const url of ['/api/developer/api-keys', '/api/%64eveloper/api-keys', '/api/develo%70er/api-keys']) {
        requireFeature.mockClear();
        const response = await context.app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
        expect(requireFeature, url).toHaveBeenCalledWith(expect.objectContaining({ featureKey: 'api.public' }));
      }
    } finally {
      await context.close();
    }
  });

  it('empresa sem o direito api.public é recusada na leitura e na gravação, no caminho limpo e nos codificados', async () => {
    const context = await developerApp({}, { billing: cobrancaComPlanoPara('business', [{ tenantId: tenant, companyId: company }], ['api.public']), licenseGate: 'real' });
    const createKey = vi.spyOn(context.app.developerApiKeys, 'create');
    try {
      const headers = { authorization: `Bearer ${await token('dono-1')}` };
      const { url: path, payload } = developerMutations[0]!;
      for (const url of [path, ...variants(path).filter((item) => item.includes('%'))]) {
        for (const pedido of [{ method: 'GET' as const, url, headers }, { method: 'POST' as const, url, headers, payload }]) {
          const response = await context.app.inject(pedido);
          expect([response.statusCode, errorCode(response.body)], `${pedido.method} ${url}`).toEqual([403, 'BILLING_FEATURE_DISABLED']);
        }
      }
      expect(createKey).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });
});

describe('a assinatura é conferida pela rota que casou, não pelo texto do caminho', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const gravacoes: Array<[string, Record<string, unknown>]> = [
    ['/api/developer/api-keys', { name: 'Chave ERP', environment: 'sandbox', permissions: ['contacts:read'] }],
    [`/api/developer/api-keys/${id}/toggle`, { active: true }], // aqui o corpo decide: ativar exige assinatura
    ['/api/parties', { kind: 'person', name: 'Teste' }],
    ['/api/sales/contracts', {}],
    ['/api/finance/recurrences', {}],
    ['/api/fiscal/v2/documents', {}],
    ['/api/pos/v2/shifts', {}],
    ['/api/billing/paused-generation/confirm', { items: [{ kind: 'contrato', id }] }],
  ];

  it.each([['cancelada', { status: 'canceled' as const }], ['inexistente', { semAssinatura: true }]])('assinatura %s: 402 no POST limpo e nos codificados', async (_nome, situacao) => {
    const context = await developerApp({ RATE_LIMIT_MAX: '1000' }, { billing: segBilling(situacao).billing, licenseGate: 'real' });
    const createKey = vi.spyOn(context.app.developerApiKeys, 'create');
    try {
      const headers = { authorization: `Bearer ${await token('dono-1')}` };
      for (const [path, payload] of gravacoes) {
        const codificados = variants(path).filter((item) => item.includes('%'));
        expect(codificados.length, path).toBeGreaterThanOrEqual(2);
        for (const url of [path, ...codificados]) {
          const response = await context.app.inject({ method: 'POST', url, headers, payload });
          expect([response.statusCode, errorCode(response.body)], `POST ${url}`).toEqual([402, 'BILLING_LICENSE_REQUIRED']);
        }
      }
      expect(createKey).not.toHaveBeenCalled();
      // A leitura continua (DEC-65), também pelos dois caminhos.
      for (const url of ['/api/developer/api-keys', '/api/%64eveloper/api-keys']) {
        expect((await context.app.inject({ method: 'GET', url, headers })).statusCode, `GET ${url}`).toBe(200);
      }
    } finally {
      await context.close();
    }
  });
});

describe('F1-FIX8 item 1: route-policy decide pela rota que casou', () => {
  it('business-units: caminho codificado tem o mesmo resultado do caminho limpo (não cai no deny por engano)', async () => {
    const context = await buildTestApp();
    try {
      const manager = { authorization: `Bearer ${await token('manager-1')}` };
      const viewer = { authorization: `Bearer ${await token('viewer-1', 'viewer')}` };
      const plain = await context.app.inject({ method: 'GET', url: '/api/business-units?companyId=company-1', headers: manager });
      expect(plain.statusCode, plain.body).toBe(200);
      for (const variant of variants('/api/business-units').filter((item) => item.includes('%'))) {
        const response = await context.app.inject({ method: 'GET', url: `${variant}?companyId=company-1`, headers: manager });
        expect(response.statusCode, `${variant}: ${response.body}`).toBe(200);
      }
      // E quem não pode escrever continua barrado pelo caminho codificado.
      const denied = await context.app.inject({
        method: 'POST', url: '/api/business-%75nits', headers: viewer, payload: { companyId: company, code: 'FILIAL', name: 'Filial' },
      });
      expect(denied.statusCode, denied.body).toBe(403);
      // F1-FIX14: criar unidade decide pelo perfil (settings.edit) antes do RBAC; o caminho
      // codificado continua barrado, agora pelo perfil do somente leitura.
      expect(denied.json().error.code).toBe('ACCESS_ACTION_DENIED');
    } finally {
      await context.close();
    }
  });

  it('rotas por unidade (POS): caminho codificado não vira 500 e tem o mesmo resultado do limpo', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    moduleAccess.disable({ tenantId: tenant, companyId: company }, 'pos');
    const context = await buildTestApp({}, { moduleAccess });
    try {
      const headers = { authorization: `Bearer ${await token('manager-1')}` };
      const plain = await context.app.inject({ method: 'GET', url: '/api/pos/sales', headers });
      expect(plain.statusCode, plain.body).toBe(409);
      for (const url of ['/api/%70os/sales', '/api/pos/%73ales', '/%61pi/pos/sales']) {
        const response = await context.app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(plain.statusCode);
      }
      const anonymous = await context.app.inject({ method: 'GET', url: '/api/%70os/sales' });
      expect(anonymous.statusCode, anonymous.body).toBe(401);
    } finally {
      await context.close();
    }
  });
});

describe('F1-FIX8 item 1: autenticação decide pela rota que casou', () => {
  it('rota pública de convite (/api/claims) é reconhecida pelo caminho codificado', async () => {
    const context = await buildTestApp();
    try {
      const headers = { authorization: 'Bearer token-invalido' };
      const plain = await context.app.inject({ method: 'GET', url: '/api/claims/abc/preview', headers });
      // F1-FIX9 item 7: chegou à rota pública (validação do token curto), não parou na autenticação.
      expect(plain.statusCode, plain.body).toBe(400);
      expect(plain.json().error).toMatchObject({ code: 'VALIDATION_ERROR' });
      const encoded = await context.app.inject({ method: 'GET', url: '/api/%63laims/abc/preview', headers });
      expect(encoded.statusCode, encoded.body).toBe(plain.statusCode);
    } finally {
      await context.close();
    }
  });

  it('rota protegida codificada não é tratada como pública: token inválido continua 401', async () => {
    const context = await buildTestApp();
    try {
      const headers = { authorization: 'Bearer token-invalido' };
      for (const url of ['/api/%64eveloper/api-keys', '/api/business-%75nits']) {
        const response = await context.app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(401);
      }
    } finally {
      await context.close();
    }
  });

  it('logout com sessão revogada funciona pelo caminho codificado como pelo limpo', async () => {
    const context = await buildTestApp();
    try {
      vi.spyOn(context.app.sessions, 'validateSession').mockResolvedValue({ valid: false, code: 'SESSION_REVOKED' } as never);
      const headers = { authorization: `Bearer ${await token('manager-1', 'manager', 'sessao-revogada')}` };
      const plain = await context.app.inject({ method: 'POST', url: '/api/auth/logout', headers });
      const encoded = await context.app.inject({ method: 'POST', url: '/api/auth/%6Cogout', headers });
      expect(plain.json()?.error?.code).not.toBe('SESSION_REVOKED');
      expect(encoded.statusCode, encoded.body).toBe(plain.statusCode);
    } finally {
      await context.close();
    }
  });
});

describe('F1-FIX8 item 1: internal-auth e cabeçalho de cache', () => {
  it('token próprio do worker só passa na rota da lista, também pelo caminho codificado', async () => {
    const workerToken = 'dz23-omni-worker-token-3b9f0c2d7e8a4f61a5c2e7d1';
    const context = await buildTestApp({ OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated', OMNICHANNEL_WORKER_SERVICE_TOKEN: workerToken });
    try {
      const headers = { 'x-internal-service-token': workerToken, 'x-internal-service-name': OMNICHANNEL_WORKER_SERVICE_NAME };
      for (const url of ['/api/internal/users/me/context', '/api/%69nternal/users/me/context', '/api/internal/users/%6De/context']) {
        const response = await context.app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(403);
        expect(response.json().error.code).toBe('INTERNAL_SERVICE_ROUTE_NOT_ALLOWED');
      }
    } finally {
      await context.close();
    }
  });

  it('resposta da API pelo caminho codificado também sai com Cache-Control: no-store', async () => {
    const context = await buildTestApp();
    try {
      const plain = await context.app.inject({ method: 'GET', url: '/api/auth/google/config' });
      expect(plain.headers['cache-control']).toBe('no-store');
      for (const url of ['/%61pi/auth/google/config', '/api/%61uth/google/config']) {
        const response = await context.app.inject({ method: 'GET', url });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(plain.statusCode);
        expect(response.headers['cache-control'], url).toBe('no-store');
      }
    } finally {
      await context.close();
    }
  });

  it('limitador: o caminho codificado conta no mesmo balde da rota (não abre cota nova)', async () => {
    const context = await developerApp({ RATE_LIMIT_MAX: '4' });
    try {
      const headers = { authorization: `Bearer ${await token('dono-1')}` };
      const urls = ['/api/developer/api-keys', '/api/%64eveloper/api-keys', '/api/develo%70er/api-keys', '/api/developer/api-keys'];
      for (const url of urls) {
        const response = await context.app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
      }
      for (const url of ['/api/%64eveloper/api-keys', '/api/developer/api-keys']) {
        const response = await context.app.inject({ method: 'GET', url, headers });
        expect(response.statusCode, `${url}: ${response.body}`).toBe(429);
      }
    } finally {
      await context.close();
    }
  });
});
