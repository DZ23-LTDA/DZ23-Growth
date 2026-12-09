import { describe, expect, it, vi } from 'vitest';

import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';

/*
 * F1-C4: o /api/auth/me traz o acesso efetivo do usuário na empresa da sessão (`access`, o mesmo
 * que o servidor aplica) e o ramo da empresa (`company.businessBranch`, de company_settings, A4);
 * cada empresa do seletor traz o ramo e o nome do perfil do usuário nela (pendência da E1).
 * Sem banco: o perfil gravado vem do repositório (aqui, espionado); sem perfil, o pronto do papel.
 */
async function meFor(context: Awaited<ReturnType<typeof buildTestApp>>) {
  const session = await context.sessions.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    metadata: { deviceName: 'Teste', ipHash: hashSessionToken('203.0.113.10'), userAgentHash: hashSessionToken('UA') },
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({ session, allowedRoles: ['manager'] });
  const response = await context.app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}`, cookie: 'session=test-cookie-secret' } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any } };
}

describe('F1-C4: /api/auth/me com acesso efetivo e ramo', () => {
  it('sem perfil gravado: access é o perfil pronto do papel (manager → Administrador)', async () => {
    const context = await buildTestApp();
    try {
      const me = await meFor(context);
      expect(me.status).toBe(200);
      expect(me.body.data.access).toMatchObject({
        profileName: 'Administrador',
        isOwner: false,
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      });
      expect(me.body.data.access.grants).toHaveLength(PRESET_PROFILES.administrador.grants.length);
      expect(me.body.data.companies[0]).toMatchObject({ companyId: 'company-1', profileName: 'Administrador' });
    } finally {
      await context.close();
    }
  });

  it('perfil gravado no vínculo manda: o /me reflete grants e escopos do perfil atribuído', async () => {
    const context = await buildTestApp();
    try {
      const stored = {
        id: 'perfil-caixa', name: 'Caixa da loja', presetKey: null, isSystem: false,
        grants: [{ resource: 'pos' as const, actions: ['view' as const, 'create' as const], ownOnly: false }],
        scopes: { bankAccountIds: ['ba1'], costCenterIds: 'all' as const },
      };
      vi.spyOn(context.app.access.repository, 'findMemberProfile').mockResolvedValue(stored);
      const me = await meFor(context);
      expect(me.body.data.access).toEqual({
        profileId: 'perfil-caixa', profileName: 'Caixa da loja', isOwner: false, grants: stored.grants, scopes: stored.scopes,
      });
      expect(me.body.data.companies[0].profileName).toBe('Caixa da loja');
    } finally {
      await context.close();
    }
  });

  it('ramo da empresa vem de company_settings: company.businessBranch e companies[].businessBranch', async () => {
    const context = await buildTestApp();
    try {
      const tenantContext = createTenantContext({
        identity: { tenantId: 'tenant_1' }, scope: 'tenant', source: 'system_operation', systemOperation: true, policy: { allowSystemOperation: true },
      });
      await context.companySettings.update(tenantContext, { tenantId: 'tenant_1', companyId: 'company-1', patch: { businessBranch: 'servicos' }, actorId: 'user-1' });
      const me = await meFor(context);
      expect(me.body.data.company).toEqual({ companyId: 'company-1', businessBranch: 'servicos', menuPinned: [] });
      expect(me.body.data.companies[0].businessBranch).toBe('servicos');
    } finally {
      await context.close();
    }
  });

  it('empresa sem ramo definido: businessBranch null (nunca inventado)', async () => {
    const context = await buildTestApp();
    try {
      const me = await meFor(context);
      expect(me.body.data.company).toEqual({ companyId: 'company-1', businessBranch: null, menuPinned: [] });
      expect(me.body.data.companies[0].businessBranch).toBeNull();
    } finally {
      await context.close();
    }
  });

  /* F3-FIX11 item 5 (FIX-TELAS2 J3): o menu fixado da empresa chega a TODO membro pelo /me (quem não tem settings.view não lê
   * GET /api/companies/:id/settings). Só os ids dos módulos (nenhum dado da empresa além do que o menu já mostra). */
  it('F3-FIX11: menu fixado da empresa em company.menuPinned (na ordem gravada); sem gravação → []', async () => {
    const context = await buildTestApp();
    try {
      const tenantContext = createTenantContext({
        identity: { tenantId: 'tenant_1' }, scope: 'tenant', source: 'system_operation', systemOperation: true, policy: { allowSystemOperation: true },
      });
      await context.companySettings.update(tenantContext, { tenantId: 'tenant_1', companyId: 'company-1', patch: { menuPinned: ['pagamentos', 'bancos'] }, actorId: 'user-1' });
      const me = await meFor(context);
      expect(me.status).toBe(200);
      expect(me.body.data.company).toMatchObject({ companyId: 'company-1', menuPinned: ['pagamentos', 'bancos'] });
    } finally {
      await context.close();
    }
  });
});
