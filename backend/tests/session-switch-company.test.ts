import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryAuthSessionAuditRepository,
  JwtTokenIssuer,
  hashSessionToken,
  resolveCompanySwitchTarget,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../api/src/membership/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { CompanySwitchPorts } from '../api/src/auth/index.js';
import type { InMemoryCompanyRepositoryData } from '../api/src/companies/index.js';
import type { InMemoryMembershipRepositoryData } from '../api/src/membership/index.js';
import type { InMemoryUserRepositoryData } from '../api/src/users/index.js';

/*
 * F1-E1: troca de empresa feita no servidor. O token antigo morre, o novo par nasce no escopo da
 * empresa escolhida e o servidor recusa empresa sem vínculo ativo (empresa E inquilino).
 * Risco 1 do foco de revisão: depois da troca nada da empresa anterior pode vir pela sessão nova.
 */

const now = '2026-07-02T00:00:00.000Z';

const membershipData: InMemoryMembershipRepositoryData = {
  tenantMemberships: [
    { actorId: 'user-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
    { actorId: 'user-1', tenantId: 'tenant_2', role: 'manager', status: 'active' },
    { actorId: 'user-1', tenantId: 'tenant_3', role: 'manager', status: 'suspended' },
    { actorId: 'owner-3', tenantId: 'tenant_1', role: 'manager', status: 'active' },
  ],
  companyMemberships: [
    { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-a', role: 'manager', status: 'active' },
    { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-b', role: 'operator', status: 'active' },
    { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-suspended', role: 'manager', status: 'active' },
    { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-revoked', role: 'manager', status: 'revoked' },
    { actorId: 'user-1', tenantId: 'tenant_2', companyId: 'company-other-tenant', role: 'manager', status: 'active' },
    { actorId: 'user-1', tenantId: 'tenant_3', companyId: 'company-tenant-off', role: 'manager', status: 'active' },
    { actorId: 'owner-3', tenantId: 'tenant_1', companyId: 'company-c', role: 'manager', status: 'active' },
  ],
};

const companiesData: InMemoryCompanyRepositoryData = {
  companies: [
    company('company-a', 'tenant_1', 'Empresa A Teste'),
    company('company-b', 'tenant_1', 'Empresa B Teste'),
    company('company-c', 'tenant_1', 'Empresa C Sem Vinculo'),
    { ...company('company-suspended', 'tenant_1', 'Empresa Suspensa'), status: 'suspended' },
    company('company-revoked', 'tenant_1', 'Empresa Vinculo Revogado'),
    company('company-other-tenant', 'tenant_2', 'Empresa de Outro Inquilino'),
    company('company-tenant-off', 'tenant_3', 'Empresa Inquilino Suspenso'),
  ],
};

const usersData: InMemoryUserRepositoryData = {
  users: ['user-1', 'owner-3'].map((id) => ({
    id,
    email: `${id}@dz23.com.br`,
    status: 'active' as const,
    profile: { displayName: id },
    createdAt: now,
    updatedAt: now,
  })),
};

function company(id: string, tenantId: string, name: string) {
  return {
    id,
    tenantId,
    slug: id,
    name,
    status: 'active' as const,
    type: 'services_and_commerce' as const,
    createdAt: now,
    updatedAt: now,
  };
}

async function createContext() {
  const audit = new InMemoryAuthSessionAuditRepository();
  const context = await buildTestApp({}, {
    membershipFallbackData: membershipData,
    companiesFallbackData: companiesData,
    usersFallbackData: usersData,
    authSessionAuditRepository: audit,
  });
  return { ...context, audit };
}

type Context = Awaited<ReturnType<typeof createContext>>;

/** Sessão como a do login: par emitido e hash do refresh gravado na sessão. */
async function signIn(context: Context, companyIds = ['company-a']) {
  const session = await context.sessions.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds,
    role: 'manager',
    metadata: { deviceName: 'Computador de teste' },
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const issued = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueTokenPair({
    session,
    allowedRoles: ['manager'],
  });
  if (!issued.success) throw new Error('token issue failed in test setup');
  await context.sessions.markRefreshRotated({
    sessionId: session.id,
    refreshTokenHash: hashSessionToken(issued.tokens.refreshToken),
    refreshTokenVersion: session.refreshTokenVersion + 1,
  });
  return { session, accessToken: issued.tokens.accessToken, refreshToken: issued.tokens.refreshToken };
}

async function switchCompany(
  context: Context,
  credentials: { accessToken: string; refreshToken?: string },
  payload: unknown,
) {
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/session/company',
    headers: {
      authorization: `Bearer ${credentials.accessToken}`,
      ...(credentials.refreshToken ? { cookie: `dz23_rt=${credentials.refreshToken}` } : {}),
    },
    payload: payload as Record<string, unknown>,
  });
}

async function me(context: Context, accessToken: string) {
  return context.app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { authorization: `Bearer ${accessToken}` },
  });
}

describe('POST /api/auth/session/company (F1-E1)', () => {
  it('troca para a empresa B: emite par novo no escopo da B e o token antigo recebe 401', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);

      const response = await switchCompany(context, signedIn, { companyId: 'company-b' });

      expect(response.statusCode, response.body).toBe(200);
      const body = response.json().data;
      expect(body.accessToken).toEqual(expect.any(String));
      expect(body.accessToken).not.toBe(signedIn.accessToken);
      expect(body.sessionId).not.toBe(signedIn.session.id);
      expect(body.activeCompanyId).toBe('company-b');
      expect(body.tenant).toEqual({ tenantId: 'tenant_1' });
      expect(body.currentSession).toMatchObject({ sessionId: body.sessionId, current: true });
      expect(body.effectiveRole).toBe('operator');

      const refreshCookie = response.cookies.find((cookie) => cookie.name === 'dz23_rt');
      expect(refreshCookie?.value).toEqual(expect.any(String));
      expect(refreshCookie?.value).not.toBe(signedIn.refreshToken);
      expect(refreshCookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });

      const oldToken = await me(context, signedIn.accessToken);
      expect(oldToken.statusCode).toBe(401);
      expect(oldToken.json()).toMatchObject({ code: 'SESSION_REVOKED' });

      const newToken = await me(context, body.accessToken);
      expect(newToken.statusCode, newToken.body).toBe(200);
      expect(newToken.json().data).toMatchObject({
        activeCompanyId: 'company-b',
        tenant: { tenantId: 'tenant_1' },
        currentSession: { sessionId: body.sessionId },
      });
    } finally {
      await context.close();
    }
  });

  it('a sessão nova não estende o prazo da sessão original', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const response = await switchCompany(context, signedIn, { companyId: 'company-b' });
      const switched = await context.sessions.getSessionById(response.json().data.sessionId);

      expect(switched?.expiresAt).toBe(signedIn.session.expiresAt);
      // F1-FIX3 item 4: nem o início — trocar de empresa não conta como "entrou agora" (2FA sem senha).
      expect(switched?.createdAt).toBe(signedIn.session.createdAt);
      expect(switched?.companyIds[0]).toBe('company-b');
      expect(switched?.tenantId).toBe('tenant_1');
    } finally {
      await context.close();
    }
  });

  // F2-I3: contacts saiu de workspace_records (410); a mesma prova com a lista de tarefas.
  it('depois da troca a lista de tarefas é lida no escopo da B, nunca da A', async () => {
    const context = await createContext();
    try {
      const scopes: Array<{ tenantId: string; companyId: string }> = [];
      context.app.workspaceRecords.list = vi.fn(async (input: { tenantId: string; companyId: string }) => {
        scopes.push({ tenantId: input.tenantId, companyId: input.companyId });
        return { items: [], total: 0, page: 1, pageSize: 20 } as never;
      }) as never;
      const signedIn = await signIn(context);
      const switched = (await switchCompany(context, signedIn, { companyId: 'company-b' })).json().data;

      const contacts = await context.app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { authorization: `Bearer ${switched.accessToken}` },
      });

      expect(contacts.statusCode, contacts.body).toBe(200);
      expect(scopes).toEqual([{ tenantId: 'tenant_1', companyId: 'company-b' }]);
    } finally {
      await context.close();
    }
  });

  it('lista em /me as empresas com vínculo ativo, com inquilino, papel e campos do seletor', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const response = await me(context, signedIn.accessToken);

      expect(response.statusCode, response.body).toBe(200);
      const companies = response.json().data.companies as Array<Record<string, unknown>>;
      expect(companies.map((item) => item.id).sort()).toEqual(['company-a', 'company-b', 'company-suspended']);
      expect(companies).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'company-a',
          companyId: 'company-a',
          name: 'Empresa A Teste',
          tenantId: 'tenant_1',
          role: 'manager',
          businessBranch: null,
          // F1-C4: o perfil de acesso do usuário em cada empresa (sem perfil gravado, o pronto do papel).
          profileName: 'Administrador',
          status: 'active',
        }),
        expect.objectContaining({ id: 'company-b', role: 'operator', profileName: 'Atendente' }),
        expect.objectContaining({ id: 'company-suspended', status: 'suspended' }),
      ]));
      const serialized = JSON.stringify(companies);
      expect(serialized).not.toContain('company-c');
      expect(serialized).not.toContain('company-revoked');
      expect(response.json().data.activeCompanyId).toBe('company-a');
    } finally {
      await context.close();
    }
  });

  it.each([
    ['empresa sem vínculo', 'company-c', 'COMPANY_NOT_ALLOWED'],
    ['vínculo com a empresa revogado', 'company-revoked', 'COMPANY_NOT_ALLOWED'],
    ['empresa inexistente', 'company-nao-existe', 'COMPANY_NOT_ALLOWED'],
    ['empresa suspensa', 'company-suspended', 'COMPANY_SUSPENDED'],
  ])('recusa %s com 403 e mantém a sessão atual viva', async (_label, companyId, code) => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);

      const response = await switchCompany(context, signedIn, { companyId });

      expect(response.statusCode, response.body).toBe(403);
      expect(response.json()).toMatchObject({ success: false, code });
      expect(response.cookies.find((cookie) => cookie.name === 'dz23_rt')).toBeUndefined();
      const stillValid = await me(context, signedIn.accessToken);
      expect(stillValid.statusCode).toBe(200);
      expect(stillValid.json().data.activeCompanyId).toBe('company-a');
      const sessions = await context.sessions.listActiveSessionsByUser('user-1');
      expect(sessions.map((session) => session.id)).toEqual([signedIn.session.id]);
    } finally {
      await context.close();
    }
  });

  it('exige o cookie de refresh da própria sessão: o token de acesso sozinho não ganha sessão nova', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const other = await signIn(context);

      const withoutCookie = await switchCompany(context, { accessToken: signedIn.accessToken }, { companyId: 'company-b' });
      const foreignCookie = await switchCompany(
        context,
        { accessToken: signedIn.accessToken, refreshToken: other.refreshToken },
        { companyId: 'company-b' },
      );

      expect(withoutCookie.statusCode).toBe(401);
      expect(withoutCookie.json()).toMatchObject({ code: 'AUTH_SESSION_COOKIE_MISMATCH' });
      expect(foreignCookie.statusCode).toBe(401);
      expect(foreignCookie.json()).toMatchObject({ code: 'AUTH_SESSION_COOKIE_MISMATCH' });
      expect((await me(context, signedIn.accessToken)).statusCode).toBe(200);
    } finally {
      await context.close();
    }
  });

  it('FIX1: duas trocas simultâneas com a mesma sessão terminam com só UMA sessão nova válida', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);

      const responses = await Promise.all([
        switchCompany(context, signedIn, { companyId: 'company-b' }),
        switchCompany(context, signedIn, { companyId: 'company-b' }),
      ]);

      const statuses = responses.map((response) => response.statusCode).sort();
      expect(statuses, responses.map((response) => String(response.json().code ?? response.statusCode)).join(' | ')).toEqual([200, 401]);
      const refused = responses.find((response) => response.statusCode === 401)!;
      // O perdedor recebe 401: ou já acha a sessão revogada (AUTH_SESSION_NOT_FOUND), ou perde a
      // revogação condicional (AUTH_SESSION_COOKIE_MISMATCH) — depende de quando ele chega.
      expect(['AUTH_SESSION_COOKIE_MISMATCH', 'AUTH_SESSION_NOT_FOUND']).toContain(refused.json().code);
      const winner = responses.find((response) => response.statusCode === 200)!.json().data;
      const active = await context.sessions.listActiveSessionsByUser('user-1');
      expect(active.map((session) => session.id)).toEqual([winner.sessionId]);
    } finally {
      await context.close();
    }
  });

  it('FIX1: sessão já revogada ou com refresh trocado não ganha sessão nova (nada é criado)', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const createSession = vi.spyOn(context.sessions, 'createSession');
      const revoked = await context.sessions.revokeSession({
        sessionId: signedIn.session.id,
        expectedRefreshTokenHash: 'hash-que-nao-confere',
      });
      expect(revoked).toBeUndefined();
      expect((await context.sessions.getSessionById(signedIn.session.id))?.status).toBe('active');

      await context.sessions.revokeSession({ sessionId: signedIn.session.id });
      const { reissueSessionForCompany, CompanySwitchConflictError } = await import('../api/src/auth/index.js');
      const current = (await context.sessions.getSessionById(signedIn.session.id))!;
      await expect(reissueSessionForCompany(
        { sessions: context.sessions, tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(context.config)) },
        {
          current,
          currentRefreshTokenHash: hashSessionToken(signedIn.refreshToken),
          target: {
            ok: true, tenantId: 'tenant_1', companyId: 'company-b',
            // F1-FIX3: o papel do vínculo é conferido pelo mapa único (papel desconhecido não troca).
            membership: { allowedCompanyIds: ['company-b'], tenantRole: 'manager', companyRole: 'manager' } as never,
          },
        },
      )).rejects.toBeInstanceOf(CompanySwitchConflictError);
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  // F1-FIX3 item 5: revogar a antiga e criar a nova numa transação só.
  it('FIX3: se a criação da sessão nova falhar, a antiga continua válida (mesmo refresh) e nada novo fica', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const hashBefore = await context.sessions.getRefreshTokenHash(signedIn.session.id);
      const issue = vi.spyOn(JwtTokenIssuer.prototype, 'issueTokenPair')
        .mockResolvedValueOnce({ success: false, code: 'TOKEN_ISSUE_FAILED', message: 'falha simulada' } as never);
      const failed = await switchCompany(context, signedIn, { companyId: 'company-b' });
      issue.mockRestore();
      expect(failed.statusCode, failed.body).toBe(503);
      expect(failed.json()).toMatchObject({ code: 'LOGIN_TOKEN_ISSUE_FAILED' });

      const active = await context.sessions.listActiveSessionsByUser('user-1');
      expect(active.map((session) => session.id)).toEqual([signedIn.session.id]);
      expect(await context.sessions.getRefreshTokenHash(signedIn.session.id)).toBe(hashBefore);
      expect((await me(context, signedIn.accessToken)).statusCode).toBe(200);
      const retried = await switchCompany(context, signedIn, { companyId: 'company-b' });
      expect(retried.statusCode, retried.body).toBe(200);
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  });

  it('FIX3: duas trocas concorrentes pela função de troca geram UMA sessão só (a outra perde a revogação condicional)', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const { reissueSessionForCompany, CompanySwitchConflictError } = await import('../api/src/auth/index.js');
      const current = (await context.sessions.getSessionById(signedIn.session.id))!;
      const run = () => reissueSessionForCompany(
        { sessions: context.sessions, tokenIssuer: new JwtTokenIssuer(createJwtAuthConfig(context.config)) },
        {
          current,
          currentRefreshTokenHash: hashSessionToken(signedIn.refreshToken),
          target: {
            ok: true, tenantId: 'tenant_1', companyId: 'company-b',
            membership: { allowedCompanyIds: ['company-a', 'company-b'], tenantRole: 'manager', companyRole: 'operator' } as never,
          },
        },
      );
      const results = await Promise.allSettled([run(), run()]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toBeInstanceOf(CompanySwitchConflictError);
      const active = await context.sessions.listActiveSessionsByUser('user-1');
      expect(active).toHaveLength(1);
      expect(active[0]!.id).not.toBe(signedIn.session.id);
    } finally {
      await context.close();
    }
  });

  it('exige autenticação e corpo válido', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);

      const anonymous = await context.app.inject({
        method: 'POST',
        url: '/api/auth/session/company',
        payload: { companyId: 'company-b' },
      });
      const invalidBody = await switchCompany(context, signedIn, { companyId: '', tenantId: 'tenant_2' });

      expect(anonymous.statusCode).toBe(401);
      expect(invalidBody.statusCode).toBe(400);
    } finally {
      await context.close();
    }
  });

  it('audita a troca nas duas empresas: saída na A e entrada na B', async () => {
    const context = await createContext();
    try {
      const signedIn = await signIn(context);
      const switched = (await switchCompany(context, signedIn, { companyId: 'company-b' })).json().data;

      const events = (await context.audit.listByUser('user-1'))
        .filter((event) => event.reasonCode === 'SESSION_COMPANY_SWITCH');

      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          action: 'session_revoked',
          status: 'success',
          tenantId: 'tenant_1',
          companyId: 'company-a',
          sessionId: signedIn.session.id,
        }),
        expect.objectContaining({
          action: 'session_created',
          status: 'success',
          tenantId: 'tenant_1',
          companyId: 'company-b',
          sessionId: switched.sessionId,
        }),
      ]));
      expect(events).toHaveLength(2);
    } finally {
      await context.close();
    }
  });
});

