import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { accountChangesFor, Argon2PasswordVerifier, breachedPasswordCheckerFor, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { base32Decode, hotp, totpServiceFor } from '../api/src/auth/totp/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type * as AuthModule from '../api/src/auth/index.js';

/*
 * Segundo fator, recuperação de senha, chaves de API e convites: o que continua, o que cai e quem decide.
 * Tudo pela rota HTTP, com os repositórios em memória. A versão contra o Postgres está em
 * account-access-ownership.integration.test.ts.
 */
const google = vi.hoisted(() => ({ identity: { subject: 'sub-1', email: 'pessoa@example.com', name: 'Pessoa' } }));
vi.mock('../api/src/auth/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof AuthModule>();
  return { ...original, verifyGoogleIdToken: vi.fn(async () => google.identity) };
});

const createdAt = '2026-07-02T00:00:00.000Z';
const PASSWORD = 'Primeira#Senha2026';
const NEW_PASSWORD = 'Segunda#Senha2026';
const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };
const company = { tenantId: 'tenant_1', companyId: 'company-1' };
const contexts: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const context of contexts.splice(0)) await context.close();
});

/** proven: e-mail já comprovado ou não; undefined: pessoa sem senha (entra só com o Google). */
async function build(proven: boolean | undefined) {
  const credentials = new InMemoryCredentialRepository();
  const passwordHash = await new Argon2PasswordVerifier().hashPassword(PASSWORD);
  const save = (userId: string, emailVerified: boolean) => credentials.savePasswordHash({
    userId, passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active', emailVerified,
  });
  await save('dona', true);
  if (proven !== undefined) await save('pessoa', proven);
  const people = [
    ['dona', 'tenant_owner', 'company_owner'], ['pessoa', 'operator', 'company_admin'], ['platform_owner-1', 'platform_owner', 'platform_owner'],
  ] as const;
  const context = await buildTestApp({ GOOGLE_AUTH_CLIENT_ID: 'auth-client.apps.googleusercontent.com' }, {
    usersFallbackData: {
      users: people.map(([id]) => ({
        id, email: `${id}@example.com`, status: 'active' as const, profile: { displayName: `Nome de ${id}`, phone: '11 4000-0000' }, createdAt, updatedAt: createdAt,
      })),
    },
    membershipFallbackData: {
      tenantMemberships: people.map(([actorId, role]) => ({ actorId, tenantId: 'tenant_1', role, status: 'active' })),
      companyMemberships: people.map(([actorId, , role]) => ({ actorId, ...company, role, status: 'active' })),
    },
    credentialRepository: credentials,
    billing: cobrancaComPlano('enterprise', 'tenant_1', 'company-1'),
  });
  contexts.push(context);
  return { ...context, credentials };
}

type Context = Awaited<ReturnType<typeof build>>;

let address = 0;
function call(context: Context, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>, token?: string) {
  address += 1;
  return context.app.inject({
    method, url, remoteAddress: `10.7.${Math.floor(address / 250)}.${(address % 250) + 1}`,
    headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL'), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(payload ? { payload } : {}),
  });
}

const login = (context: Context, password: string, id = 'pessoa') => call(context, 'POST', '/api/auth/login', { email: `${id}@example.com`, password });
function googleLogin(context: Context) {
  const rows: Array<Record<string, unknown>> = [];
  const node: Record<string, unknown> = {};
  for (const method of ['from', 'where', 'limit', 'onConflictDoNothing', 'set']) node[method] = () => node;
  node.values = (value: Record<string, unknown>) => { rows.push(value); return node; };
  node.execute = async () => rows.slice(0, 1);
  const database = { select: () => node, insert: () => node, update: () => node };
  (context.app.database as unknown as { withFederatedSubject: unknown }).withFederatedSubject =
    async (_subject: string, run: (db: unknown) => Promise<unknown>) => run(database);
  return call(context, 'POST', '/api/auth/google', { credential: `google-${'x'.repeat(120)}`, acceptTerms: true });
}
const status = async (context: Context, token: string) => (await call(context, 'GET', '/api/auth/me', undefined, token)).statusCode;

async function signedIn(context: Context, password = PASSWORD, id = 'pessoa'): Promise<string> {
  const response = await login(context, password, id);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().data.accessToken, response.body).toEqual(expect.any(String));
  return response.json().data.accessToken as string;
}

