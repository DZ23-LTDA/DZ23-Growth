import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { accountChangesFor, Argon2PasswordVerifier, breachedPasswordCheckerFor, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { warnUntilReleased } from '../api/src/privacy/retention/recovery-state.js';
import { AccountChangeService } from '../api/src/auth/account-changes/account-change.service.js';
import { InMemorySecondFactorRequestRepository } from '../api/src/auth/second-factor-requests/second-factor-request.repository.js';
import { base32Decode, hotp, totpServiceFor } from '../api/src/auth/totp/index.js';
import { secondFactorResolveSchema } from '../api/src/plugins/second-factor-request.schemas.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type * as AuthModule from '../api/src/auth/index.js';
import type { SecondFactorRequestResolution } from '../api/src/auth/second-factor-requests/second-factor-request.repository.js';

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
      expect(response.json().data).toEqual({ accepted: true, waitUntil: null });
    }

    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    const requests = (await list(context, await platformToken())).json().data as Array<Record<string, unknown>>;
    expect(requests).toHaveLength(1);
    // Fica o de quem provou mais: o do link do e-mail.
    expect(requests[0]).toMatchObject({ userId: 'pessoa', email: 'pessoa@example.com', emailVerified: false, origin: 'password_reset' });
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

  const askWith = async (context: Context, payload: Record<string, unknown>) => (await call(context, 'POST', '/api/auth/second-factor-requests', payload)).statusCode;
  const passwordProof = async (context: Context) => ({ challengeId: (await login(context, PASSWORD)).json().data.challengeId as string });
  const googleProof = async (context: Context) => ({ challengeId: (await googleLogin(context)).json().data.challengeId as string });
  const openOnes = async (context: Context) => (await list(context, await platformToken())).json().data as Array<{ id: string; origin: string }>;

  it('a recusa de um pedido feito só com a senha não segura o link do e-mail nem o Google', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    const token = await platformToken();
    for (let day = 0; day < 4; day += 1) {
      at(day * (24 * HOUR + 60_000));
      expect(await askWith(context, await passwordProof(context))).toBe(200);
      expect((await resolve(context, (await openOnes(context))[0]!.id, 'refuse', token)).statusCode).toBe(200);
      expect(await askWith(context, await passwordProof(context))).toBe(429);
      expect(await askWith(context, { resetToken: await resetLink(context, `link${day}`) })).toBe(200);
      expect(await askWith(context, await googleProof(context))).toBe(200);
      const [open, ...others] = await openOnes(context);
      expect([open?.origin, others]).toEqual(['password_reset', []]);
      expect((await resolve(context, open!.id, 'refuse', token)).statusCode).toBe(200);
      expect(await askWith(context, await googleProof(context))).toBe(200);
      expect((await openOnes(context))[0]).toMatchObject({ origin: 'google' });
      expect((await resolve(context, (await openOnes(context))[0]!.id, 'refuse', token)).statusCode).toBe(200);
    }
    // O limite: três recusas de pedidos assim em 24 horas.
    expect(await askWith(context, await googleProof(context))).toBe(200);
    expect((await resolve(context, (await openOnes(context))[0]!.id, 'refuse', token)).statusCode).toBe(200);
    expect(await askWith(context, await googleProof(context))).toBe(429);
  }, 60_000);

  it('quem prova mais toma o lugar do pedido aberto só com a senha, e não o contrário', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    expect(await askWith(context, await passwordProof(context))).toBe(200);
    const [first] = await openOnes(context);
    expect(await askWith(context, await googleProof(context))).toBe(200);
    const [second, ...others] = await openOnes(context);
    expect([first!.origin, second!.origin, others]).toEqual(['login', 'google', []]);
    expect((await resolve(context, first!.id, 'release', await platformToken())).statusCode).toBe(409);
    expect(await askWith(context, await passwordProof(context))).toBe(200);
    expect(await openOnes(context)).toEqual([second]);
  });

  it('recusar porque quem pediu não é a pessoa da conta não inicia a espera, até a terceira vez', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    const token = await platformToken();
    for (let turn = 0; turn < 3; turn += 1) {
      expect(await askWith(context, await passwordProof(context))).toBe(200);
      expect((await resolve(context, (await openOnes(context))[0]!.id, 'refuse', token, { refusal: 'not_recognized' })).statusCode).toBe(200);
    }
    expect(await askWith(context, await passwordProof(context))).toBe(429);
    expect(await askWith(context, await googleProof(context))).toBe(200);
  });

  it('depois de "não é a pessoa da conta", pedido novo só anda com decisão, até a prova do segundo fator ou a liberação', async () => {
    const requests = new InMemorySecondFactorRequestRepository();
    const ask = async () => { await requests.open({ userId: 'u1', origin: 'password_reset', wait: true }); return requests.waitingUntil('u1'); };
    const decide = async (resolution: SecondFactorRequestResolution) => {
      const [open] = await requests.listOpen('master', { limit: 1, offset: 0 });
      expect(await requests.close({ id: open!.id, platformActorId: 'master', ...resolution })).toBe(true);
    };
    const refuse = () => decide({ decision: 'refuse', reason: 'Falei com a pessoa', refusal: 'not_recognized' });
    expect(await ask()).toBeDefined();
    await refuse();
    expect(await ask()).toBeUndefined();
    expect(await ask()).toBeUndefined();
    await requests.trust('u1');
    expect(await ask()).toBeDefined();
    await refuse();
    expect(await ask()).toBeUndefined();
    await decide({ decision: 'release', reason: 'Falei com a pessoa', identityCheck: 'video_call' });
    expect(await ask()).toBeDefined();
  });

  it('o contrato já recusa liberar sem a conferência e misturar as duas decisões', async () => {
    const server = Fastify();
    server.post('/:id', { schema: { body: secondFactorResolveSchema.body } }, async () => ({ passou: true }));
    const send = async (payload: Record<string, unknown>) => (await server.inject({ method: 'POST', url: '/1', payload })).statusCode;
    const reason = 'Falei com a pessoa e conferi';
    expect(await send({ decision: 'release', reason })).toBe(400);
    expect(await send({ decision: 'release', reason, identityCheck: 'e-mail' })).toBe(400);
    expect(await send({ decision: 'refuse', reason, refusal: 'outro' })).toBe(400);
    expect(await send({ decision: 'outra', reason, identityCheck: 'phone_call' })).toBe(400);
    expect(await send({ decision: 'release', reason, identityCheck: 'phone_call' })).toBe(200);
    expect(await send({ decision: 'refuse', reason, refusal: 'not_recognized' })).toBe(200);
    expect(await send({ decision: 'refuse', reason })).toBe(200);
    await server.close();
  });

  it('a lista vem em páginas, do mais antigo para o mais novo, com limite', async () => {
    const context = await build(true);
    const accounts = accountChangesFor(context.app);
    for (const userId of ['pessoa', 'dona', 'platform_owner-1']) {
      await withSecondFactor(context, userId);
      await accounts.requestSecondFactorReview({ userId, origin: 'login' });
    }
    const page = async (query: string) => call(context, 'GET', `/api/platform/second-factor-requests${query}`, undefined, await platformToken());
    const users = (response: Awaited<ReturnType<typeof page>>) => (response.json().data as Array<{ userId: string }>).map((item) => item.userId);
    const [first, second, whole] = [await page('?pageSize=2'), await page('?pageSize=2&page=2'), await page('')];
    expect([users(first), first.json().meta]).toEqual([['pessoa', 'dona'], { page: 1, pageSize: 2, hasMore: true }]);
    expect([users(second), second.json().meta]).toEqual([['platform_owner-1'], { page: 2, pageSize: 2, hasMore: false }]);
    expect(whole.json().meta).toEqual({ page: 1, pageSize: 50, hasMore: false });
    for (const query of ['?pageSize=101', '?pageSize=0', '?page=0', '?outro=1']) expect((await page(query)).statusCode, query).toBe(400);
  });

  it('usuário comum, dono de empresa e administrador comum recebem 403 antes de qualquer consulta', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    await ask(context);
    const consulted = vi.spyOn(accountChangesFor(context.app), 'listSecondFactorRequests');
    for (const role of ['operator', 'tenant_owner', 'tenant_admin']) {
      for (const query of ['', '?pageSize=101']) {
        const response = await call(context, 'GET', `/api/platform/second-factor-requests${query}`, undefined, await platformToken('dona', role));
        expect(response.statusCode, `${role} ${response.body}`).toBe(403);
        expect(response.body).not.toContain('pessoa@example.com');
      }
    }
    expect((await list(context, await signedIn(context, PASSWORD, 'dona'))).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'GET', url: '/api/platform/second-factor-requests', headers: browser })).statusCode).toBe(401);
    expect(consulted).not.toHaveBeenCalled();
  });

  it('a visão geral mostra os avisos de cobrança não concluídos; consulta falhou, diz que não sabe', async () => {
    const context = await build(true);
    const scope = vi.spyOn(context.app.database, 'withPlatformScope');
    const overview = async () => (await call(context, 'GET', '/api/platform/overview', undefined, await platformToken())).json().data.pendingBillingNotices;
    scope.mockResolvedValue({ rows: [{ stripe_event_id: 'evt_1', event_type: 'charge.refunded', error_code: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION', created_at: '2026-12-20T10:00:00.000Z' }] } as never);
    expect(await overview()).toEqual([{ id: 'evt_1', type: 'charge.refunded', reason: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION', receivedAt: '2026-12-20T10:00:00.000Z' }]);
    scope.mockResolvedValue({ rows: [] } as never);
    expect(await overview()).toEqual([]);
    scope.mockRejectedValue(new Error('falha de teste'));
    expect(await overview()).toBeNull();
  });

  it('a visão geral e o registro da API dizem se o banco está liberado, e repetem até ele estar; o sistema continua atendendo', async () => {
    const context = await build(true);
    const token = await platformToken();
    const execute = vi.fn();
    const client = context.app.database.getClient();
    // Só a pergunta do estado é respondida aqui; o resto segue como em todos os outros testes.
    const others = client.execute.bind(client);
    vi.spyOn(client, 'execute').mockImplementation(((query: unknown) => (JSON.stringify(query).includes('privacy_recovery_state') ? execute() : others(query as never))) as never);
    const overview = async () => { const response = await call(context, 'GET', '/api/platform/overview', undefined, token); expect(response.statusCode, response.body).toBe(200); return response.json().data.databaseRecovery; };
    for (const state of ['restaurado', 'conferindo', 'liberado']) {
      execute.mockResolvedValue({ rows: [{ state }] });
      expect(await overview()).toBe(state);
    }
    execute.mockRejectedValue(new Error('falha de teste'));
    expect(await overview()).toBeNull();
    vi.useFakeTimers();
    try {
      const error = vi.fn();
      execute.mockResolvedValue({ rows: [{ state: 'restaurado' }] });
      await warnUntilReleased({ error }, context.app.database);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(error).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenLastCalledWith({ event: 'database_recovery_open', state: 'restaurado' }, expect.any(String));
      execute.mockResolvedValue({ rows: [{ state: 'liberado' }] });
      await vi.advanceTimersByTimeAsync(1_200_000);
      expect(error).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('a visão geral avisa a administração master enquanto houver conta sem conferência, e só diz sim ou não', async () => {
    const context = await build(true);
    const scope = vi.spyOn(context.app.database, 'withPlatformScope');
    const overview = async (token: string) => call(context, 'GET', '/api/platform/overview', undefined, token);
    for (const [answer, shown] of [[[{ pending: true }], true], [[{ pending: false }], false]] as const) {
      scope.mockResolvedValue({ rows: answer } as never);
      const response = await overview(await platformToken());
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.accessReviewPending).toBe(shown);
    }
    scope.mockRejectedValue(new Error('falha de teste'));
    expect((await overview(await platformToken())).json().data.accessReviewPending).toBeNull();
    scope.mockClear();
    for (const role of ['operator', 'tenant_owner', 'tenant_admin']) expect((await overview(await platformToken('dona', role))).statusCode).toBe(403);
    expect(scope).not.toHaveBeenCalled();
  });

  it('se a consulta das empresas falha, o pedido aparece assim mesmo', async () => {
    const context = await build(true);
    await withSecondFactor(context);
    await ask(context);
    vi.spyOn(context.app.companies, 'getCompanyById').mockRejectedValue(new Error('falha de teste'));
    const response = await list(context, await platformToken());
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toEqual([expect.objectContaining({ userId: 'pessoa', companies: null })]);
  });

  it('se o cancelamento do pedido falha depois do código certo, a pessoa entra assim mesmo', async () => {
    const context = await build(true);
    const session = await signedIn(context);
    const [first, second] = await withSecondFactor(context);
    await ask(context);
    vi.spyOn(accountChangesFor(context.app), 'cancelSecondFactorRequest').mockRejectedValue(new Error('falha de teste'));
    const entered = await call(context, 'POST', '/api/auth/login/totp', { ...await passwordProof(context), code: first });
    expect(entered.statusCode, entered.body).toBe(200);
    const disabled = await call(context, 'POST', '/api/auth/totp/disable', { code: second }, session);
    expect(disabled.statusCode, disabled.body).toBe(200);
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
    expect((await login(context, PASSWORD)).statusCode).toBe(401);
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

  it('código aceito depois do pedido vale como resposta, mesmo com o cancelamento fora do ar: a entrada segue e a liberação é recusada', async () => {
    const context = await build(true);
    const [recovery, another] = await withSecondFactor(context);
    const id = await ask(context);
    at(60_000);
    const cancel = vi.spyOn(AccountChangeService.prototype, 'cancelSecondFactorRequest').mockRejectedValue(new Error('indisponível'));
    try {
      const { challengeId } = (await login(context, PASSWORD)).json().data as { challengeId: string };
      const entered = await call(context, 'POST', '/api/auth/login/totp', { challengeId, code: recovery });
      expect(entered.statusCode, entered.body).toBe(200);
    } finally {
      cancel.mockRestore();
    }
    const token = await platformToken();
    expect((await list(context, token)).json().data).toHaveLength(1);

    const response = await resolve(context, id, 'release', token);

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toMatchObject({ code: 'AUTH_SECOND_FACTOR_REQUEST_ANSWERED' });
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(true);
    // A senha continua valendo e o pedido respondido sai da lista.
    const again = (await login(context, PASSWORD)).json().data as { challengeId: string };
    expect((await call(context, 'POST', '/api/auth/login/totp', { challengeId: again.challengeId, code: another })).statusCode).toBe(200);
    expect((await list(context, token)).json().data).toEqual([]);
    expect((await context.app.authSessionAudit.listByUser('pessoa')).map((event) => event.reasonCode)).toContain('SECOND_FACTOR_REQUEST_CANCELLED');
  });

  it('pedido já respondido pelo código dá lugar ao pedido novo, que pode ser liberado', async () => {
    const context = await build(true);
    const [recovery] = await withSecondFactor(context);
    at(-60_000);
    const first = await ask(context);
    at(-30_000);
    await totpServiceFor(context.app).verifyCode('pessoa', recovery!);
    at(0);
    const second = await ask(context);
    expect(second).not.toBe(first);
    const released = await resolve(context, second, 'release', await platformToken());
    expect(released.statusCode, released.body).toBe(200);
    expect(await totpServiceFor(context.app).isEnabled('pessoa')).toBe(false);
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

  it('as chaves de API da pessoa são suspensas na recuperação e só o dono da empresa religa', async () => {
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
    const back = { ...company, id: hers[0]!.record.id, requestId: 'teste' };
    for (const again of [() => context.app.developerApiKeys.toggle({ ...back, actorId: 'pessoa' }), () => context.app.developerApiKeys.rotate({ ...back, actorId: 'pessoa', byOwner: false })]) {
      await expect(again()).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_OWNER_REQUIRED', statusCode: 403 });
    }
    await expect(use(hers[0]!.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    await context.app.developerApiKeys.toggle({ ...back, actorId: 'dona', byOwner: true });
    await use(hers[0]!.oneTimeToken);
    // Confirmada uma vez, volta a ser uma chave comum.
    await context.app.developerApiKeys.toggle({ ...back, actorId: 'pessoa', active: false });
    await context.app.developerApiKeys.toggle({ ...back, actorId: 'pessoa', active: true });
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
