import { Writable } from 'node:stream';

import pino from 'pino';
import { describe, expect, it } from 'vitest';

import {
  JwtTokenIssuer,
  hashSessionToken,
  Argon2PasswordVerifier,
  InMemoryAuthAttemptRepository,
  InMemoryAuthSessionAuditRepository,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import {
  InMemoryTotpRepository,
  TotpService,
  base32Decode,
  bindTotpService,
  hotp,
  normalizeRecoveryCode,
} from '../api/src/auth/totp/index.js';
import { registerPublicAuthTotpRoutes } from '../api/src/plugins/public-auth-totp.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

import type { InMemoryUserRepositoryData } from '../api/src/users/index.js';

/*
 * F1-E3: login de quem tem TOTP. Senha certa sem código → 200 { status: "totp_required" } SEM
 * sessão (nenhum Set-Cookie, nenhum token); POST /api/auth/login/totp emite a sessão; 5 erros
 * matam o desafio; código de recuperação vale uma vez. Nenhum segredo vai para o log.
 */

const loginPassword = 'test-login-passphrase';
const now = '2026-07-02T00:00:00.000Z';
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36';

const usersData: InMemoryUserRepositoryData = {
  users: [{
    id: 'manager-1',
    email: 'manager-1@dz23.com.br',
    status: 'active',
    profile: { displayName: 'Manager One' },
    createdAt: now,
    updatedAt: now,
  }, {
    // F1-FIX3 item 4: conta só com Google (nenhuma credencial de senha).
    id: 'google-1',
    email: 'google-1@dz23.com.br',
    status: 'active',
    profile: { displayName: 'Google One' },
    createdAt: now,
    updatedAt: now,
  }],
};

function fixedClock(startSeconds: number) {
  let current = startSeconds * 1000;
  return { now: () => new Date(current), advance(seconds: number) { current += seconds * 1000; } };
}

async function createContext(env: NodeJS.ProcessEnv = {}, role = 'manager') {
  const verifier = new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1 });
  const credentials = new InMemoryCredentialRepository({
    credentials: [{
      id: 'credential-1',
      userId: 'manager-1',
      passwordHash: await verifier.hashPassword(loginPassword),
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    }],
  });
  const context = await buildTestApp(env, {
    usersFallbackData: usersData,
    membershipFallbackData: {
      tenantMemberships: [
        { actorId: 'manager-1', tenantId: 'tenant_1', role, status: 'active' },
        { actorId: 'google-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
      ],
      companyMemberships: [
        { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role, status: 'active' },
        { actorId: 'google-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
      ],
    },
    credentialRepository: credentials,
    authAttemptRepository: new InMemoryAuthAttemptRepository(),
    authSessionAuditRepository: new InMemoryAuthSessionAuditRepository(),
  });
  // Antes da integração no app.ts (arquivo de junção) a rota ainda não existe; depois, já existe.
  if (!context.app.hasRoute({ method: 'POST', url: '/api/auth/login/totp' })) {
    await registerPublicAuthTotpRoutes(context.app, context.config);
  }
  const clock = fixedClock(1_800_000_000);
  const repository = new InMemoryTotpRepository();
  bindTotpService(context.app, new TotpService({
    repository,
    secret: context.config.get('JWT_SECRET'),
    clock,
    issuer: 'DZ23',
  }));
  return { ...context, clock, repository };
}

type Context = Awaited<ReturnType<typeof createContext>>;

async function login(context: Context) {
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { 'user-agent': userAgent },
    payload: { email: 'manager-1@dz23.com.br', password: loginPassword, tenantSlug: 'tenant-one', companySlug: 'company-one' },
  });
}

async function loginTotp(context: Context, challengeId: string, code: string) {
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/login/totp',
    headers: { 'user-agent': userAgent },
    payload: { challengeId, code },
  });
}