/** Conta que já tem o segundo fator, ligado direto no serviço (como as contas antigas). */
async function withSecondFactor(context: Context, id = 'pessoa'): Promise<string[]> {
  const service = totpServiceFor(context.app);
  const { otpauthUrl } = await service.beginSetup(id, `${id}@example.com`);
  const secret = base32Decode(new URL(otpauthUrl).searchParams.get('secret') ?? '');
  const { recoveryCodes } = await service.confirmSetup(id, hotp(secret, Math.floor(Date.now() / 30_000)));
  return recoveryCodes;
}

async function resetLink(context: Context, name = 'redefinir', userId = 'pessoa'): Promise<string> {
  const token = name.padEnd(64, 'y');
  await context.app.accountFlows.seedPasswordResetForTest({ token, userId });
  return token;
}
const confirmReset = (context: Context, token: string, extra: Record<string, unknown> = {}) => call(
  context, 'POST', '/api/auth/password/reset/confirm', { token, password: NEW_PASSWORD, ...extra },
);

describe.each([['comprovado', true], ['ainda não comprovado', false]] as const)('segundo fator com o e-mail %s', (_name, proven) => {
  it('a recuperação de senha pede o código e o mantém ligado', async () => {
    const context = await build(proven);
    const [recovery] = await withSecondFactor(context);
    const token = await resetLink(context);

    const asked = await confirmReset(context, token);
    expect(asked.statusCode, asked.body).toBe(403);
    expect(asked.json()).toMatchObject({ code: 'AUTH_RESET_SECOND_FACTOR_REQUIRED' });
    const wrong = await confirmReset(context, token, { code: '000000' });
    expect(wrong.statusCode, wrong.body).toBe(400);
    expect(wrong.json()).toMatchObject({ code: 'TOTP_CODE_INVALID' });
    expect((await login(context, PASSWORD)).json().data).toMatchObject({ status: 'totp_required' });

    const done = await confirmReset(context, token, { code: recovery });
    expect(done.statusCode, done.body).toBe(200);
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    expect((await login(context, PASSWORD)).statusCode).toBe(401);
    expect((await login(context, NEW_PASSWORD)).json().data).toMatchObject({ status: 'totp_required' });
  });

  it('a entrada com o Google também pede o código e o mantém ligado', async () => {
    const context = await build(proven);
    await withSecondFactor(context);

    const response = await googleLogin(context);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toMatchObject({ status: 'totp_required' });
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
  });
});

describe('ligar segundo fator ou chave de acesso', () => {
  it('só depois de comprovar o e-mail', async () => {
    const context = await build(false);
    const token = await signedIn(context);
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['/api/auth/totp/setup', { currentPassword: PASSWORD }],
      ['/api/auth/totp/confirm', { code: '123456' }],
      ['/api/auth/passkeys/registration/options', {}],
      ['/api/auth/passkeys/registration/verify', { name: 'Aparelho', response: {} }],
    ];
    for (const [url, payload] of attempts) {
      const response = await call(context, 'POST', url, payload, token);
      expect(response.statusCode, `${url} ${response.body}`).toBe(403);
      expect(response.json()).toMatchObject({ code: 'AUTH_EMAIL_PROOF_REQUIRED' });
    }

    expect((await confirmReset(context, await resetLink(context))).statusCode).toBe(200);
    const after = await call(context, 'POST', '/api/auth/totp/setup', { currentPassword: NEW_PASSWORD }, await signedIn(context, NEW_PASSWORD));
    expect(after.statusCode, after.body).toBe(200);
  });
});

