import { afterEach, describe, expect, it, vi } from 'vitest';

import { Argon2PasswordVerifier, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

import type * as AuthModule from '../api/src/auth/index.js';

/*
 * Regras de posse da conta nas rotas públicas: convite, recuperação e troca de senha, entrada com Google.
 * Tudo pela rota HTTP, com os repositórios em memória. A versão contra o Postgres está em
 * account-access-ownership.integration.test.ts.
 */
const google = vi.hoisted(() => ({ identity: { subject: 'sub-1', email: 'pessoa@example.com', name: 'Pessoa' } }));
vi.mock('../api/src/auth/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof AuthModule>();
  return { ...original, verifyGoogleIdToken: vi.fn(async () => google.identity) };
});

const createdAt = '2026-07-02T00:00:00.000Z';
const FIRST_PASSWORD = 'Primeira#Senha2026';
const SECOND_PASSWORD = 'Segunda#Senha2026';
const THIRD_PASSWORD = 'Terceira#Senha2026';
const contexts: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

type Status = 'active' | 'pending';
type Link = { tenant: 1 | 2; status: 'active' | 'invited'; role?: 'manager' | 'operator' | 'tenant_owner' };

async function build(input: {
  status: Status;
  password?: string;
  links: Link[];
}) {
  const person = (id: string, status: Status) => ({
    id, email: `${id}@example.com`, status, profile: { displayName: `Nome de ${id}` }, createdAt, updatedAt: createdAt,
  });
  const credentials = new InMemoryCredentialRepository();
  const hasher = new Argon2PasswordVerifier();
  const save = async (userId: string, password: string) => credentials.savePasswordHash({
    userId, passwordHash: await hasher.hashPassword(password), passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active',
  });
  if (input.password) await save('pessoa', input.password);
  await save('outra', FIRST_PASSWORD);
  const links = [
    ...input.links.map((link) => ({ actorId: 'pessoa', ...link })),
    { actorId: 'outra', tenant: 1 as const, status: 'active' as const, role: 'manager' as const },
  ];
  const context = await buildTestApp({ GOOGLE_AUTH_CLIENT_ID: 'auth-client.apps.googleusercontent.com' }, {
    usersFallbackData: { users: [person('pessoa', input.status), person('outra', 'active')] },
    membershipFallbackData: {
      tenantMemberships: links.map((link) => ({
        actorId: link.actorId, tenantId: `tenant_${link.tenant}`, role: link.role ?? 'operator', status: link.status,
      })),
      companyMemberships: links.map((link) => ({
        actorId: link.actorId,
        tenantId: `tenant_${link.tenant}`,
        companyId: `company-${link.tenant}`,
        role: link.role === 'tenant_owner' ? 'manager' : link.role ?? 'operator',
        status: link.status,
      })),
    },
    credentialRepository: credentials,
  });
  contexts.push(context);
  return { ...context, credentials };
}

type Context = Awaited<ReturnType<typeof build>>;

async function invite(context: Context, token: string, tenant: 1 | 2): Promise<string> {
  const padded = token.padEnd(64, 'x');
  await context.app.accountFlows.seedTeamInvitationForTest({
    token: padded,
    tenantId: `tenant_${tenant}`,
    companyId: `company-${tenant}`,
    userId: 'pessoa',
    invitedEmail: 'pessoa@example.com',
    invitedByUserId: 'outra',
    role: 'operator',
  });
  return padded;
}

const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };

function accept(context: Context, token: string, payload: Record<string, unknown>, accessToken?: string) {
  return context.app.inject({
    method: 'POST',
    url: `/api/auth/invitations/${token}/accept`,
    headers: { ...browser, ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
    payload: { acceptTerms: true, ...payload },
  });
}

function login(context: Context, password: string, email = 'pessoa@example.com') {
  return context.app.inject({ method: 'POST', url: '/api/auth/login', headers: browser, payload: { email, password } });
}

async function signedIn(context: Context, password: string, email?: string) {
  const response = await login(context, password, email);
  expect(response.statusCode, response.body).toBe(200);
  const data = response.json().data as { accessToken: string; sessionId: string };
  const refresh = /dz23_rt=([^;]+)/u.exec(String(response.headers['set-cookie']))?.[1] ?? '';
  expect(refresh).not.toBe('');
  return { ...data, refresh };
}

async function me(context: Context, accessToken: string): Promise<number> {
  return (await context.app.inject({
    method: 'GET', url: '/api/auth/me', headers: { ...browser, authorization: `Bearer ${accessToken}` },
  })).statusCode;
}

async function refreshStatus(context: Context, session: { sessionId: string; refresh: string }): Promise<number> {
  return (await context.app.inject({
    method: 'POST',
    url: '/api/auth/refresh',
    headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL'), cookie: `dz23_rt=${session.refresh}` },
    payload: { sessionId: session.sessionId },
  })).statusCode;
}

async function resetPassword(context: Context, password: string) {
  const token = `redefinir-${password}`.padEnd(64, 'y').replace(/[^\w-]/gu, '_');
  await context.app.accountFlows.seedPasswordResetForTest({ token, userId: 'pessoa' });
  return context.app.inject({
    method: 'POST', url: '/api/auth/password/reset/confirm', headers: browser, payload: { token, password },
  });
}

function googleLogin(context: Context) {
  const rows: Array<Record<string, unknown>> = [];
  const node: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'limit', 'onConflictDoNothing', 'set']) node[method] = () => node;
  node.values = (value: Record<string, unknown>) => { rows.push(value); return node; };
  node.execute = async () => rows.slice(0, 1);
  const database = { select: () => node, insert: () => node, update: () => node };
  (context.app.database as unknown as { withFederatedSubject: unknown }).withFederatedSubject =
    async (_subject: string, run: (db: unknown) => Promise<unknown>) => run(database);
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/google',
    headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL') },
    payload: { credential: `google-${'x'.repeat(120)}`, acceptTerms: true },
  });
}

async function linkStatus(context: Context, tenant: 1 | 2): Promise<string | undefined> {
  const token = `tenant_${tenant}`;
  const { createTenantContext } = await import('../api/src/tenant/index.js');
  const scope = createTenantContext({
    identity: { tenantId: token, companyId: `company-${tenant}` },
    scope: 'company',
    source: 'system_operation',
    policy: { requireTenant: true, requireCompany: true, allowSystemOperation: true, allowedCompanyIds: [`company-${tenant}`] },
    systemOperation: true,
  });
  return (await context.app.membership.getCompanyMembership(scope, {
    tenantId: token, companyId: `company-${tenant}`, actorId: 'pessoa',
  }))?.status;
}

describe('aceite do convite: conta que já existe', () => {
  it('a rota pública não mexe na senha nem no vínculo de conta ativa', async () => {
    const context = await build({ status: 'active', password: FIRST_PASSWORD, links: [{ tenant: 1, status: 'active' }, { tenant: 2, status: 'invited' }] });
    const token = await invite(context, 'convite-a', 2);

    const response = await accept(context, token, { password: SECOND_PASSWORD });

    expect(response.statusCode, response.body).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'TEAM_INVITATION_INVALID' } });
    expect(await linkStatus(context, 2)).toBe('invited');
    expect((await login(context, SECOND_PASSWORD)).statusCode).toBe(401);
    expect((await login(context, FIRST_PASSWORD)).statusCode).toBe(200);
  });

  it('conta ativa sem senha (entra com Google) também não ganha senha pelo convite', async () => {
    const context = await build({ status: 'active', links: [{ tenant: 1, status: 'active' }, { tenant: 2, status: 'invited' }] });
    const token = await invite(context, 'convite-b', 2);

    expect((await accept(context, token, { password: SECOND_PASSWORD })).statusCode).toBe(404);
    expect(await context.credentials.getByUserId('pessoa')).toBeUndefined();
    expect(await linkStatus(context, 2)).toBe('invited');
  });

  it('com a própria sessão o convite é aceito e a senha continua a mesma', async () => {
    const context = await build({ status: 'active', password: FIRST_PASSWORD, links: [{ tenant: 1, status: 'active' }, { tenant: 2, status: 'invited' }] });
    const token = await invite(context, 'convite-d', 2);
    const session = await signedIn(context, FIRST_PASSWORD);

    const response = await accept(context, token, {}, session.accessToken);

    expect(response.statusCode, response.body).toBe(200);
    expect(await linkStatus(context, 2)).toBe('active');
    expect((await login(context, FIRST_PASSWORD)).json()).not.toMatchObject({ error: { code: 'LOGIN_INVALID_CREDENTIALS' } });
    expect((await accept(context, token, {}, session.accessToken)).statusCode).toBe(404);
  });

  it('com a própria sessão, uma senha enviada junto é ignorada', async () => {
    const context = await build({ status: 'active', password: FIRST_PASSWORD, links: [{ tenant: 1, status: 'active' }, { tenant: 2, status: 'invited' }] });
    const token = await invite(context, 'convite-e', 2);
    const session = await signedIn(context, FIRST_PASSWORD);
    const before = (await context.credentials.getByUserId('pessoa'))?.passwordHash;

    expect((await accept(context, token, { password: SECOND_PASSWORD }, session.accessToken)).statusCode).toBe(200);
    expect((await context.credentials.getByUserId('pessoa'))?.passwordHash).toBe(before);
  });

  it('a sessão de outra pessoa recebe a mesma resposta de convite inválido', async () => {
    const context = await build({ status: 'pending', links: [{ tenant: 2, status: 'invited' }] });
    const token = await invite(context, 'convite-f', 2);
    const session = await signedIn(context, FIRST_PASSWORD, 'outra@example.com');

    expect((await accept(context, token, { password: SECOND_PASSWORD }, session.accessToken)).statusCode).toBe(404);
    expect(await context.credentials.getByUserId('pessoa')).toBeUndefined();
    expect(await linkStatus(context, 2)).toBe('invited');
  });
});