async function authed(context: Context, accessToken: string, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) {
  return context.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${accessToken}`, 'user-agent': userAgent },
    ...(payload ? { payload } : {}),
  });
}

function codeAt(secret: Buffer, clock: { now(): Date }) {
  return hotp(secret, Math.floor(clock.now().getTime() / 30_000));
}

/** Entra sem 2FA, liga o TOTP pelas rotas e devolve o segredo e os códigos de recuperação. */
async function enableTotp(context: Context) {
  const first = await login(context);
  expect(first.statusCode, first.body).toBe(200);
  const accessToken = first.json().data.accessToken as string;

  const setup = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', { currentPassword: loginPassword });
  expect(setup.statusCode, setup.body).toBe(200);
  const otpauthUrl = setup.json().data.otpauthUrl as string;
  expect(otpauthUrl).toMatch(/^otpauth:\/\/totp\/DZ23:/u);
  const secret = base32Decode(new URL(otpauthUrl).searchParams.get('secret') ?? '');

  const confirm = await authed(context, accessToken, 'POST', '/api/auth/totp/confirm', { code: codeAt(secret, context.clock) });
  expect(confirm.statusCode, confirm.body).toBe(200);
  const recoveryCodes = confirm.json().data.recoveryCodes as string[];
  expect(recoveryCodes).toHaveLength(10);
  context.clock.advance(30);
  return { accessToken, otpauthUrl, secret, recoveryCodes };
}

describe('login com verificação em duas etapas (F1-E3)', () => {
  it('quem não tem TOTP entra como antes, com sessão e cookie', async () => {
    const context = await createContext();
    try {
      const response = await login(context);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.accessToken).toEqual(expect.any(String));
      expect(response.headers['set-cookie']).toBeDefined();
    } finally {
      await context.close();
    }
  });

  it('senha certa sem código: 200 totp_required, sem Set-Cookie e sem token', async () => {
    const context = await createContext();
    try {
      await enableTotp(context);
      const response = await login(context);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['set-cookie']).toBeUndefined();
      const data = response.json().data;
      expect(data).toEqual({ status: 'totp_required', challengeId: expect.any(String), expiresAt: expect.any(String) });
      expect(response.body).not.toMatch(/accessToken|refreshToken|sessionId/u);
    } finally {
      await context.close();
    }
  });

  it('código certo no desafio emite a sessão; o desafio não vale de novo', async () => {
    const context = await createContext();
    try {
      const { secret } = await enableTotp(context);
      const challengeId = (await login(context)).json().data.challengeId as string;
      const response = await loginTotp(context, challengeId, codeAt(secret, context.clock));
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['set-cookie']).toBeDefined();
      const data = response.json().data;
      expect(data).toMatchObject({ accessToken: expect.any(String), sessionId: expect.any(String), tenant: { tenantId: 'tenant_1' } });

      const me = await authed(context, data.accessToken as string, 'GET', '/api/auth/me');
      expect(me.statusCode, me.body).toBe(200);

      context.clock.advance(30);
      const again = await loginTotp(context, challengeId, codeAt(secret, context.clock));
      expect(again.statusCode).toBe(401);
      expect(again.json()).toMatchObject({ code: 'TOTP_CHALLENGE_INVALID' });
      expect(again.headers['set-cookie']).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it('5 códigos errados invalidam o desafio; o código certo depois disso não entra', async () => {
    const context = await createContext();
    try {
      const { secret } = await enableTotp(context);
      const challengeId = (await login(context)).json().data.challengeId as string;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const wrong = await loginTotp(context, challengeId, '000000');
        expect(wrong.statusCode).toBe(400);
        expect(wrong.json()).toMatchObject({ code: 'TOTP_CODE_INVALID' });
        expect(wrong.headers['set-cookie']).toBeUndefined();
      }
      const fifth = await loginTotp(context, challengeId, '000000');
      expect(fifth.statusCode).toBe(401);
      expect(fifth.json()).toMatchObject({ code: 'TOTP_CHALLENGE_INVALID' });
      const right = await loginTotp(context, challengeId, codeAt(secret, context.clock));
      expect(right.statusCode).toBe(401);
      expect(right.headers['set-cookie']).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it('código de recuperação entra uma vez; a segunda vez é recusada', async () => {
    const context = await createContext();
    try {
      const { recoveryCodes } = await enableTotp(context);
      const code = recoveryCodes[0]!;
      const first = await loginTotp(context, (await login(context)).json().data.challengeId as string, code);
      expect(first.statusCode, first.body).toBe(200);
      const second = await loginTotp(context, (await login(context)).json().data.challengeId as string, code);
      expect(second.statusCode).toBe(400);
      expect(second.json()).toMatchObject({ code: 'TOTP_CODE_INVALID' });
      expect(second.headers['set-cookie']).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  it('status, desligar com código e voltar a entrar sem 2FA', async () => {
    const context = await createContext();
    try {
      const { accessToken, secret } = await enableTotp(context);
      const status = await authed(context, accessToken, 'GET', '/api/auth/totp/status');
      expect(status.statusCode, status.body).toBe(200);
      expect(status.json().data).toEqual({ enabled: true, pendingSetup: false, recoveryCodesRemaining: 10, reauthentication: 'password' });

      const wrong = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', { code: '000000' });
      expect(wrong.statusCode).toBe(400);
      const disabled = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', { code: codeAt(secret, context.clock) });
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect(disabled.json().data).toEqual({ enabled: false });

      const response = await login(context);
      expect(response.json().data.accessToken).toEqual(expect.any(String));
    } finally {
      await context.close();
    }
  });

  it('FIX1: ligar o 2FA exige a senha atual (sem ela ou errada, recusa e nada começa)', async () => {
    const context = await createContext();
    try {
      const accessToken = (await login(context)).json().data.accessToken as string;

      const without = await authed(context, accessToken, 'POST', '/api/auth/totp/setup');
      expect(without.statusCode).toBe(400);
      const wrong = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', { currentPassword: 'senha-errada-qualquer' });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json()).toMatchObject({ code: 'AUTH_PASSWORD_CURRENT_INVALID' });
      const status = await authed(context, accessToken, 'GET', '/api/auth/totp/status');
      expect(status.json().data).toMatchObject({ enabled: false, pendingSetup: false });

      const right = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', { currentPassword: loginPassword });
      expect(right.statusCode, right.body).toBe(200);
    } finally {
      await context.close();
    }
  });

  // F1-FIX3 item 3 (reverte o FIX1): só a senha NÃO desliga mais; precisa de um código do aplicativo
  // ou de recuperação (quem perdeu o celular usa o de recuperação).
  it('FIX3: desligar o 2FA exige código TOTP ou de recuperação; só a senha não basta', async () => {
    const context = await createContext();
    try {
      const { accessToken, recoveryCodes } = await enableTotp(context);

      const empty = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', {});
      expect(empty.statusCode).toBe(400);
      const byPassword = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', { currentPassword: loginPassword });
      expect(byPassword.statusCode, byPassword.body).toBe(400);
      const passwordAndWrongCode = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', { code: '000000', currentPassword: loginPassword });
      expect(passwordAndWrongCode.statusCode).toBe(400);
      expect((await authed(context, accessToken, 'GET', '/api/auth/totp/status')).json().data).toMatchObject({ enabled: true });

      const wrong = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', { code: '000000' });
      expect(wrong.statusCode).toBe(400);
      expect(wrong.json()).toMatchObject({ code: 'TOTP_CODE_INVALID' });

      const byRecovery = await authed(context, accessToken, 'POST', '/api/auth/totp/disable', { code: recoveryCodes[0]! });
      expect(byRecovery.statusCode, byRecovery.body).toBe(200);
      expect(byRecovery.json().data).toEqual({ enabled: false });
    } finally {
      await context.close();
    }
  });

  // F1-FIX3 item 4: conta sem senha (só Google) liga o 2FA com reautenticação recente: a sessão
  // nasceu de um login há menos de 5 minutos. Passou disso, entra de novo.
  async function googleSession(context: Context, createdAt?: string) {
    const session = await context.sessions.createSession({
      userId: 'google-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      metadata: {},
      expiresAt: '2099-08-01T00:00:00.000Z',
      ...(createdAt ? { createdAt } : {}),
    });
    const issued = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
    if (!issued.success) throw new Error('token issue failed in test setup');
    await context.sessions.markRefreshRotated({
      sessionId: session.id,
      refreshTokenHash: hashSessionToken(issued.tokens.refreshToken),
      refreshTokenVersion: session.refreshTokenVersion + 1,
    });
    return issued.tokens.accessToken;
  }

  it('FIX3: conta só com Google liga o 2FA logo depois de entrar, sem senha', async () => {
    const context = await createContext();
    try {
      const accessToken = await googleSession(context);
      const status = await authed(context, accessToken, 'GET', '/api/auth/totp/status');
      expect(status.json().data).toMatchObject({ enabled: false, reauthentication: 'recent_login' });

      const setup = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', {});
      expect(setup.statusCode, setup.body).toBe(200);
      const secret = base32Decode(new URL(setup.json().data.otpauthUrl as string).searchParams.get('secret') ?? '');
      const confirm = await authed(context, accessToken, 'POST', '/api/auth/totp/confirm', { code: codeAt(secret, context.clock) });
      expect(confirm.statusCode, confirm.body).toBe(200);
      expect((await authed(context, accessToken, 'GET', '/api/auth/totp/status')).json().data).toMatchObject({ enabled: true });
    } finally {
      await context.close();
    }
  });

  it('FIX3: a mesma conta só com Google é recusada depois de 5 minutos sem senha (entre de novo)', async () => {
    const context = await createContext();
    try {
      const accessToken = await googleSession(context, new Date(Date.now() - 5 * 60_000 - 5_000).toISOString());
      const setup = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', {});
      expect(setup.statusCode, setup.body).toBe(403);
      expect(setup.json()).toMatchObject({ code: 'AUTH_REAUTH_REQUIRED' });
      // Senha inventada não ajuda: a conta não tem senha.
      const withPassword = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', { currentPassword: 'qualquer-coisa' });
      expect(withPassword.statusCode).not.toBe(200);
      expect((await authed(context, accessToken, 'GET', '/api/auth/totp/status')).json().data).toMatchObject({ enabled: false, pendingSetup: false });
    } finally {
      await context.close();
    }
  });

  it('FIX3: conta COM senha continua precisando da senha, mesmo logo depois de entrar', async () => {
    const context = await createContext();
    try {
      const accessToken = (await login(context)).json().data.accessToken as string;
      expect((await authed(context, accessToken, 'GET', '/api/auth/totp/status')).json().data).toMatchObject({ reauthentication: 'password' });
      const without = await authed(context, accessToken, 'POST', '/api/auth/totp/setup', {});
      expect(without.statusCode).toBe(400);
      expect(without.json()).toMatchObject({ code: 'AUTH_PASSWORD_CURRENT_INVALID' });
    } finally {
      await context.close();
    }
  });

  it('as rotas de gestão exigem sessão', async () => {
    const context = await createContext();
    try {
      for (const [method, url] of [
        ['GET', '/api/auth/totp/status'],
        ['POST', '/api/auth/totp/setup'],
        ['POST', '/api/auth/totp/confirm'],
        ['POST', '/api/auth/totp/disable'],
      ] as const) {
        const response = await context.app.inject({ method, url, payload: method === 'POST' ? { code: '123456' } : undefined });
        expect(response.statusCode, `${method} ${url}`).toBe(401);
      }
    } finally {
      await context.close();
    }
  });

  it('nenhum segredo, código ou URL otpauth vai para o log', async () => {
    const context = await createContext({ LOG_LEVEL: 'trace' });
    const lines: string[] = [];
    const sink = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
    (context.app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = sink;
    try {
      const { otpauthUrl, secret, recoveryCodes } = await enableTotp(context);
      const challengeId = (await login(context)).json().data.challengeId as string;
      const wrongCode = '000000';
      await loginTotp(context, challengeId, wrongCode);
      const goodCode = codeAt(secret, context.clock);
      await loginTotp(context, challengeId, goodCode);
      const recoveryChallenge = (await login(context)).json().data.challengeId as string;
      await loginTotp(context, recoveryChallenge, recoveryCodes[1]!);

      const output = lines.join('');
      // O log foi mesmo capturado: os eventos do 2FA estão lá (só com o id do usuário).
      expect(output).toContain('auth_totp_setup_started');
      expect(output).toContain('auth_totp_enabled');
      expect(output).toContain('auth_totp_login_completed');
      const secretBase32 = new URL(otpauthUrl).searchParams.get('secret')!;
      // O código de 6 dígitos pode aparecer por acaso dentro de um número ou de um id hexadecimal;
      // o que não pode é aparecer sozinho, como valor.
      expect(output).not.toMatch(new RegExp(`(?<![0-9a-f])${goodCode}(?![0-9a-f])`, 'u'));
      for (const forbidden of [
        secretBase32, otpauthUrl, challengeId, recoveryChallenge,
        ...recoveryCodes, ...recoveryCodes.map((code) => normalizeRecoveryCode(code)!),
      ]) {
        expect(output, 'segredo no log').not.toContain(forbidden);
      }
      expect(output).not.toContain(secret.toString('hex'));
      expect(output).not.toContain(secret.toString('base64'));
    } finally {
      await context.close();
    }
  });
});

// F1-FIX4 item 3: as ações pessoais de Configurações são por usuário, não por perfil da empresa.
// Um vendedor (papel 'sales', perfil pronto "Vendedor", sem settings.view) liga o próprio 2FA e vê
// as próprias sessões.
describe('F1-FIX4 item 3: ações pessoais abertas a todo membro', () => {
  it('vendedor (papel sales) liga o 2FA e lista as próprias sessões', async () => {
    const context = await createContext({}, 'sales');
    try {
      const { accessToken } = await enableTotp(context);
      const status = await authed(context, accessToken, 'GET', '/api/auth/totp/status');
      expect(status.statusCode, status.body).toBe(200);
      expect(status.json().data).toMatchObject({ enabled: true });
      const sessions = await authed(context, accessToken, 'GET', '/api/auth/sessions');
      expect(sessions.statusCode, sessions.body).toBe(200);
    } finally {
      await context.close();
    }
  });
});