describe('quem não reconhece o segundo fator', () => {
  const now = Math.floor(Date.now() / 1000);
  const platformToken = (subject = 'platform_owner-1', role = 'platform_owner') => new SignJWT({
    tenantId: 'tenant_1', role, allowedRoles: [role], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
    isPlatformActor: true, amr: ['webauthn'], auth_time: now,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(subject)
    .setIssuedAt(now).setExpirationTime(now + 3600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  const list = async (context: Context, token: string) => call(context, 'GET', '/api/platform/second-factor-requests', undefined, token);
  const resolve = (context: Context, id: string, decision: string, token: string, extra: Record<string, unknown> = {}) => call(
    context, 'POST', `/api/platform/second-factor-requests/${id}/resolve`,
    { decision, reason: 'Falei com a pessoa e conferi o cadastro', ...(decision === 'release' ? { identityCheck: 'phone_call' } : {}), ...extra }, token,
  );
  const openRequest = async (context: Context) => {
    const { challengeId } = (await login(context, PASSWORD)).json().data as { challengeId: string };
    return call(context, 'POST', '/api/auth/second-factor-requests', { challengeId });
  };
  const ask = async (context: Context) => {
    const response = await openRequest(context);
    expect(response.statusCode, response.body).toBe(200);
    return ((await list(context, await platformToken())).json().data as Array<{ id: string }>)[0]!.id;
  };
  const signedInWithChallenge = async (context: Context) => {
    expect((await login(context, PASSWORD)).json().data).toMatchObject({ status: 'totp_required' });
  };
  const HOUR = 60 * 60 * 1000;
  const realNow = Date.now.bind(Date);
  /** Anda o relógio dos pedidos. */
  const at = (offset: number) => vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);

  it('registra um pedido só, que não libera nada', async () => {
    const context = await build(false);
    const [recovery] = await withSecondFactor(context);
    const { challengeId } = (await login(context, PASSWORD)).json().data as { challengeId: string };

    for (const payload of [{ challengeId }, { challengeId }, { resetToken: await resetLink(context) }]) {
      const response = await call(context, 'POST', '/api/auth/second-factor-requests', payload);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data).toEqual({ accepted: true });
    }

    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    const requests = (await list(context, await platformToken())).json().data as Array<Record<string, unknown>>;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ userId: 'pessoa', email: 'pessoa@example.com', emailVerified: false, origin: 'login' });
    expect((await context.app.authSessionAudit.listByUser('pessoa')).map((event) => [event.action, event.reasonCode]))
      .toContainEqual(['second_factor_request', 'SECOND_FACTOR_REQUEST_OPENED']);
    expect((await call(context, 'POST', '/api/auth/login/totp', { challengeId, code: recovery })).statusCode).toBe(200);
  });

  it('sem a senha, o Google ou o link certo não há pedido', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    const invented = `pessoa.${'a'.repeat(43)}`;
    for (const payload of [{ challengeId: invented }, { resetToken: 'inventado'.padEnd(64, 'z') }]) {
      expect((await call(context, 'POST', '/api/auth/second-factor-requests', payload)).statusCode).toBe(400);
    }
    expect((await call(context, 'POST', '/api/auth/second-factor-requests', { userId: 'pessoa' })).statusCode).toBe(400);
    expect((await list(context, await platformToken())).json().data).toEqual([]);
  });

  it('só a administração master decide, com motivo escrito e a conferência de quem pediu', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    const id = await ask(context);
    const ownerToken = await signedIn(context, PASSWORD, 'dona');
    expect((await list(context, ownerToken)).statusCode).toBe(403);
    expect((await resolve(context, id, 'release', ownerToken)).statusCode).toBe(403);
    // Sem permissão, a resposta é a mesma com qualquer corpo.
    expect((await resolve(context, id, 'release', ownerToken, { reason: undefined })).statusCode).toBe(403);

    const token = await platformToken();
    const incomplete: Array<[string, Record<string, unknown>]> = [
      ['refuse', { reason: undefined }], ['release', { reason: undefined }], ['release', { identityCheck: undefined }], ['release', { identityCheck: 'e-mail' }], ['refuse', { reason: 'curto' }],
      ['refuse', { reason: 'Falei com pessoa@example.com hoje' }], ['refuse', { reason: 'Conferi o documento 123.456.789-09' }],
      ['refuse', { reason: 'Ela leu o código 123456 para mim' }], ['refuse', { reason: 'Liguei para 99999-1234 e falei com ela' }],
      ['refuse', { outroCampo: true }],
    ];
    for (const [decision, extra] of incomplete) {
      const response = await resolve(context, id, decision, token, extra);
      expect(response.statusCode, `${decision} ${JSON.stringify(extra)} ${response.body}`).toBe(400);
    }
    expect((await list(context, token)).json().data).toHaveLength(1);
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
  });

  it('mostra a empresa e o contato de quem pediu', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    await ask(context);
    vi.spyOn(context.app.companies, 'getCompanyById').mockResolvedValue({ ...company, id: company.companyId, name: 'Padaria da Ana' } as never);

    expect((await list(context, await platformToken())).json().data).toEqual([expect.objectContaining({
      userId: 'pessoa', name: 'Nome de pessoa', email: 'pessoa@example.com', phone: '11 4000-0000', companies: ['Padaria da Ana'],
    })]);
  });

  it('recusar mantém tudo, e o próximo pedido espera 24 horas', async () => {
    const context = await build(true);
    const session = await signedIn(context);
    await withSecondFactor(context);
    const token = await platformToken();
    const id = await ask(context);
    expect((await resolve(context, id, 'refuse', token)).statusCode).toBe(200);
    expect((await resolve(context, id, 'release', token)).statusCode).toBe(409);
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    expect(await status(context, session)).toBe(200);

    const again = await openRequest(context);
    expect(again.statusCode, again.body).toBe(429);
    expect(again.json()).toMatchObject({ code: 'AUTH_SECOND_FACTOR_REQUEST_RECENT' });
    expect((await list(context, token)).json().data).toEqual([]);
    at(24 * HOUR + 60_000);
    expect((await openRequest(context)).statusCode).toBe(200);
    expect((await list(context, token)).json().data).toHaveLength(1);
  });

  it('liberar desliga e aposenta a senha, as sessões e as chaves; a pessoa volta pelo link do e-mail', async () => {
    const context = await build(true);
    const session = await signedIn(context);
    const key = await context.app.developerApiKeys.create({
      ...company, actorId: 'pessoa', requestId: 'teste', name: 'Chave', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
    });
    await withSecondFactor(context);

    expect((await resolve(context, await ask(context), 'release', await platformToken())).statusCode).toBe(200);

    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(false);
    expect(await status(context, session)).toBe(401);
    expect((await login(context, PASSWORD)).statusCode).not.toBe(200);
    expect((await context.app.developerApiKeys.list(company)).find((item) => item.id === key.record.id)?.active).toBe(false);
    expect((await list(context, await platformToken())).json().data).toEqual([]);
    const events = (await context.app.authSessionAudit.listByUser('pessoa')).map((event) => `${event.action}:${event.reasonCode}`);
    expect(events).toEqual(expect.arrayContaining([
      'second_factor_request:SECOND_FACTOR_REQUEST_RELEASED', 'credential_removed:SECOND_FACTOR_RELEASED',
      'credential_removed:PASSWORD_RETIRED', 'credential_removed:API_KEYS_SUSPENDED',
    ]));

    expect((await confirmReset(context, await resetLink(context))).statusCode).toBe(200);
    await signedIn(context, NEW_PASSWORD);
  });

  it('o pedido vale sete dias', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    const id = await ask(context);
    const token = await platformToken();
    at(7 * 24 * HOUR - 60_000);
    expect((await list(context, token)).json().data).toHaveLength(1);
    at(7 * 24 * HOUR + 60_000);
    expect((await list(context, token)).json().data).toEqual([]);
    expect((await resolve(context, id, 'release', token)).statusCode).toBe(409);
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    expect((await openRequest(context)).statusCode).toBe(200);
    expect((await list(context, token)).json().data).toHaveLength(1);
  });

  it.each(['entrar com o código', 'recuperar a senha com o código', 'desligar', 'ligar de novo'])('o pedido é cancelado ao %s', async (action) => {
    const context = await build(true);
    const session = await signedIn(context);
    const [recovery] = await withSecondFactor(context);
    const id = await ask(context);
    let response;
    if (action === 'entrar com o código') {
      const { challengeId } = (await login(context, PASSWORD)).json().data as { challengeId: string };
      response = await call(context, 'POST', '/api/auth/login/totp', { challengeId, code: recovery });
    } else if (action === 'recuperar a senha com o código') {
      response = await confirmReset(context, await resetLink(context), { code: recovery });
    } else if (action === 'desligar') {
      response = await call(context, 'POST', '/api/auth/totp/disable', { code: recovery }, session);
    } else {
      await totpServiceFor(context.app).reset('pessoa');
      const setup = await call(context, 'POST', '/api/auth/totp/setup', { currentPassword: PASSWORD }, session);
      const secret = base32Decode(new URL(setup.json().data.otpauthUrl).searchParams.get('secret') ?? '');
      response = await call(context, 'POST', '/api/auth/totp/confirm', { code: hotp(secret, Math.floor(Date.now() / 30_000)) }, session);
    }
    expect(response.statusCode, response.body).toBe(200);

    expect((await list(context, await platformToken())).json().data).toEqual([]);
    expect((await resolve(context, id, 'release', await platformToken())).statusCode).toBe(409);
    expect((await context.app.authSessionAudit.listByUser('pessoa')).map((event) => event.reasonCode)).toContain('SECOND_FACTOR_REQUEST_CANCELLED');
  });

  it('o pedido não vale para um segundo fator ligado depois dele', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    at(-60_000);
    const id = await ask(context);
    at(0);
    // Trocado direto no serviço, sem passar pela rota que cancela o pedido.
    await totpServiceFor(context.app).reset('pessoa');
    await withSecondFactor(context);

    const response = await resolve(context, id, 'release', await platformToken());

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: 'AUTH_SECOND_FACTOR_REQUEST_OUTDATED' });
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    await signedInWithChallenge(context);
  });

  it('quem é da administração não decide o próprio pedido', async () => {
    const context = await build(true);
    await withSecondFactor(context, 'platform_owner-1');
    const token = await platformToken();
    const resetToken = await resetLink(context, 'master', 'platform_owner-1');
    expect((await call(context, 'POST', '/api/auth/second-factor-requests', { resetToken })).statusCode).toBe(200);
    const [own] = (await list(context, token)).json().data as Array<{ id: string }>;

    for (const decision of ['release', 'refuse']) {
      const response = await resolve(context, own!.id, decision, token);
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json()).toMatchObject({ code: 'AUTH_SECOND_FACTOR_REQUEST_OWN' });
    }
    expect(await totpServiceFor(context.app).isEnabled('platform_owner-1')).toBe(true);
  });
});
describe('credencial que deixa de valer', () => {
  it('fica na atividade de segurança da pessoa', async () => {
    const context = await build(false);
    const entered = await googleLogin(context);
    expect(entered.statusCode, entered.body).toBe(200);

    const events = (await call(context, 'GET', '/api/auth/security-events', undefined, entered.json().data.accessToken)).json().data.events as Array<Record<string, unknown>>;

    expect(events).toContainEqual(expect.objectContaining({ action: 'credential_removed', reasonCode: 'PASSWORD_BEFORE_EMAIL_PROOF' }));
  });

  it('em produção, sem transação, a mudança de senha responde 503 e não grava nada', async () => {
    const context = await build(true);
    const session = await signedIn(context);
    const token = await resetLink(context);
    const before = await context.credentials.getByUserId('pessoa');
    const [current] = await context.app.sessions.listActiveSessionsByUser('pessoa');
    // Criado antes: em produção ele consultaria o serviço de fora.
    breachedPasswordCheckerFor(context.app);
    const read = context.config.get.bind(context.config);
    const production = vi.spyOn(context.app.config, 'get').mockImplementation(((key: 'NODE_ENV') => (key === 'NODE_ENV' ? 'production' : read(key))) as never);

    const reset = await confirmReset(context, token);
    expect(reset.statusCode, reset.body).toBe(503);
    await expect(accountChangesFor(context.app).changePassword({
      userId: 'pessoa', passwordHash: before!.passwordHash, verifiedPasswordVersion: 1,
      session: { id: current!.id, refreshTokenHash: 'outro' },
    })).rejects.toMatchObject({ statusCode: 503 });

    const after = await context.credentials.getByUserId('pessoa');
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect(after?.passwordVersion).toBe(1);
    production.mockRestore();
    expect(await status(context, session)).toBe(200);
    expect((await confirmReset(context, token)).statusCode).toBe(200);
  });

  it('as chaves de API da pessoa são suspensas na recuperação e ela pode religar', async () => {
    const context = await build(true);
    const create = (actorId: string, target = company) => context.app.developerApiKeys.create({
      ...target, actorId, requestId: 'teste', name: `Chave de ${actorId} em ${target.companyId}`, environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
    });
    const use = (token: string) => context.app.developerApiKeys.authenticate({ token, sourceIp: '127.0.0.1', permission: 'modules:read', requestId: 'teste' });
    const hers = [await create('pessoa'), await create('pessoa', { tenantId: 'tenant_2', companyId: 'company-2' })];
    const other = await create('dona');

    const response = await confirmReset(context, await resetLink(context));

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.suspendedApiKeys).toEqual(expect.arrayContaining(hers.map(({ record }) => ({ name: record.name, maskedToken: record.maskedToken }))));
    expect(response.json().data.suspendedApiKeys).toHaveLength(2);
    for (const { oneTimeToken } of hers) {
      expect(response.body).not.toContain(oneTimeToken);
      await expect(use(oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    }
    await use(other.oneTimeToken);
    await context.app.developerApiKeys.toggle({ ...company, id: hers[0]!.record.id, actorId: 'pessoa', requestId: 'teste' });
    await use(hers[0]!.oneTimeToken);
  });

  it('quem só entrava com o Google cria a primeira senha pela recuperação', async () => {
    const context = await build(undefined);

    const response = await confirmReset(context, await resetLink(context));

    expect(response.statusCode, response.body).toBe(200);
    await signedIn(context, NEW_PASSWORD);
    expect((await googleLogin(context)).statusCode).toBe(200);
    expect(await context.credentials.getByUserId('pessoa')).toMatchObject({ emailVerified: true, passwordVersion: 1 });
  });
});

describe('sessão que nasce durante uma mudança', () => {
  it('o código aceito não vale se a senha mudou antes de a sessão nascer', async () => {
    const context = await build(true);
    const [recovery] = await withSecondFactor(context);
    const { challengeId } = (await login(context, PASSWORD)).json().data as { challengeId: string };
    const create = context.app.sessions.createSession.bind(context.app.sessions);
    vi.spyOn(context.app.sessions, 'createSession').mockImplementationOnce(async (input) => {
      await context.credentials.rotatePasswordHash({
        userId: 'pessoa', passwordHash: await new Argon2PasswordVerifier().hashPassword(NEW_PASSWORD), passwordAlgorithm: 'argon2id', passwordVersion: 2,
      });
      return create(input);
    });

    const response = await call(context, 'POST', '/api/auth/login/totp', { challengeId, code: recovery });

    expect(response.statusCode, response.body).toBe(401);
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await context.app.sessions.listActiveSessionsByUser('pessoa')).toEqual([]);
  });

  it('repetir a mudança de vínculo encerra de novo as sessões e as chaves', async () => {
    const context = await build(true);
    const owner = await signedIn(context, PASSWORD, 'dona');
    const change = () => call(context, 'PATCH', '/api/users/pessoa/membership', { role: 'operator' }, owner);
    expect((await change()).statusCode).toBe(200);
    const session = await signedIn(context);
    const key = await context.app.developerApiKeys.create({
      ...company, actorId: 'pessoa', requestId: 'teste', name: 'Chave', environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
    });

    expect((await change()).statusCode).toBe(200);

    expect(await status(context, session)).toBe(401);
    expect((await context.app.developerApiKeys.list(company)).find((item) => item.id === key.record.id)?.active).toBe(false);
    expect(await status(context, owner)).toBe(200);
  });
});

