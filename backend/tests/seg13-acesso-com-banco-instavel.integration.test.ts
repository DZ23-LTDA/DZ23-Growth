import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { canViewAllOf } from '../api/src/access-control/require-access.js';
import { Argon2PasswordVerifier, JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { createJwtAuthConfig, requireAuthentication } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * SEG-13 no Postgres real: a leitura que o banco interrompe no meio do pedido responde "tente de novo" (503), nunca "não pode" (401 ou 403), e
 * nunca libera; assim que o banco volta, o mesmo token e a mesma renovação funcionam. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('SEG-13: acesso com o banco fora no meio do pedido', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let http: Awaited<ReturnType<typeof buildTestApp>>;
  let A: EstoqueScope;
  let sessionId: string;
  let accessToken: string;
  let refreshToken: string;

  beforeAll(async () => {
    await admin.connect();
    A = (await createTenantWithCompanies(admin, 'seg13-instavel', 1)).scopes[0]!;
    // Leitura parada por mais de um segundo é interrompida pelo próprio banco.
    http = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '1000' });
    http.app.get('/__test/entrou', async (request) => ({ pessoa: requireAuthentication(request).id }));
    http.app.get('/__test/ve-tudo', async (request) => ({ veTudo: await canViewAllOf(request, 'settings') }));
    const user = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dona', 'active')", [user, `${user}@example.com`]);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), A.tenantId, user]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), A.tenantId, A.companyId, user]);
    const session = await http.sessions.createSession({ userId: user, tenantId: A.tenantId, companyIds: [A.companyId], role: 'manager', metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const issued = await new JwtTokenIssuer(createJwtAuthConfig(http.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
    if (!issued.success) throw new Error('sessão de teste não criada');
    ({ accessToken, refreshToken } = issued.tokens);
    sessionId = session.id;
    await http.sessions.markRefreshRotated({ sessionId, refreshTokenHash: hashSessionToken(refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1 });
  }, 120_000);

  afterAll(async () => {
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId]).catch(() => undefined);
    await http?.close().catch(() => undefined);
    await admin.end();
  }, 120_000);

  /** Segura a tabela: toda leitura dela para e o banco a interrompe. */
  async function without<T>(table: string, work: () => Promise<T>, mode = 'ACCESS EXCLUSIVE'): Promise<T> {
    await admin.query('BEGIN');
    try {
      await admin.query(`LOCK TABLE public.${table} IN ${mode} MODE`);
      return await work();
    } finally { await admin.query('ROLLBACK'); }
  }
  const get = (url: string) => http.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${accessToken}` } });

  it.each(['users', 'auth_sessions', 'tenant_memberships', 'company_memberships'])('leitura de %s interrompida: 503 com Retry-After, sem liberar; depois o mesmo token entra', async (table) => {
    expect((await get('/__test/entrou')).statusCode).toBe(200);
    const response = await without(table, () => get('/__test/entrou'));
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'AUTH_TEMPORARILY_UNAVAILABLE' } });
    expect(response.headers['retry-after']).toBe('30');
    expect(response.body).not.toContain('pessoa');
    expect((await get('/__test/entrou')).statusCode).toBe(200);
  });

  it.each([['usuário', () => http.app.users], ['sessão', () => http.app.sessions], ['vínculo', () => http.app.membership]] as const)('em produção, sem conexão na leitura de %s: 503, nunca 401', async (_name, service) => {
    const config = http.app.config.get.bind(http.app.config);
    const parts = service() as unknown as { resolvedRepository?: unknown };
    const factory = Object.values(parts).find((part) => part !== null && typeof part === 'object' && 'databaseStatus' in part) as { databaseStatus: () => Promise<string> };
    // Como num servidor que acabou de subir: o serviço ainda não guardou a leitura pelo banco.
    if (parts.resolvedRepository) delete parts.resolvedRepository;
    const spies = [
      vi.spyOn(http.app.config, 'get').mockImplementation(((key: never) => (key === 'NODE_ENV' ? 'production' : config(key))) as never),
      vi.spyOn(factory, 'databaseStatus').mockResolvedValue('disconnected'),
    ];
    try {
      const response = await get('/__test/entrou');
      expect([response.statusCode, response.json().error.code]).toEqual([503, 'AUTH_TEMPORARILY_UNAVAILABLE']);
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect((await get('/__test/entrou')).statusCode).toBe(200);
  });

  let requests = 0;
  const PASSWORD = 'frase SINTETICA de entrada 1';
  /** Uma pessoa nova com senha, para cada caso contar só as próprias tentativas; cada pedido vem de outro endereço. */
  async function person(): Promise<{ enter: (password: string) => Promise<{ status: number; code: string | undefined; cookie: unknown }>; counted: () => Promise<number> }> {
    const id = randomUUID();
    const email = `${id}@example.com`;
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Pessoa', 'active')", [id, email]);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), A.tenantId, id]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), A.tenantId, A.companyId, id]);
    await http.app.credentials.savePasswordHash({ userId: id, passwordHash: await new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1 }).hashPassword(PASSWORD), passwordAlgorithm: 'argon2id', passwordVersion: 1 });
    return {
      enter: async (password) => {
        requests += 1;
        const response = await http.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: `10.0.${Math.floor(requests / 200)}.${(requests % 200) + 1}`, payload: { email, password } });
        return { status: response.statusCode, code: (response.json() as { error?: { code: string } | null }).error?.code, cookie: response.headers['set-cookie'] };
      },
      counted: () => http.app.authAttempts.countRecentFailures({ email, since: new Date(Date.now() - 900_000) }),
    };
  }
  it('entrada com a tabela de senhas fora: 503 e nada contado; quando ela volta, a pessoa entra', async () => {
    const { enter, counted } = await person();
    await without('user_credentials', async () => {
      for (const password of [PASSWORD, 'outra frase', PASSWORD, 'outra frase', PASSWORD, PASSWORD]) expect(await enter(password)).toMatchObject({ status: 503, cookie: undefined });
    });
    expect(await counted()).toBe(0);
    expect(await enter(PASSWORD)).toMatchObject({ status: 200 });
  }, 60_000);

  it('senha errada conta sempre, mesmo com a gravação das senhas parada, e o bloqueio vale para a certa', async () => {
    const { enter, counted } = await person();
    // Só a gravação para: a senha ainda pode ser lida e conferida.
    await without('user_credentials', async () => {
      expect(await enter(PASSWORD)).toMatchObject({ status: 503, cookie: undefined });
      expect(await counted()).toBe(0);
      for (let wrong = 1; wrong <= 5; wrong += 1) {
        expect(await enter('outra frase')).toMatchObject({ status: 401 });
        expect(await counted()).toBe(wrong);
      }
      expect((await enter(PASSWORD)).code).toBe('LOGIN_BRUTE_FORCE_BLOCKED');
    }, 'SHARE');
    expect((await enter(PASSWORD)).code).toBe('LOGIN_BRUTE_FORCE_BLOCKED');
  }, 60_000);

  it('com o registro de tentativas fora, senha nenhuma é conferida: 503 para a certa e para a errada', async () => {
    const { enter } = await person();
    const verify = vi.spyOn(http.app.credentials, 'verifyPassword');
    try {
      const answers = await without('auth_login_attempts', async () => [await enter(PASSWORD), await enter('outra frase')]);
      expect(answers).toMatchObject([{ status: 503, cookie: undefined }, { status: 503, cookie: undefined }]);
      expect(answers[0]!.code).toBe(answers[1]!.code);
      expect(verify).not.toHaveBeenCalled();
    } finally { verify.mockRestore(); }
    expect(await enter(PASSWORD)).toMatchObject({ status: 200 });
  }, 60_000);

  it('em produção, a primeira entrada sem conexão responde 503 e a seguinte, com o banco de volta, entra', async () => {
    const { enter } = await person();
    const config = http.app.config.get.bind(http.app.config);
    const parts = http.app.authAttempts as unknown as { resolvedRepository?: unknown; source: { databaseStatus: () => Promise<string> } };
    if (parts.resolvedRepository) delete parts.resolvedRepository;
    const production = vi.spyOn(http.app.config, 'get').mockImplementation(((key: never) => (key === 'NODE_ENV' && new Error().stack!.includes('auth-attempt.factory') ? 'production' : config(key))) as never);
    const disconnected = vi.spyOn(parts.source, 'databaseStatus').mockResolvedValue('disconnected');
    try {
      expect(await enter(PASSWORD)).toMatchObject({ status: 503, cookie: undefined });
      disconnected.mockRestore();
      expect(await enter(PASSWORD)).toMatchObject({ status: 200 });
    } finally { disconnected.mockRestore(); production.mockRestore(); }
  }, 60_000);

  it('perfil de acesso que não pôde ser lido é erro, não "você não vê"', async () => {
    expect((await get('/__test/ve-tudo')).statusCode).toBe(200);
    const response = await without('access_profiles', () => get('/__test/ve-tudo'));
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().error.message).toMatch(/tente de novo/iu);
    expect(response.body).not.toContain('veTudo');
  });

  it('renovação com o banco interrompido: 503, o cookie fica e a mesma renovação funciona depois; sessão encerrada continua 401', async () => {
    const renew = () => http.app.inject({ method: 'POST', url: '/api/auth/refresh', headers: { cookie: `dz23_rt=${encodeURIComponent(refreshToken)}` }, payload: { sessionId } });
    const failed = await without('auth_sessions', renew);
    expect(failed.statusCode, failed.body).toBe(503);
    expect(failed.headers['set-cookie']).toBeUndefined();
    expect((await renew()).statusCode).toBe(200);
    await http.sessions.revokeSession({ sessionId });
    expect((await get('/__test/entrou')).statusCode).toBe(401);
    expect((await renew()).statusCode).toBe(401);
  });
});
