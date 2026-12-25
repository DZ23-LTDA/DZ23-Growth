import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type * as AuthModule from '../api/src/auth/index.js';

/*
 * Regras de posse da conta contra o Postgres real: papéis e RLS do app, uma transação por mudança de conta e
 * pedidos ao mesmo tempo. A versão em memória, com mais casos, está em account-access-ownership.test.ts.
 */
const google = vi.hoisted(() => ({ identity: { subject: '', email: '', name: 'Pessoa' } }));
vi.mock('../api/src/auth/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof AuthModule>();
  return { ...original, verifyGoogleIdToken: vi.fn(async () => google.identity) };
});

const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL',
  'TENANT_MIGRATION_DATABASE_INTEGRATION_URL',
]);

const FIRST_PASSWORD = 'Primeira#Senha2026';
const SECOND_PASSWORD = 'Segunda#Senha2026';
const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };

type Company = { tenantId: string; companyId: string };

describeWithDatabase('posse da conta contra o PostgreSQL', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let db: Pool;

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
      GOOGLE_AUTH_CLIENT_ID: 'auth-client.apps.googleusercontent.com',
      RATE_LIMIT_MAX: '1000',
    });
    db = new Pool({ connectionString: migrationDatabaseUrl, max: 2 });
  }, 60_000);

  afterAll(async () => {
    await db?.end();
    await context?.close();
  });

  // Cada pedido vem de um endereço: o limite por IP não é o que se mede aqui.
  let address = 0;
  const post = (url: string, payload: Record<string, unknown>, headers: Record<string, string> = {}, server = context) => {
    address += 1;
    return server.app.inject({
      method: 'POST', url, payload, headers: { ...browser, ...headers }, remoteAddress: `10.9.${Math.floor(address / 250)}.${(address % 250) + 1}`,
    });
  };

  async function company(): Promise<Company> {
    const created = { tenantId: randomUUID(), companyId: randomUUID() };
    await db.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [created.tenantId, `seg-${created.tenantId}`]);
    await db.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [created.companyId, created.tenantId, `seg-${created.companyId}`]);
    return created;
  }

  async function person(status: 'active' | 'pending', password?: string) {
    const id = randomUUID();
    const email = `${id}@example.com`;
    await db.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, $4)', [id, email, 'Pessoa Guardada', status]);
    if (password) {
      await db.query(
        "INSERT INTO user_credentials (id, user_id, password_hash, password_algorithm, password_version, status) VALUES ($1, $2, $3, 'argon2id', 1, 'active')",
        [randomUUID(), id, await new Argon2PasswordVerifier().hashPassword(password)],
      );
    }
    return { id, email };
  }

  async function link(userId: string, target: Company, status: string, role = 'operator') {
    await db.query('INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5)', [randomUUID(), target.tenantId, userId, role, status === 'suspended' ? 'active' : status]);
    await db.query('INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), target.tenantId, target.companyId, userId, role, status]);
  }

  async function invite(user: { id: string; email: string }, target: Company): Promise<string> {
    const created = await context.app.accountFlows.createTeamInvitation({
      ...target, userId: user.id, invitedEmail: user.email, invitedByUserId: randomUUID(), role: 'operator',
    });
    return created.token;
  }

  const accept = (token: string, payload: Record<string, unknown>, accessToken?: string) => post(
    `/api/auth/invitations/${token}/accept`, { acceptTerms: true, ...payload }, accessToken ? { authorization: `Bearer ${accessToken}` } : {},
  );
  const login = (email: string, password: string, extra: Record<string, unknown> = {}) => post('/api/auth/login', { email, password, ...extra });

  async function signedIn(email: string, password: string) {
    const response = await login(email, password);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data as { accessToken: string; sessionId: string };
  }

  async function me(accessToken: string) {
    return (await context.app.inject({ method: 'GET', url: '/api/auth/me', headers: { ...browser, authorization: `Bearer ${accessToken}` } })).statusCode;
  }

  async function state(userId: string, target: Company) {
    const one = async (query: string, values: unknown[]) => (await db.query(query, values)).rows[0] as Record<string, unknown> | undefined;
    return {
      user: (await one('SELECT status FROM users WHERE id = $1', [userId]))?.status,
      credential: await one('SELECT password_hash, password_version, status, email_verified FROM user_credentials WHERE user_id = $1', [userId]),
      membership: (await one('SELECT status FROM company_memberships WHERE user_id = $1 AND company_id = $2', [userId, target.companyId]))?.status,
      openInvitations: (await one("SELECT count(*)::int AS total FROM auth_team_invitations WHERE user_id = $1 AND company_id = $2 AND consumed_at IS NULL", [userId, target.companyId]))?.total,
      activeSessions: (await one("SELECT count(*)::int AS total FROM auth_sessions WHERE user_id = $1 AND status = 'active'", [userId]))?.total,
    };
  }

  it('conta ativa: a rota pública não muda nada; com a própria sessão o convite é aceito', async () => {
    const [home, target] = [await company(), await company()];
    const user = await person('active', FIRST_PASSWORD);
    await link(user.id, home, 'active');
    await link(user.id, target, 'invited');
    const token = await invite(user, target);
    const before = await state(user.id, target);

    expect((await accept(token, { password: SECOND_PASSWORD })).statusCode).toBe(404);
    expect(await state(user.id, target)).toEqual(before);

    const session = await signedIn(user.email, FIRST_PASSWORD);
    const accepted = await accept(token, { password: SECOND_PASSWORD }, session.accessToken);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const after = await state(user.id, target);
    expect(after).toMatchObject({ membership: 'active', openInvitations: 0 });
    expect(after.credential).toEqual(before.credential);
  }, 60_000);

  it('conta pendente que já é dona de outra empresa só ativa pelo próprio link de cadastro', async () => {
    const [home, target] = [await company(), await company()];
    const user = await person('pending');
    await link(user.id, home, 'active', 'tenant_owner');
    await link(user.id, target, 'invited');
    const before = await state(user.id, target);

    expect((await accept(await invite(user, target), { password: SECOND_PASSWORD })).statusCode).toBe(404);
    expect(await state(user.id, target)).toEqual({ ...before, openInvitations: 1 });
  }, 60_000);

  it('conta nova: cria a senha com o e-mail ainda não comprovado e entra', async () => {
    const target = await company();
    const user = await person('pending');
    await link(user.id, target, 'invited');

    const accepted = await accept(await invite(user, target), { password: FIRST_PASSWORD });

    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await state(user.id, target)).toMatchObject({
      user: 'active', membership: 'active', openInvitations: 0, credential: { password_version: 1, status: 'active', email_verified: false },
    });
    expect((await login(user.email, FIRST_PASSWORD)).statusCode).toBe(200);
  }, 60_000);

  it('aceites ao mesmo tempo, do mesmo convite e de convites diferentes: uma senha só', async () => {
    for (const different of [false, true]) {
      const [target, second] = [await company(), await company()];
      const user = await person('pending');
      await link(user.id, target, 'invited');
      await link(user.id, second, 'invited');
      const token = await invite(user, target);
      const tokens = different ? [token, await invite(user, second)] : [token, token];
      const passwords = [FIRST_PASSWORD, SECOND_PASSWORD];

      const answers = await Promise.all(tokens.map((value, index) => accept(value, { password: passwords[index]! })));

      expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 404]);
      const winner = answers.findIndex((answer) => answer.statusCode === 200);
      expect((await login(user.email, passwords[winner]!)).statusCode).toBe(200);
      expect((await login(user.email, passwords[1 - winner]!)).statusCode).toBe(401);
    }
  }, 60_000);

  it('a fila por pessoa é do banco: dois servidores esperam a mesma trava e só um grava a senha', async () => {
    const other = await buildTestApp({
      DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', RATE_LIMIT_MAX: '1000',
    });
    const holder = await db.connect();
    try {
      const [target, second] = [await company(), await company()];
      const user = await person('pending');
      await link(user.id, target, 'invited');
      await link(user.id, second, 'invited');
      const tokens = [await invite(user, target), await invite(user, second)];
      const passwords = [FIRST_PASSWORD, SECOND_PASSWORD];
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dz23:account:${user.id}`]);

      const pending = Promise.all([context, other].map((server, index) => post(
        `/api/auth/invitations/${tokens[index]!}/accept`, { acceptTerms: true, password: passwords[index]! }, {}, server,
      )));
      const waiting = async () => (await db.query(
        `SELECT count(DISTINCT waiter.pid)::int AS total FROM pg_locks waiter
           JOIN pg_locks held ON held.locktype = 'advisory' AND held.granted AND held.database = waiter.database
            AND held.classid = waiter.classid AND held.objid = waiter.objid AND held.objsubid = waiter.objsubid
          WHERE waiter.locktype = 'advisory' AND NOT waiter.granted AND held.pid = $1`,
        [(holder as unknown as { processID: number }).processID],
      )).rows[0].total as number;
      await vi.waitFor(async () => expect(await waiting()).toBe(2), { timeout: 8_000, interval: 50 });
      expect((await state(user.id, target)).credential).toBeUndefined();
      await holder.query('COMMIT');

      const answers = await pending;
      expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 404]);
      const winner = answers.findIndex((answer) => answer.statusCode === 200);
      expect((await login(user.email, passwords[winner]!)).statusCode).toBe(200);
      expect((await login(user.email, passwords[1 - winner]!)).statusCode).toBe(401);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
      await other.close();
    }
  }, 60_000);

  it('se o vínculo não pode ser ativado, nem a senha nem o uso do convite ficam gravados', async () => {
    const target = await company();
    const user = await person('pending');
    await link(user.id, target, 'suspended');
    const token = await invite(user, target);
    const before = await state(user.id, target);

    const refused = await accept(token, { password: FIRST_PASSWORD });

    expect(refused.statusCode, refused.body).toBe(403);
    expect(await state(user.id, target)).toEqual(before);
  }, 60_000);

  it('quem tem conta e não participa de nenhuma empresa aceita o convite ao entrar', async () => {
    const target = await company();
    const [user, other] = [await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD)];
    await link(user.id, target, 'invited');
    const token = await invite(user, target);

    expect((await login(user.email, SECOND_PASSWORD, { invitationToken: token })).statusCode).toBe(401);
    expect((await login(other.email, FIRST_PASSWORD, { invitationToken: token })).statusCode).not.toBe(200);
    expect(await state(user.id, target)).toMatchObject({ membership: 'invited', openInvitations: 1 });

    const entered = await login(user.email, FIRST_PASSWORD, { invitationToken: token });
    expect(entered.statusCode, entered.body).toBe(200);
    expect(await state(user.id, target)).toMatchObject({ membership: 'active', openInvitations: 0 });
  }, 60_000);

  async function preparedAccount() {
    const target = await company();
    const user = await person('pending');
    await link(user.id, target, 'invited');
    expect((await accept(await invite(user, target), { password: FIRST_PASSWORD })).statusCode).toBe(200);
    const session = await signedIn(user.email, FIRST_PASSWORD);
    await db.query(
      "INSERT INTO user_passkeys (id, user_id, credential_id, public_key, device_type, name) VALUES ($1, $2, $3, 'chave', 'singleDevice', 'Aparelho')",
      [randomUUID(), user.id, randomUUID()],
    );
    return { target, user, session };
  }
  const passkeys = async (userId: string) => (await db.query('SELECT 1 FROM user_passkeys WHERE user_id = $1', [userId])).rowCount;

  it('entrar com o Google derruba senha, sessões e chaves de acesso criadas antes', async () => {
    const { target, user, session } = await preparedAccount();
    google.identity = { subject: `sub-${user.id}`, email: user.email, name: 'Pessoa' };

    const entered = await post('/api/auth/google', { credential: `google-${'x'.repeat(120)}`, acceptTerms: true }, { origin: context.config.get('APP_PUBLIC_URL') });

    expect(entered.statusCode, entered.body).toBe(200);
    expect(await me(session.accessToken)).toBe(401);
    expect(await me(entered.json().data.accessToken)).toBe(200);
    expect((await login(user.email, FIRST_PASSWORD)).statusCode).not.toBe(200);
    expect(await state(user.id, target)).toMatchObject({ activeSessions: 1, credential: { status: 'revoked', email_verified: true } });
    expect(await passkeys(user.id)).toBe(0);
  }, 60_000);

  it('a recuperação grava a senha e encerra as sessões juntas; o segundo uso do link não vale', async () => {
    const { target, user, session } = await preparedAccount();
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await context.app.accountFlows.seedPasswordResetForTest({ token, userId: user.id });

    const answers = await Promise.all([FIRST_PASSWORD, SECOND_PASSWORD].map((password) => post('/api/auth/password/reset/confirm', { token, password: `${password}!` })));

    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 400]);
    expect(await me(session.accessToken)).toBe(401);
    expect(await state(user.id, target)).toMatchObject({ activeSessions: 0, credential: { password_version: 2, status: 'active', email_verified: true } });
    expect(await passkeys(user.id)).toBe(0);
  }, 60_000);

  it('a troca de senha encerra as outras sessões e mantém a atual', async () => {
    const target = await company();
    const user = await person('active', FIRST_PASSWORD);
    await link(user.id, target, 'active');
    const other = await signedIn(user.email, FIRST_PASSWORD);
    const current = await signedIn(user.email, FIRST_PASSWORD);

    const changed = await post('/api/auth/password/change', { currentPassword: FIRST_PASSWORD, newPassword: SECOND_PASSWORD }, {
      origin: context.config.get('APP_PUBLIC_URL'), authorization: `Bearer ${current.accessToken}`,
    });

    expect(changed.statusCode, changed.body).toBe(200);
    expect(await me(other.accessToken)).toBe(401);
    expect(await me(current.accessToken)).toBe(200);
    expect(await state(user.id, target)).toMatchObject({ activeSessions: 1, credential: { password_version: 2 } });
  }, 60_000);

  it('mudar o vínculo encerra as sessões e desliga as chaves de API da pessoa', async () => {
    const [target, elsewhere] = [await company(), await company()];
    const [owner, admin] = [await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD)];
    await link(owner.id, target, 'active', 'tenant_owner');
    await link(admin.id, target, 'active', 'tenant_admin');
    const [ownerSession, adminSession] = [await signedIn(owner.email, FIRST_PASSWORD), await signedIn(admin.email, FIRST_PASSWORD)];
    // A sessão da mesma pessoa em outro inquilino não é desta empresa.
    const otherSession = randomUUID();
    await db.query(
      "INSERT INTO auth_sessions (id, user_id, tenant_id, company_id, role, status, refresh_token_version, expires_at) VALUES ($1, $2, $3, $4, 'operator', 'active', 1, now() + interval '1 day')",
      [otherSession, admin.id, elsewhere.tenantId, elsewhere.companyId],
    );
    const keyFor = (actorId: string) => context.app.developerApiKeys.create({
      ...target, actorId, requestId: 'teste', name: 'Chave', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
    });
    const useKey = (token: string) => context.app.developerApiKeys.authenticate({ token, sourceIp: '127.0.0.1', permission: 'modules:read', requestId: 'teste' });
    const [hers, other] = [await keyFor(admin.id), await keyFor(owner.id)];
    await useKey(hers.oneTimeToken);

    const changed = await context.app.inject({
      method: 'PATCH', url: `/api/users/${admin.id}/membership`, payload: { status: 'suspended' },
      headers: { ...browser, authorization: `Bearer ${ownerSession.accessToken}` },
    });

    expect(changed.statusCode, changed.body).toBe(200);
    expect(await me(adminSession.accessToken)).toBe(401);
    expect((await db.query("SELECT id FROM auth_sessions WHERE user_id = $1 AND status = 'active'", [admin.id])).rows).toEqual([{ id: otherSession }]);
    await expect(useKey(hers.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    await useKey(other.oneTimeToken);
    expect(await me(ownerSession.accessToken)).toBe(200);
  }, 60_000);

  it('o cadastro responde igual para e-mail novo e para e-mail que já tem conta', async () => {
    const known = await person('active', FIRST_PASSWORD);
    const stored = async () => (await db.query('SELECT * FROM user_credentials WHERE user_id = $1', [known.id])).rows;
    const before = await stored();
    const uuid = /^[0-9a-f-]{36}$/u;
    const answer = async (email: string) => {
      const response = await post('/api/auth/register', { email, password: SECOND_PASSWORD, name: 'Nome Qualquer' });
      const body = response.json();
      expect(body.data?.user, response.body).toMatchObject({ userId: expect.stringMatching(uuid), email });
      expect(body.data.user.userId).not.toBe(known.id);
      return { status: response.statusCode, body: { ...body, requestId: '', timestamp: '', data: { ...body.data, user: { ...body.data.user, userId: '', email: '' } } } };
    };
    expect(await answer(known.email)).toEqual(await answer(`${randomUUID()}@example.com`));
    expect(await stored()).toEqual(before);
  }, 60_000);
});