describe('convite reenviado', () => {
  it('o link anterior deixa de valer; os de outras pessoas continuam', async () => {
    const context = await build(true);
    const owner = await signedIn(context, PASSWORD, 'dona');
    const invite = async (email: string) => {
      const response = await call(context, 'POST', '/api/users/invitations', { email, role: 'operator' }, owner);
      expect(response.statusCode, response.body).toBe(200);
      return new URL(response.json().data.invitation.acceptUrl).searchParams.get('token') ?? '';
    };
    const accept = (token: string) => call(context, 'POST', `/api/auth/invitations/${token}/accept`, { password: PASSWORD, acceptTerms: true });
    const [first, neighbour, second] = [await invite('nova@example.com'), await invite('outra@example.com'), await invite('nova@example.com')];

    expect((await call(context, 'GET', `/api/auth/invitations/${first}/preview`)).statusCode).toBe(404);
    expect((await accept(first)).statusCode).toBe(404);
    expect((await accept(second)).statusCode).toBe(200);
    expect((await accept(neighbour)).statusCode).toBe(200);
  });

  it('convite vencido ou cancelado não abre conta', async () => {
    const context = await build(true);
    const user = await context.app.users.findOrCreatePendingUser({ email: 'nova@example.com', name: 'Nova' });
    const token = 'vencido'.padEnd(64, 'v');
    await context.app.accountFlows.seedTeamInvitationForTest({
      token, ...company, userId: user.id, invitedEmail: 'nova@example.com', invitedByUserId: 'dona', role: 'operator', expiresAt: new Date(Date.now() - 1_000),
    });
    expect((await call(context, 'POST', `/api/auth/invitations/${token}/accept`, { password: PASSWORD, acceptTerms: true })).statusCode).toBe(404);
    expect(await context.credentials.getByUserId(user.id)).toBeUndefined();
  });
});