/*
 * A busca do vínculo atravessa inquilinos: aqui as portas são as reais de membership (memória),
 * com a lista de inquilinos do usuário injetada (no Postgres ela vem de list_login_tenants).
 */
describe('resolveCompanySwitchTarget (F1-E1)', () => {
  function ports(overrides: Partial<CompanySwitchPorts> = {}): CompanySwitchPorts {
    const config = ConfigService.fromEnv(validEnv());
    const membership = new MembershipService(new MembershipRepositoryFactory(config, new DatabaseService(config), {
      fallbackData: membershipData,
    }));
    return {
      listUserTenantIds: async () => ['tenant_1', 'tenant_2', 'tenant_3'],
      resolveMembership: async (input) => membership.resolveMembership(createTenantContext({
        identity: { tenantId: input.tenantId, actorId: input.actorId, companyId: input.companyId },
        scope: 'company',
        source: 'system_operation',
        systemOperation: true,
        policy: { allowSystemOperation: true, allowedCompanyIds: [input.companyId] },
      }), input),
      getCompany: async (tenantId, companyId) => companiesData.companies
        ?.find((item) => item.id === companyId && item.tenantId === tenantId),
      ...overrides,
    };
  }

  it('acha a empresa em outro inquilino do usuário', async () => {
    const result = await resolveCompanySwitchTarget(ports(), { userId: 'user-1', companyId: 'company-other-tenant' });

    expect(result).toMatchObject({ ok: true, tenantId: 'tenant_2', membership: { companyId: 'company-other-tenant' } });
  });

  it('recusa quando o vínculo com o INQUILINO não está ativo, mesmo com vínculo ativo na empresa', async () => {
    const result = await resolveCompanySwitchTarget(ports(), { userId: 'user-1', companyId: 'company-tenant-off' });

    expect(result).toEqual({ ok: false, code: 'COMPANY_NOT_ALLOWED' });
  });

  it('não procura em inquilino que o usuário não tem', async () => {
    const result = await resolveCompanySwitchTarget(
      ports({ listUserTenantIds: async () => ['tenant_1'] }),
      { userId: 'user-1', companyId: 'company-other-tenant' },
    );

    expect(result).toEqual({ ok: false, code: 'COMPANY_NOT_ALLOWED' });
  });

  it('quem não tem vínculo não descobre que a empresa está suspensa', async () => {
    const getCompany = vi.fn(async () => ({ ...company('company-c', 'tenant_1', 'C'), status: 'suspended' as const }));

    const result = await resolveCompanySwitchTarget(ports({ getCompany }), { userId: 'user-1', companyId: 'company-c' });

    expect(result).toEqual({ ok: false, code: 'COMPANY_NOT_ALLOWED' });
    expect(getCompany).not.toHaveBeenCalled();
  });

  it('recusa vínculo apontando para empresa que pertence a outro inquilino', async () => {
    const result = await resolveCompanySwitchTarget(
      ports({ getCompany: async () => company('company-b', 'tenant_9', 'Forjada') }),
      { userId: 'user-1', companyId: 'company-b' },
    );

    expect(result).toEqual({ ok: false, code: 'COMPANY_NOT_ALLOWED' });
  });

  it('empresa com vínculo ativo mas suspensa vira COMPANY_SUSPENDED', async () => {
    const result = await resolveCompanySwitchTarget(ports(), { userId: 'user-1', companyId: 'company-suspended' });

    expect(result).toEqual({ ok: false, code: 'COMPANY_SUSPENDED' });
  });
});