describe('aceite do convite: conta nova', () => {
  it('cria a senha uma vez; o segundo convite, de outra empresa, exige a sessão', async () => {
    const context = await build({ status: 'pending', links: [{ tenant: 1, status: 'invited' }, { tenant: 2, status: 'invited' }] });
    const first = await invite(context, 'convite-g', 1);
    const second = await invite(context, 'convite-h', 2);

    expect((await accept(context, first, { password: FIRST_PASSWORD })).statusCode).toBe(200);
    expect((await accept(context, second, { password: SECOND_PASSWORD })).statusCode).toBe(404);
    expect(await linkStatus(context, 2)).toBe('invited');
    const session = await signedIn(context, FIRST_PASSWORD);
    expect((await accept(context, second, {}, session.accessToken)).statusCode).toBe(200);
    expect(await linkStatus(context, 2)).toBe('active');
  });

  it('sem sessão a senha é obrigatória', async () => {
    const context = await build({ status: 'pending', links: [{ tenant: 1, status: 'invited' }] });
    const token = await invite(context, 'convite-i', 1);
    expect((await accept(context, token, {})).statusCode).toBe(400);
    expect(await linkStatus(context, 1)).toBe('invited');
  });

  it('dois aceites ao mesmo tempo: só um grava a senha', async () => {
    const context = await build({ status: 'pending', links: [{ tenant: 1, status: 'invited' }] });
    const token = await invite(context, 'convite-j', 1);
    const passwords = [FIRST_PASSWORD, SECOND_PASSWORD];

    const answers = await Promise.all(passwords.map((password) => accept(context, token, { password })));

    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 404]);
    const winner = answers.findIndex((answer) => answer.statusCode === 200);
    expect((await login(context, passwords[winner]!)).statusCode).toBe(200);
    expect((await login(context, passwords[1 - winner]!)).statusCode).toBe(401);
  });

  it('dois convites diferentes ao mesmo tempo para a mesma conta: só um grava a senha', async () => {
    const context = await build({ status: 'pending', links: [{ tenant: 1, status: 'invited' }, { tenant: 2, status: 'invited' }] });
    const tokens = [await invite(context, 'convite-k', 1), await invite(context, 'convite-l', 2)];
    const passwords = [FIRST_PASSWORD, SECOND_PASSWORD];

    const answers = await Promise.all(tokens.map((token, index) => accept(context, token, { password: passwords[index]! })));

    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 404]);
  });
});

