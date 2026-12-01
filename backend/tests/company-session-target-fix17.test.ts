import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F1-FIX17 item 1 (auditoria DeepSeek do FIX14-16, ALTO): `PATCH /api/companies/:id` e
 * `PATCH /api/companies/:id/settings` decidiam pelo perfil da empresa da SESSÃO, mas gravavam na
 * empresa do `:id` (só conferiam `allowedCompanyIds`). A mesma pessoa, dona na empresa A e
 * vendedora na B, com a sessão em A, gravava as configurações da B. Agora o alvo tem de ser a
 * empresa da sessão (outra empresa: troque a sessão, POST /api/auth/session/company).
 *
 * F1-FIX17 item 6: o operador da plataforma (`platform_owner`, `isPlatformActor`) não grava cadastro,
 * configurações nem marca de uma empresa (403 com o código do perfil, nada gravado), e o caminho
 * positivo do dono em `PATCH /api/companies/:id/settings` fica provado.
 */
const tenant = 'tenant_1';
const companyA = 'company-1';
const companyB = 'company-2';
const multi = 'multi-1';
const owner = 'dono-1';

const platform = 'platform_owner-1';

function members() {
  const user = (id: string) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' });
  const company = (id: string, name: string) => ({ id, tenantId: tenant, slug: id, name, status: 'active' as const, type: 'services_and_commerce' as const, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' });
  return {
    usersFallbackData: { users: [user(multi), user(owner), user(platform)] },
    companiesFallbackData: { companies: [company(companyA, 'Empresa A'), company(companyB, 'Empresa B')] },
    membershipFallbackData: {
      tenantMemberships: [
        ...[multi, owner].map((actorId) => ({ actorId, tenantId: tenant, role: 'operator', status: 'active' as const })),
        { actorId: platform, tenantId: tenant, role: 'platform_owner', status: 'active' as const },
      ],
      companyMemberships: [
        { actorId: multi, tenantId: tenant, companyId: companyA, role: 'company_owner', status: 'active' as const },
        { actorId: multi, tenantId: tenant, companyId: companyB, role: 'sales', status: 'active' as const },
        { actorId: owner, tenantId: tenant, companyId: companyA, role: 'company_owner', status: 'active' as const },
        { actorId: platform, tenantId: tenant, companyId: companyA, role: 'platform_owner', status: 'active' as const },
      ],
    },
  };
}

function companyContext(companyId: string) {
  return createTenantContext({
    identity: { tenantId: tenant, actorId: 'system-1', companyId },
    scope: 'company',
    source: 'authenticated_actor',
    policy: { allowedCompanyIds: [companyId] },
  });
}

async function sign(subject: string, payload: Partial<JwtClaimsPayload>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenantId: tenant, role: 'manager', allowedRoles: ['manager'], ...payload })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(subject).setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

/** Sessão na empresa A. */
function multiToken() {
  return sign(multi, { allowedCompanyIds: [{ companyId: companyA, tenantId: tenant }] });
}

/**
 * O contexto de vínculo da sessão com a empresa B também em `allowedCompanyIds` (o que a rota
 * conferia). No fluxo de login de hoje o resolvedor filtra pela empresa da sessão, então a lista só
 * traz a empresa ativa; a rota não pode depender desse detalhe: a decisão tem de ser pelo alvo.
 */
function withSecondCompanyInContext(app: Awaited<ReturnType<typeof buildTestApp>>['app']): void {
  const membership = app.membership as unknown as { resolveMembership: (...args: unknown[]) => Promise<{ success: boolean; context?: { actorId: string; allowedCompanyIds: string[] } }> };
  const original = membership.resolveMembership.bind(membership);
  membership.resolveMembership = async (...args: unknown[]) => {
    const result = await original(...args);
    if (result.success && result.context?.actorId === multi) {
      result.context.allowedCompanyIds = [...new Set([...result.context.allowedCompanyIds, companyB])].sort();
    }
    return result;
  };
}

function platformToken() {
  return sign(platform, {
    role: 'platform_owner', allowedRoles: ['platform_owner'], isPlatformActor: true,
    allowedCompanyIds: [{ companyId: companyA, tenantId: tenant }],
  });
}

describe('F1-FIX17 item 1: gravar empresa só na empresa da sessão', () => {
  it('dona em A e vendedora em B, sessão em A: não grava configurações nem cadastro de B (403, nada gravado)', async () => {
    const context = await buildTestApp({}, members());
    withSecondCompanyInContext(context.app);
    try {
      const headers = { authorization: `Bearer ${await multiToken()}` };
      const settings = await context.app.inject({ method: 'PATCH', url: `/api/companies/${companyB}/settings`, headers, payload: { tradeName: 'Invasão B' } });
      expect(settings.statusCode, settings.body).toBe(403);
      expect(settings.json().error.code).toBe('COMPANY_NOT_SESSION');
      const profile = await context.app.inject({ method: 'PATCH', url: `/api/companies/${companyB}`, headers, payload: { name: 'Empresa B trocada' } });
      expect(profile.statusCode, profile.body).toBe(403);
      expect(profile.json().error.code).toBe('COMPANY_NOT_SESSION');

      // Nada gravado na B (lido no escopo da própria B, como o sistema).
      const scopeB = companyContext(companyB);
      expect((await context.app.companySettings.get(scopeB, { tenantId: tenant, companyId: companyB })).tradeName).toBeUndefined();
      expect((await context.app.companies.getCompanyById(scopeB, companyB))?.name).toBe('Empresa B');
    } finally {
      await context.close();
    }
  });

  it('a mesma pessoa grava as configurações da empresa da sessão (A), onde é dona', async () => {
    const context = await buildTestApp({}, members());
    try {
      const headers = { authorization: `Bearer ${await multiToken()}` };
      const settings = await context.app.inject({ method: 'PATCH', url: `/api/companies/${companyA}/settings`, headers, payload: { tradeName: 'Nome A' } });
      expect(settings.statusCode, settings.body).toBe(200);
      expect(settings.json().data.tradeName).toBe('Nome A');
    } finally {
      await context.close();
    }
  });
});

describe('F1-FIX17 item 6: operador da plataforma não grava empresa, configurações nem marca', () => {
  it.each([
    ['PATCH', `/api/companies/${companyA}`, { name: 'Trocada pela plataforma' }],
    ['PATCH', `/api/companies/${companyA}/settings`, { tradeName: 'Plataforma' }],
    ['PUT', `/api/branding?companyId=${companyA}`, { brandName: 'Marca plataforma', primaryColor: '#123456' }],
  ] as const)('%s %s: 403 ACCESS_ACTION_DENIED', async (method, url, payload) => {
    const context = await buildTestApp({}, members());
    try {
      const response = await context.app.inject({ method, url, headers: { authorization: `Bearer ${await platformToken()}` }, payload });
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json().error.code).toBe('ACCESS_ACTION_DENIED');
      const scopeA = companyContext(companyA);
      expect((await context.app.companySettings.get(scopeA, { tenantId: tenant, companyId: companyA })).tradeName).toBeUndefined();
      expect((await context.app.companies.getCompanyById(scopeA, companyA))?.name).toBe('Empresa A');
    } finally {
      await context.close();
    }
  });

  it('o dono grava as configurações da empresa (200) e o valor fica gravado', async () => {
    const context = await buildTestApp({}, members());
    try {
      const headers = { authorization: `Bearer ${await sign(owner, { allowedCompanyIds: [{ companyId: companyA, tenantId: tenant }] })}` };
      const update = await context.app.inject({ method: 'PATCH', url: `/api/companies/${companyA}/settings`, headers, payload: { tradeName: 'Nome do dono' } });
      expect(update.statusCode, update.body).toBe(200);
      const read = await context.app.inject({ method: 'GET', url: `/api/companies/${companyA}/settings`, headers });
      expect(read.json().data.tradeName).toBe('Nome do dono');
    } finally {
      await context.close();
    }
  });
});
