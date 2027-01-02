import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { Argon2PasswordVerifier, accountChangesFor, PostgresSecondFactorRequestRepository } from '../api/src/auth/index.js';
import { base32Decode, hotp, totpServiceFor } from '../api/src/auth/totp/index.js';
import { DeveloperApiKeyService } from '../api/src/developer/developer-api-key.service.js';
import { hasPendingAccessReview } from '../api/src/auth/session-audit/email-proof-review.js';
import { runPlatformOwnerAccessReviewCommand } from '../scripts/platform-owner-access-review.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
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
const RELEASE = { decision: 'release', reason: 'Falei com a pessoa e conferi o cadastro', identityCheck: 'phone_call' } as const;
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
    expect((await login(other.email, FIRST_PASSWORD, { invitationToken: token })).statusCode).toBe(401);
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
    await addPasskey(user.id);
    return { target, user, session };
  }
  const addPasskey = (userId: string) => db.query(
    "INSERT INTO user_passkeys (id, user_id, credential_id, public_key, device_type, name) VALUES ($1, $2, $3, 'chave', 'singleDevice', 'Aparelho')",
    [randomUUID(), userId, randomUUID()],
  );
  const passkeys = async (userId: string) => (await db.query('SELECT 1 FROM user_passkeys WHERE user_id = $1', [userId])).rowCount;

  it('entrar com o Google derruba senha, sessões e chaves de acesso criadas antes', async () => {
    const { target, user, session } = await preparedAccount();
    google.identity = { subject: `sub-${user.id}`, email: user.email, name: 'Pessoa' };

    const entered = await post('/api/auth/google', { credential: `google-${'x'.repeat(120)}`, acceptTerms: true }, { origin: context.config.get('APP_PUBLIC_URL') });

    expect(entered.statusCode, entered.body).toBe(200);
    expect(await me(session.accessToken)).toBe(401);
    expect(await me(entered.json().data.accessToken)).toBe(200);
    expect((await login(user.email, FIRST_PASSWORD)).statusCode).toBe(401);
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

  async function secondFactorFor(user: { id: string; email: string }): Promise<string[]> {
    const service = totpServiceFor(context.app);
    const { otpauthUrl } = await service.beginSetup(user.id, user.email);
    const secret = base32Decode(new URL(otpauthUrl).searchParams.get('secret') ?? '');
    return (await service.confirmSetup(user.id, hotp(secret, Math.floor(Date.now() / 30_000)))).recoveryCodes;
  }
  const secondFactor = async (userId: string) => (await db.query('SELECT 1 FROM user_totp WHERE user_id = $1 AND confirmed_at IS NOT NULL', [userId])).rowCount;
  const audited = async (userId: string) => (await db.query(
    "SELECT reason_code FROM auth_session_audit_events WHERE user_id = $1 AND action IN ('credential_removed', 'second_factor_request') ORDER BY reason_code", [userId],
  )).rows.map((row) => row.reason_code as string);
  const notices = async (email: string) => (await db.query(
    "SELECT 1 FROM dz23_api.auth_password_reset_request_outbox WHERE recipient_email = $1 AND delivery_kind = 'security_notice'", [email],
  )).rowCount;
  async function resetLink(userId: string): Promise<string> {
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await context.app.accountFlows.seedPasswordResetForTest({ token, userId });
    return token;
  }
  const createKey = (target: Company, actorId: string) => context.app.developerApiKeys.create({
    ...target, actorId, requestId: 'teste', name: 'Chave', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
  });
  const useKey = (token: string) => context.app.developerApiKeys.authenticate({ token, sourceIp: '127.0.0.1', permission: 'modules:read', requestId: 'teste' });

  it('recuperação com segundo fator: pede o código, mantém o segundo fator e suspende as chaves de API em todas as empresas', async () => {
    const [target, second] = [await company(), await company()];
    const [user, colleague] = [await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD)];
    await link(user.id, target, 'active');
    const [recovery] = await secondFactorFor(user);
    const keys = [await createKey(target, user.id), await createKey(second, user.id)];
    const other = await createKey(target, colleague.id);
    const token = await resetLink(user.id);

    const asked = await post('/api/auth/password/reset/confirm', { token, password: SECOND_PASSWORD });
    expect(asked.statusCode, asked.body).toBe(403);
    expect((await post('/api/auth/password/reset/confirm', { token, password: SECOND_PASSWORD, code: '000000' })).statusCode).toBe(400);
    expect((await db.query('SELECT failed_attempts FROM user_totp WHERE user_id = $1', [user.id])).rows).toEqual([{ failed_attempts: 1 }]);
    const done = await post('/api/auth/password/reset/confirm', { token, password: SECOND_PASSWORD, code: recovery });

    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().data.suspendedApiKeys).toHaveLength(2);
    for (const key of keys) await expect(useKey(key.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    await useKey(other.oneTimeToken);
    // A chave espera o dono da empresa: nem a própria pessoa religa. Confirmada, a marca sai.
    const again = { ...target, id: keys[0]!.record.id, requestId: 'teste', active: true };
    await expect(context.app.developerApiKeys.toggle({ ...again, actorId: user.id })).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_OWNER_REQUIRED' });
    const waiting = async () => (await db.query('SELECT recovery_suspended_at IS NOT NULL AS waiting, active FROM developer_api_keys WHERE id = $1', [keys[0]!.record.id])).rows;
    expect(await waiting()).toEqual([{ waiting: true, active: false }]);
    await context.app.developerApiKeys.toggle({ ...again, actorId: colleague.id, byOwner: true });
    expect(await waiting()).toEqual([{ waiting: false, active: true }]);
    await useKey(keys[0]!.oneTimeToken);
    expect((await context.app.developerApiKeys.listActiveCreatedBy(user.id)).map(({ id }) => id)).toEqual([keys[0]!.record.id]);
    expect(await secondFactor(user.id)).toBe(1);
    expect((await login(user.email, SECOND_PASSWORD)).json().data).toMatchObject({ status: 'totp_required' });
    expect(await audited(user.id)).toEqual(['API_KEYS_SUSPENDED', 'PASSWORD_REPLACED', 'RECOVERY_CODE_USED']);
    expect(await notices(user.email)).toBe(1);
  }, 60_000);

  it('o Google não tira o segundo fator de uma conta antiga com o e-mail não comprovado', async () => {
    const { user, session } = await preparedAccount();
    await secondFactorFor(user);
    google.identity = { subject: `sub-${user.id}`, email: user.email, name: 'Pessoa' };

    const entered = await post('/api/auth/google', { credential: `google-${'x'.repeat(120)}`, acceptTerms: true }, { origin: context.config.get('APP_PUBLIC_URL') });

    expect(entered.statusCode, entered.body).toBe(200);
    expect(entered.json().data).toMatchObject({ status: 'totp_required' });
    expect(entered.headers['set-cookie']).toBeUndefined();
    expect(await secondFactor(user.id)).toBe(1);
    expect(await passkeys(user.id)).toBe(0);
    expect(await me(session.accessToken)).toBe(401);
    expect(await audited(user.id)).toEqual(['PASSKEYS_BEFORE_EMAIL_PROOF', 'PASSWORD_BEFORE_EMAIL_PROOF']);
    // Um pelos dados que caíram, outro pela entrada com o Google que passou a valer.
    expect(await notices(user.email)).toBe(2);
  }, 60_000);

  it('quem não reconhece o segundo fator deixa um pedido só; só a administração master o vê e resolve', async () => {
    const target = await company();
    const user = await person('active', FIRST_PASSWORD);
    await link(user.id, target, 'active');
    await secondFactorFor(user);
    await addPasskey(user.id);
    const key = await createKey(target, user.id);
    const challengeId = (await login(user.email, FIRST_PASSWORD)).json().data.challengeId as string;
    const answers = await Promise.all([1, 2, 3].map(() => post('/api/auth/second-factor-requests', { challengeId })));
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200, 200]);
    expect((await db.query('SELECT origin, status FROM auth_second_factor_requests WHERE user_id = $1', [user.id])).rows).toEqual([{ origin: 'login', status: 'open' }]);
    expect(await secondFactor(user.id)).toBe(1);

    const seenBy = async (userId: string) => (await context.app.database.withCredentialUserId(userId, (tx) => tx.execute(sql`SELECT id FROM auth_second_factor_requests WHERE user_id = ${user.id}::uuid`))).rows.length;
    expect(await seenBy(randomUUID())).toBe(0);
    const accounts = accountChangesFor(context.app);
    const request = (await accounts.listSecondFactorRequests('master')).find((item) => item.userId === user.id)!;
    expect(request).toMatchObject({ email: user.email, emailVerified: true, origin: 'login' });

    const resolved = await Promise.allSettled([1, 2].map(() => accounts.resolveSecondFactorRequest({ id: request.id, platformActorId: 'master', ...RELEASE })));
    expect(resolved.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await db.query('SELECT status, resolved_by, reason, identity_check FROM auth_second_factor_requests WHERE user_id = $1', [user.id])).rows)
      .toEqual([{ status: 'released', resolved_by: 'master', reason: RELEASE.reason, identity_check: 'phone_call' }]);
    expect(await secondFactor(user.id)).toBe(0);
    expect(await audited(user.id)).toEqual(['API_KEYS_SUSPENDED', 'PASSKEYS_RETIRED', 'PASSWORD_RETIRED', 'SECOND_FACTOR_RELEASED', 'SECOND_FACTOR_REQUEST_OPENED', 'SECOND_FACTOR_REQUEST_RELEASED']);
    expect((await login(user.email, FIRST_PASSWORD)).statusCode).toBe(401);
    expect(await passkeys(user.id)).toBe(0);
    await expect(useKey(key.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    expect((await state(user.id, target)).activeSessions).toBe(0);
  }, 60_000);

  it('código aceito depois do pedido impede a liberação; o pedido novo, feito depois do código, vale', async () => {
    const accounts = accountChangesFor(context.app);
    const service = totpServiceFor(context.app);
    const open = async (userId: string) => (await accounts.listSecondFactorRequests('master')).filter((item) => item.userId === userId);
    const target = await company();
    const user = await person('active', FIRST_PASSWORD);
    await link(user.id, target, 'active');
    const { otpauthUrl } = await service.beginSetup(user.id, user.email);
    const secret = base32Decode(new URL(otpauthUrl).searchParams.get('secret') ?? '');
    const step = Math.floor(Date.now() / 30_000);
    const { recoveryCodes } = await service.confirmSetup(user.id, hotp(secret, step - 1));

    // O código é conferido sem passar pela rota que cancela o pedido.
    for (const code of [hotp(secret, step), recoveryCodes[0]!]) {
      await accounts.requestSecondFactorReview({ userId: user.id, origin: 'login' });
      const [request] = await open(user.id);
      await service.verifyCode(user.id, code);
      await expect(accounts.resolveSecondFactorRequest({ id: request!.id, platformActorId: 'master', ...RELEASE })).rejects.toMatchObject({ reason: 'request_answered' });
      expect(await open(user.id)).toEqual([]);
      expect(await secondFactor(user.id)).toBe(1);
      expect((await login(user.email, FIRST_PASSWORD)).json().data.status).toBe('totp_required');
    }

    await accounts.requestSecondFactorReview({ userId: user.id, origin: 'login' });
    const [stale] = await open(user.id);
    await service.verifyCode(user.id, recoveryCodes[1]!);
    await accounts.requestSecondFactorReview({ userId: user.id, origin: 'login' });
    const [fresh] = await open(user.id);
    expect(fresh!.id).not.toBe(stale!.id);
    await accounts.resolveSecondFactorRequest({ id: fresh!.id, platformActorId: 'master', ...RELEASE });
    expect(await secondFactor(user.id)).toBe(0);
  }, 60_000);

  it('pedido vencido, cancelado, recusado há pouco ou da própria pessoa não é liberado', async () => {
    const accounts = accountChangesFor(context.app);
    const open = async (userId: string) => (await accounts.listSecondFactorRequests('master')).find((item) => item.userId === userId);
    const ask = (userId: string) => accounts.requestSecondFactorReview({ userId, origin: 'login' });
    const history = async (userId: string) => (await db.query(
      'SELECT status, resolved_by, reason FROM auth_second_factor_requests WHERE user_id = $1 ORDER BY created_at', [userId],
    )).rows;
    const user = await person('active', FIRST_PASSWORD);
    await secondFactorFor(user);

    await ask(user.id);
    const first = (await open(user.id))!;
    await db.query("UPDATE auth_second_factor_requests SET created_at = now() - interval '7 days 1 minute' WHERE id = $1", [first.id]);
    expect(await open(user.id)).toBeUndefined();
    await expect(accounts.resolveSecondFactorRequest({ id: first.id, platformActorId: 'master', ...RELEASE })).rejects.toMatchObject({ reason: 'request_unavailable' });

    await ask(user.id);
    await accounts.cancelSecondFactorRequest(user.id);
    expect(await open(user.id)).toBeUndefined();

    await ask(user.id);
    const third = (await open(user.id))!;
    await expect(accounts.resolveSecondFactorRequest({ id: third.id, platformActorId: user.id, ...RELEASE })).rejects.toMatchObject({ reason: 'own_request' });
    await db.query("UPDATE user_totp SET confirmed_at = now() + interval '1 second' WHERE user_id = $1", [user.id]);
    await expect(accounts.resolveSecondFactorRequest({ id: third.id, platformActorId: 'master', ...RELEASE })).rejects.toMatchObject({ reason: 'request_outdated' });
    await accounts.resolveSecondFactorRequest({ id: third.id, platformActorId: 'master', decision: 'refuse', refusal: 'not_confirmed', reason: 'Não consegui conferir quem pediu' });

    await expect(ask(user.id)).rejects.toMatchObject({ reason: 'request_recently_refused' });
    const own = { status: 'cancelled', resolved_by: user.id, reason: null };
    expect(await history(user.id)).toEqual([own, own, { status: 'refused', resolved_by: 'master', reason: 'Não consegui conferir quem pediu' }]);
    await db.query("UPDATE auth_second_factor_requests SET resolved_at = now() - interval '24 hours 1 minute' WHERE id = $1", [third.id]);
    await ask(user.id);
    expect(await open(user.id)).toBeDefined();
    expect(await secondFactor(user.id)).toBe(1);
  }, 60_000);

  it('no banco: o link do e-mail e o Google não esperam pela recusa de quem tinha só a senha, até a terceira recusa', async () => {
    const accounts = accountChangesFor(context.app);
    const user = await person('active', FIRST_PASSWORD);
    await secondFactorFor(user);
    const ask = (origin: 'login' | 'google' | 'password_reset') => accounts.requestSecondFactorReview({ userId: user.id, origin });
    const open = async () => (await db.query("SELECT id, origin FROM auth_second_factor_requests WHERE user_id = $1 AND status = 'open'", [user.id])).rows as Array<{ id: string; origin: string }>;
    const refuse = async (refusal: 'not_confirmed' | 'not_recognized') => accounts.resolveSecondFactorRequest({
      id: (await open())[0]!.id, platformActorId: 'master', decision: 'refuse', refusal, reason: 'Motivo escrito na decisão',
    });

    await ask('login');
    await refuse('not_recognized');
    await ask('login');
    await refuse('not_confirmed');
    await expect(ask('login')).rejects.toMatchObject({ reason: 'request_recently_refused' });
    for (const origin of ['password_reset', 'google', 'password_reset'] as const) {
      await ask(origin);
      expect((await open()).map((item) => item.origin)).toEqual([origin]);
      await refuse('not_confirmed');
    }
    await expect(ask('google')).rejects.toMatchObject({ reason: 'request_recently_refused' });

    await db.query("UPDATE auth_second_factor_requests SET resolved_at = now() - interval '24 hours 1 minute' WHERE user_id = $1", [user.id]);
    await ask('login');
    await ask('google');
    expect((await open()).map((item) => item.origin)).toEqual(['google']);
    await ask('login');
    expect((await open()).map((item) => item.origin)).toEqual(['google']);
  }, 60_000);

  it('se o pedido aberto não pode ser cancelado, o segundo fator não fica ligado; repetir entrega os códigos', async () => {
    const target = await company();
    const user = await person('active', FIRST_PASSWORD);
    await link(user.id, target, 'active');
    const session = await signedIn(user.email, FIRST_PASSWORD);
    const headers = { origin: context.config.get('APP_PUBLIC_URL'), authorization: `Bearer ${session.accessToken}` };
    const setup = await post('/api/auth/totp/setup', { currentPassword: FIRST_PASSWORD }, headers);
    const secret = base32Decode(new URL(setup.json().data.otpauthUrl as string).searchParams.get('secret') ?? '');
    const confirm = () => post('/api/auth/totp/confirm', { code: hotp(secret, Math.floor(Date.now() / 30_000)) }, headers);

    const failing = vi.spyOn(PostgresSecondFactorRequestRepository.prototype, 'cancelOpen').mockRejectedValueOnce(new Error('falha de teste'));
    const failed = await confirm();
    failing.mockRestore();
    expect(failed.statusCode, failed.body).toBeGreaterThanOrEqual(500);
    expect(await secondFactor(user.id)).toBe(0);

    const done = await confirm();
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().data.recoveryCodes.length).toBeGreaterThan(0);
    expect(await secondFactor(user.id)).toBe(1);
  }, 60_000);

  it('origem, dono e data do pedido não mudam depois de gravados', async () => {
    const user = await person('active', FIRST_PASSWORD);
    await secondFactorFor(user);
    await accountChangesFor(context.app).requestSecondFactorReview({ userId: user.id, origin: 'login' });
    const cancel = "status = 'cancelled', resolved_at = now(), resolved_by = user_id::text";
    const run = (statement: string) => context.app.database.withCredentialUserId(user.id, (tx) => tx.execute(sql.raw(statement)))
      .then(() => 'gravou', (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code);
    for (const column of ["origin = 'password_reset'", "created_at = now() - interval '6 days'", `user_id = '${randomUUID()}'`, 'id = gen_random_uuid()']) {
      expect(await run(`UPDATE auth_second_factor_requests SET ${cancel}, ${column} WHERE user_id = '${user.id}'`), column).toBe('42501');
    }
    expect(await run(`UPDATE auth_second_factor_requests SET ${cancel}, reason = 'Outro motivo escrito' WHERE user_id = '${user.id}'`)).not.toBe('gravou');
    expect(await run(`INSERT INTO auth_second_factor_requests (id, user_id, origin, status, created_at) VALUES (gen_random_uuid(), '${user.id}', 'login', 'open', now())`)).toBe('42501');
    expect((await db.query('SELECT origin, status FROM auth_second_factor_requests WHERE user_id = $1', [user.id])).rows).toEqual([{ origin: 'login', status: 'open' }]);
    expect(await run(`UPDATE auth_second_factor_requests SET ${cancel} WHERE user_id = '${user.id}'`)).toBe('gravou');
  }, 60_000);

  it('na tabela de pedidos a pessoa só cancela o próprio; decisão exige motivo e a conferência', async () => {
    const [user, other] = [await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD)];
    for (const item of [user, other]) {
      await secondFactorFor(item);
      await accountChangesFor(context.app).requestSecondFactorReview({ userId: item.id, origin: 'login' });
    }
    const database = context.app.database;
    const failure = (work: Promise<unknown>) => work.then(() => 'gravou', (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code);
    const own = (set: string, target = user.id) => database.withCredentialUserId(user.id, (tx) => tx.execute(
      sql`UPDATE auth_second_factor_requests SET ${sql.raw(set)} WHERE user_id = ${target}::uuid RETURNING id`,
    ));
    const master = (set: string, actor = 'master') => database.withPlatformScope(actor, (tx) => tx.execute(
      sql`UPDATE auth_second_factor_requests SET ${sql.raw(set)}, resolved_at = now(), resolved_by = ${actor} WHERE user_id = ${user.id}::uuid RETURNING id`,
    ));
    const reason = "reason = 'Falei com a pessoa'";

    expect(await failure(own(`status = 'released', resolved_at = now(), resolved_by = user_id::text, ${reason}, identity_check = 'phone_call'`))).toBe('42501');
    expect((await own("status = 'cancelled', resolved_at = now(), resolved_by = user_id::text", other.id)).rows).toEqual([]);
    expect(await failure(master("status = 'refused', refusal = 'not_confirmed'"))).toBe('23514');
    expect(await failure(master(`status = 'refused', ${reason}`))).toBe('23514');
    expect(await failure(master(`status = 'released', ${reason}`))).toBe('23514');
    expect(await failure(master(`status = 'refused', refusal = 'not_confirmed', ${reason}`, user.id))).toBe('23514');
    expect((await own("status = 'cancelled', resolved_at = now(), resolved_by = user_id::text")).rows).toHaveLength(1);
  }, 60_000);

  it('ligar o segundo fator exige a sessão ainda ativa e conta o código errado', async () => {
    const target = await company();
    const user = await person('active', FIRST_PASSWORD);
    await link(user.id, target, 'active');
    const session = await signedIn(user.email, FIRST_PASSWORD);
    const headers = { origin: context.config.get('APP_PUBLIC_URL'), authorization: `Bearer ${session.accessToken}` };
    const setup = await post('/api/auth/totp/setup', { currentPassword: FIRST_PASSWORD }, headers);
    expect(setup.statusCode, setup.body).toBe(200);

    expect((await post('/api/auth/totp/confirm', { code: '000000' }, headers)).statusCode).toBe(400);
    expect((await db.query('SELECT failed_attempts FROM user_totp WHERE user_id = $1', [user.id])).rows).toEqual([{ failed_attempts: 1 }]);
    await expect(accountChangesFor(context.app).enrollCredential({ userId: user.id, sessionId: randomUUID(), notice: { event: 'second_factor_enabled' } }, async () => 'gravou'))
      .rejects.toMatchObject({ reason: 'session_ended' });

    const secret = base32Decode(new URL(setup.json().data.otpauthUrl as string).searchParams.get('secret') ?? '');
    const confirmed = await post('/api/auth/totp/confirm', { code: hotp(secret, Math.floor(Date.now() / 30_000)) }, headers);
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(await secondFactor(user.id)).toBe(1);
  }, 60_000);

  it('vínculo, sessões e chaves mudam juntos: se uma etapa falha, nada muda', async () => {
    const target = await company();
    const [owner, admin] = [await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD)];
    await link(owner.id, target, 'active', 'tenant_owner');
    await link(admin.id, target, 'active', 'tenant_admin');
    const [ownerSession, adminSession] = [await signedIn(owner.email, FIRST_PASSWORD), await signedIn(admin.email, FIRST_PASSWORD)];
    const key = await createKey(target, admin.id);
    const suspend = () => context.app.inject({
      method: 'PATCH', url: `/api/users/${admin.id}/membership`, payload: { status: 'suspended' },
      headers: { ...browser, authorization: `Bearer ${ownerSession.accessToken}` },
    });

    const failing = vi.spyOn(DeveloperApiKeyService.prototype, 'revokeCreatedBy').mockRejectedValueOnce(new Error('falha de teste'));
    expect((await suspend()).statusCode).toBe(500);
    failing.mockRestore();
    expect((await state(admin.id, target)).membership).toBe('active');
    expect(await me(adminSession.accessToken)).toBe(200);
    await useKey(key.oneTimeToken);

    const done = await suspend();
    expect(done.statusCode, done.body).toBe(200);
    expect(await me(adminSession.accessToken)).toBe(401);
    await expect(useKey(key.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
  }, 60_000);

  it('convites repetidos ao mesmo tempo: fica um só aberto por pessoa e empresa', async () => {
    const [target, elsewhere] = [await company(), await company()];
    const [user, other] = [await person('pending'), await person('pending')];
    await invite(user, elsewhere);
    await invite(other, target);
    await Promise.all([1, 2, 3].map(() => invite(user, target)));

    const open = async (userId: string, where: Company) => (await db.query(
      "SELECT 1 FROM auth_team_invitations WHERE user_id = $1 AND company_id = $2 AND status = 'pending'", [userId, where.companyId],
    )).rowCount;
    expect(await Promise.all([open(user.id, target), open(user.id, elsewhere), open(other.id, target)])).toEqual([1, 1, 1]);
  }, 60_000);

  it('a migração vale para toda conta que aceitou convite: marca quem não comprovou o e-mail depois e retira chaves de acesso e sessões', async () => {
    const target = await company();
    const people = {
      master: await person('active', FIRST_PASSWORD),
      masterSemDecisao: await person('active', FIRST_PASSWORD),
      semConvite: await person('active', FIRST_PASSWORD),
      convite: await person('active', FIRST_PASSWORD),
      conviteAberto: await person('active', FIRST_PASSWORD),
      google: await person('active', FIRST_PASSWORD),
      linkDepois: await person('active', FIRST_PASSWORD),
      linkAntes: await person('active', FIRST_PASSWORD),
      linkSemUso: await person('active', FIRST_PASSWORD),
      contratacaoDepois: await person('active', FIRST_PASSWORD),
    };
    const masters = [people.master.id, people.masterSemDecisao.id];
    for (const id of masters) await link(id, target, 'active', 'platform_owner');
    const accepted = async (userId: string, consumedAt: string | null) => db.query(
      `INSERT INTO auth_team_invitations (id, token_hash, tenant_id, company_id, user_id, invited_email_hash, invited_by_user_id, role, status, expires_at, consumed_at)
       VALUES ($1, $2, $3, $4, $5, 'h', $6, 'operator', $7, now(), $8)`,
      [randomUUID(), randomUUID(), target.tenantId, target.companyId, userId, randomUUID(), consumedAt ? 'accepted' : 'pending', consumedAt],
    );
    for (const [name, user] of Object.entries(people)) {
      if (name !== 'semConvite') await accepted(user.id, name === 'conviteAberto' ? null : '2026-12-10T12:00:00Z');
    }
    const usedLink = (userId: string, consumedAt: string | null) => db.query(
      `INSERT INTO auth_password_reset_tokens (id, user_id, token_hash, status, attempts, max_attempts, expires_at, consumed_at)
       VALUES ($1, $2, $3, 'consumed', 1, 5, now(), $4)`, [randomUUID(), userId, randomUUID(), consumedAt],
    );
    await usedLink(people.linkDepois.id, '2026-12-11T12:00:00Z');
    await usedLink(people.linkAntes.id, '2026-12-09T12:00:00Z');
    await usedLink(people.linkSemUso.id, null);
    await db.query(
      `INSERT INTO billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug, plan_code, "interval", status, user_id, setup_token_consumed_at)
       VALUES ($1, $2, $3, 'Pessoa', 'Empresa', $2, $2, 'starter', 'monthly', 'provisioned', $4, '2026-12-11T12:00:00Z')`,
      [randomUUID(), `cs-${randomUUID()}`, people.contratacaoDepois.email, people.contratacaoDepois.id],
    );
    const subject = `sub-${people.google.id}`;
    await context.app.database.withFederatedSubject(subject, (tx) => tx.execute(sql`
      INSERT INTO google_auth_identities (id, user_id, subject, email) VALUES (${randomUUID()}::uuid, ${people.google.id}::uuid, ${subject}, ${people.google.email})
    `));
    for (const user of Object.values(people)) {
      await addPasskey(user.id);
      await db.query(
        "INSERT INTO auth_sessions (id, user_id, tenant_id, role, status, refresh_token_version, expires_at) VALUES ($1, $2, $3, 'operator', 'active', 1, now() + interval '1 day')",
        [randomUUID(), user.id, target.tenantId],
      );
    }
    const file = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8');
    const script = file('20261229000100_seg_email_comprovado_na_credencial.sql');
    const effect = script.slice(script.indexOf('UPDATE public.user_credentials'), script.indexOf('SET LOCAL search_path TO DEFAULT;'));
    const down = file('down/20261229000100_seg_email_comprovado_na_credencial.sql');
    const record = down.slice(down.indexOf('INSERT INTO public.auth_session_audit_events'), down.indexOf('ALTER TABLE public.user_credentials DROP COLUMN'));

    // Numa transação desfeita no fim: as contas dos outros testes não mudam.
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const before = await client.query('SELECT user_id, password_hash, status FROM user_credentials ORDER BY user_id');
      await client.query(effect);
      const marked = await client.query('SELECT user_id FROM user_credentials WHERE user_id = ANY($1::uuid[]) AND NOT email_verified', [Object.values(people).map((user) => user.id)]);
      expect(marked.rows.map((row) => row.user_id as string).sort()).toEqual([people.convite.id, people.google.id, people.linkAntes.id, people.linkSemUso.id].sort());
      const untouched = [people.semConvite.id, people.conviteAberto.id].sort();
      const ids = Object.values(people).map((user) => user.id);
      const kept = async (query: string) => (await client.query(query, [ids])).rows.map((row) => row.user_id as string).sort();
      expect(await kept('SELECT user_id FROM user_passkeys WHERE user_id = ANY($1::uuid[])')).toEqual([...untouched, ...masters].sort());
      expect(await kept("SELECT user_id FROM auth_sessions WHERE user_id = ANY($1::uuid[]) AND status = 'active'")).toEqual(untouched);
      const changed = ids.filter((id) => !untouched.includes(id)).sort();
      expect(await kept("SELECT user_id FROM auth_session_audit_events WHERE user_id = ANY($1::uuid[]) AND reason_code = 'PASSKEYS_BEFORE_EMAIL_PROOF'")).toEqual(changed.filter((id) => !masters.includes(id)));
      expect(await kept("SELECT user_id FROM auth_session_audit_events WHERE user_id = ANY($1::uuid[]) AND reason_code = 'SECURITY_UPDATE'")).toEqual(changed);
      expect((await client.query('SELECT user_id, password_hash, status FROM user_credentials ORDER BY user_id')).rows).toEqual(before.rows);

      // Uma pessoa comprova, cadastra a chave e entra; a volta registra e a nova ida não mexe nela nem apaga a comprovação.
      const proven = people.convite.id;
      await client.query('UPDATE user_credentials SET email_verified = true WHERE user_id = $1', [proven]);
      const enter = async (userId: string) => {
        await client.query("INSERT INTO user_passkeys (id, user_id, credential_id, public_key, device_type, name) VALUES ($1, $2, $3, 'chave', 'singleDevice', 'Novo')", [randomUUID(), userId, randomUUID()]);
        await client.query("INSERT INTO auth_sessions (id, user_id, tenant_id, role, status, refresh_token_version, expires_at) VALUES ($1, $2, $3, 'operator', 'active', 1, now() + interval '1 day')", [randomUUID(), userId, target.tenantId]);
      };
      await enter(proven);
      await enter(people.linkAntes.id);
      // As contas master ficam anotadas para conferência, uma vez só. Uma recebe a decisão; a outra deixa a administração sem ela.
      await client.query(effect);
      expect(await kept("SELECT user_id FROM auth_session_audit_events WHERE user_id = ANY($1::uuid[]) AND reason_code = 'EMAIL_PROOF_REVIEW_PENDING'")).toEqual([...masters].sort());
      await client.query(
        "INSERT INTO auth_session_audit_events (id, user_id, action, status, reason_code, request_id) VALUES ($1, $2, 'session_validated', 'success', 'EMAIL_PROOF_RECORDED', 'manter: Maria')",
        [randomUUID(), people.master.id],
      );
      for (const table of ['tenant_memberships', 'company_memberships']) await client.query(`UPDATE ${table} SET role = 'operator' WHERE user_id = ANY($1::text[])`, [masters]);
      await client.query('UPDATE user_credentials SET email_verified = true WHERE user_id = $1', [proven]);
      await enter(proven);
      await client.query(record);
      expect(await kept("SELECT DISTINCT user_id FROM auth_session_audit_events WHERE user_id = ANY($1::uuid[]) AND reason_code = 'EMAIL_PROOF_RECORDED'")).not.toContain(people.masterSemDecisao.id);
      await client.query('UPDATE user_credentials SET email_verified = true');
      await client.query(effect);
      const situation = async (userId: string) => (await client.query(
        `SELECT email_verified, (SELECT count(*)::int FROM user_passkeys WHERE user_id = $1) AS chaves,
                (SELECT count(*)::int FROM auth_sessions WHERE user_id = $1 AND status = 'active') AS sessoes
           FROM user_credentials WHERE user_id = $1`, [userId],
      )).rows[0];
      expect(await situation(proven)).toEqual({ email_verified: true, chaves: 1, sessoes: 1 });
      expect(await situation(people.master.id)).toMatchObject({ email_verified: true, chaves: 1 });
      expect(await situation(people.masterSemDecisao.id)).toEqual({ email_verified: false, chaves: 0, sessoes: 0 });
      expect(await situation(people.linkAntes.id)).toEqual({ email_verified: false, chaves: 0, sessoes: 0 });

      // Um convite aceito depois da volta deixa de estar coberto pelo registro.
      await client.query("UPDATE auth_team_invitations SET consumed_at = now() + interval '1 minute' WHERE user_id = $1", [proven]);
      await client.query(effect);
      expect(await situation(proven)).toEqual({ email_verified: false, chaves: 0, sessoes: 0 });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 60_000);

  it('o comando do servidor lista toda conta anotada, mesmo fora da administração, e sai com erro até a última decisão', async () => {
    const target = await company();
    const [master, former, common] = [await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD), await person('active', FIRST_PASSWORD)];
    await link(master.id, target, 'active', 'platform_owner');
    await link(former.id, target, 'active');
    await link(common.id, target, 'active');
    for (const user of [master, former]) {
      await db.query("INSERT INTO auth_session_audit_events (id, user_id, action, status, reason_code) VALUES ($1, $2, 'session_validated', 'success', 'EMAIL_PROOF_REVIEW_PENDING')", [randomUUID(), user.id]);
    }
    const pending = () => hasPendingAccessReview(context.app.database, 'master');
    expect(await pending()).toBe(true);
    const visible = await context.app.database.withCredentialUserId(master.id, (tx) => tx.execute(sql`SELECT id FROM auth_session_audit_events WHERE reason_code = 'EMAIL_PROOF_REVIEW_PENDING'`));
    expect(visible.rows).toEqual([]);
    for (const user of [master, common]) {
      await db.query(
        `INSERT INTO auth_team_invitations (id, token_hash, tenant_id, company_id, user_id, invited_email_hash, invited_by_user_id, role, status, expires_at, consumed_at)
         VALUES ($1, $2, $3, $4, $5, 'h', $6, 'operator', 'accepted', now(), now())`,
        [randomUUID(), randomUUID(), target.tenantId, target.companyId, user.id, randomUUID()],
      );
      await addPasskey(user.id);
    }
    await secondFactorFor(master);
    const key = await createKey(target, master.id);
    const printed: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((text: string) => { printed.push(text); });
    vi.spyOn(console, 'error').mockImplementation((text: string) => { printed.push(text); });
    const env = validEnv({ DATABASE_URL: databaseUrl, DATABASE_MIGRATION_URL: migrationDatabaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' });
    const command = async (...argv: string[]) => ({ code: await runPlatformOwnerAccessReviewCommand(env, argv), output: printed.splice(0).join('') });
    const listed = async () => (JSON.parse((await command()).output).contas as Array<Record<string, unknown>>).filter((account) => [master.id, former.id, common.id].includes(account.id as string));

    expect((await command()).code).toBe(2);
    const [account, demoted, ...others] = await listed();
    expect(others).toEqual([]);
    expect(demoted).toMatchObject({ id: former.id, master: false, pendente: true });
    expect(account).toMatchObject({ id: master.id, master: true, pendente: true, segundoFator: true, ultimaDecisao: null, chaves: [expect.objectContaining({ nome: 'Aparelho' })] });
    expect(JSON.stringify(account)).not.toContain(master.email);

    for (const argv of [['--manter', master.id], ['--apagar', master.id, '--operador', 'Maria'], ['--encerrar', common.id, '--operador', 'Maria']]) {
      expect((await command(...argv)).code, argv.join(' ')).toBe(1);
    }
    // A decisão fica gravada; o código 2 diz que ainda falta outra conta.
    const first = await command('--manter', master.id, '--operador', 'Maria');
    expect([first.code, JSON.parse(first.output)]).toEqual([2, expect.objectContaining({ success: true, decisao: 'manter', pendentes: 1 })]);
    expect((await listed())[0]).toMatchObject({ pendente: false, ultimaDecisao: { por: 'manter: Maria' } });
    expect((await command('--manter', former.id, '--operador', 'Maria')).code).toBe(0);
    expect([(await command()).code, await pending()]).toEqual([0, false]);
    expect([await passkeys(master.id), await secondFactor(master.id)]).toEqual([1, 1]);

    const done = await command('--encerrar', master.id, '--operador', 'Maria');
    expect(done.code, done.output).toBe(0);
    expect([await passkeys(master.id), await secondFactor(master.id), await passkeys(common.id)]).toEqual([0, 0, 1]);
    expect((await state(master.id, target)).credential).toMatchObject({ status: 'revoked' });
    await expect(useKey(key.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    expect(await audited(master.id)).toEqual(['API_KEYS_SUSPENDED', 'PASSKEYS_RETIRED', 'PASSWORD_RETIRED', 'SECOND_FACTOR_RELEASED']);
    expect(await notices(master.email)).toBe(1);
    expect((await listed())[0]).toMatchObject({ chaves: [], segundoFator: false, ultimaDecisao: { por: 'encerrar: Maria' } });
    expect((await login(common.email, FIRST_PASSWORD)).statusCode).toBe(200);
  }, 60_000);
});