describe('prévia do convite', () => {
  it('é igual para conta nova e conta que já existe', async () => {
    const read = async (status: Status, password?: string) => {
      const context = await build({ status, ...(password ? { password } : {}), links: [{ tenant: 2, status: 'invited' }] });
      const token = await invite(context, 'convite-m', 2);
      const response = await context.app.inject({ method: 'GET', url: `/api/auth/invitations/${token}/preview`, headers: browser });
      expect(response.statusCode).toBe(200);
      return response.json().data.user as Record<string, unknown>;
    };
    const fresh = await read('pending');
    expect(await read('active', FIRST_PASSWORD)).toEqual(fresh);
    expect(JSON.stringify(fresh)).not.toContain('Nome de pessoa');
  });
});

describe('posse do e-mail comprovada depois', () => {
  async function preparedAccount() {
    const context = await build({ status: 'pending', links: [{ tenant: 1, status: 'invited' }] });
    const token = await invite(context, 'convite-n', 1);
    expect((await accept(context, token, { password: FIRST_PASSWORD })).statusCode).toBe(200);
    return { context, old: await signedIn(context, FIRST_PASSWORD) };
  }

  it('entrar com o Google derruba a senha e as sessões anteriores', async () => {
    const { context, old } = await preparedAccount();

    const response = await googleLogin(context);

    expect(response.statusCode, response.body).toBe(200);
    expect((await login(context, FIRST_PASSWORD)).statusCode).toBe(401);
    expect(await me(context, old.accessToken)).toBe(401);
    expect(await refreshStatus(context, old)).toBe(401);
    expect(await me(context, response.json().data.accessToken)).toBe(200);
    // A pessoa ainda pode criar a própria senha pela recuperação, e a partir daí ela vale junto do Google.
    expect((await resetPassword(context, SECOND_PASSWORD)).statusCode).toBe(200);
    expect((await googleLogin(context)).statusCode).toBe(200);
    expect((await login(context, SECOND_PASSWORD)).statusCode).toBe(200);
  });

  it('recuperar a senha derruba a senha e as sessões anteriores', async () => {
    const { context, old } = await preparedAccount();

    expect((await resetPassword(context, SECOND_PASSWORD)).statusCode).toBe(200);

    expect((await login(context, FIRST_PASSWORD)).statusCode).toBe(401);
    expect(await me(context, old.accessToken)).toBe(401);
    expect(await refreshStatus(context, old)).toBe(401);
    expect((await login(context, SECOND_PASSWORD)).statusCode).toBe(200);
  });
});

describe('sessões depois de mudar a senha', () => {
  it('a recuperação encerra todas as sessões e os outros links de recuperação', async () => {
    const context = await build({ status: 'active', password: FIRST_PASSWORD, links: [{ tenant: 1, status: 'active' }] });
    const old = await signedIn(context, FIRST_PASSWORD);
    const otherToken = 'outro-link'.padEnd(64, 'z');
    await context.app.accountFlows.seedPasswordResetForTest({ token: otherToken, userId: 'pessoa' });

    expect((await resetPassword(context, SECOND_PASSWORD)).statusCode).toBe(200);

    expect(await me(context, old.accessToken)).toBe(401);
    expect(await refreshStatus(context, old)).toBe(401);
    expect((await context.app.inject({
      method: 'POST', url: '/api/auth/password/reset/confirm', headers: browser, payload: { token: otherToken, password: THIRD_PASSWORD },
    })).statusCode).toBe(400);
  });

  it('a troca encerra as outras e renova a atual: o refresh antigo não serve mais', async () => {
    const context = await build({ status: 'active', password: FIRST_PASSWORD, links: [{ tenant: 1, status: 'active' }] });
    const other = await signedIn(context, FIRST_PASSWORD);
    const current = await signedIn(context, FIRST_PASSWORD);

    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL'), authorization: `Bearer ${current.accessToken}`, cookie: `dz23_rt=${current.refresh}` },
      payload: { currentPassword: FIRST_PASSWORD, newPassword: SECOND_PASSWORD },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(await me(context, other.accessToken)).toBe(401);
    expect(await refreshStatus(context, other)).toBe(401);
    expect(await me(context, current.accessToken)).toBe(200);
    const renewed = /dz23_rt=([^;]+)/u.exec(String(response.headers['set-cookie']))?.[1];
    expect(renewed).toBeTruthy();
    expect(renewed).not.toBe(current.refresh);
    expect(await refreshStatus(context, { sessionId: current.sessionId, refresh: renewed! })).toBe(200);
  });
});
