import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { expect, vi } from 'vitest';

import { Argon2PasswordVerifier, JwtTokenIssuer } from '../../api/src/auth/index.js';
import {
  base32Decode, bindTotpService, hotp, PostgresAccountRecoveryCodesRepository, PostgresTotpRepository, TotpService,
} from '../../api/src/auth/totp/index.js';
import { createJwtAuthConfig } from '../../api/src/security/index.js';
import { buildTestApp } from './app.js';
import { VirtualAuthenticator } from './virtual-authenticator.js';

import type { AnswerOptions } from './virtual-authenticator.js';

/** Pessoas, sessões e chaves de acesso contra o PostgreSQL real, pela rota HTTP: usado pelos testes de chave de acesso. */
export const PASSWORD = 'Primeira#Senha2026';
export const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };

export type Json = Record<string, unknown>;
export type Person = { id: string; email: string; tenants: Array<{ id: string; slug: string; companyId: string }> };
export type Session = { token: string; sessionId: string };

export function passkeyScenario(env: NodeJS.ProcessEnv = {}) {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let db: Pool;
  let site: { origin: string; rpId: string };
  let clock = Date.now();
  let address = 0;

  async function start(): Promise<void> {
    context = await buildTestApp({
      DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
      GOOGLE_AUTH_CLIENT_ID: 'auth-client.apps.googleusercontent.com',
      RATE_LIMIT_MAX: '1000',
      ...env,
    });
    db = new Pool({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL, max: 2 });
    const origin = new URL(context.config.get('WEBAUTHN_ORIGIN') ?? context.config.get('APP_PUBLIC_URL'));
    site = { origin: origin.origin, rpId: context.config.get('WEBAUTHN_RP_ID') ?? origin.hostname };
    // Relógio próprio do segundo fator: cada código do aplicativo sai de um passo novo.
    bindTotpService(context.app, new TotpService({
      repository: new PostgresTotpRepository(context.database),
      accountCodes: new PostgresAccountRecoveryCodesRepository(context.database),
      secret: context.config.get('JWT_SECRET'),
      clock: { now: () => new Date(clock) },
    }));
    // O plano da empresa não é o que se mede aqui.
    vi.spyOn(context.app.billing.features, 'requireModuleFeature').mockResolvedValue(undefined as never);
  }

  async function stop(): Promise<void> {
    await db?.end();
    await context?.close();
  }

  async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: Json, session?: Session, headers: Record<string, string> = {}) {
    address += 1;
    const response = await context.app.inject({
      method, url, remoteAddress: `10.11.${Math.floor(address / 250)}.${(address % 250) + 1}`,
      headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL'), ...(session ? { authorization: `Bearer ${session.token}` } : {}), ...headers },
      ...(payload ? { payload } : {}),
    });
    const json = response.json() as Json;
    const error = (json.error ?? {}) as Json;
    return {
      status: response.statusCode, body: response.body, cookie: response.headers['set-cookie'], data: json.data as Json,
      code: (json.code ?? error.code) as string, details: (json.details ?? error.details) as Json,
    };
  }

  async function ok(...input: Parameters<typeof call>) {
    const response = await call(...input);
    expect(response.status, `${input[1]} ${response.body}`).toBe(200);
    return response.data;
  }

  async function person(options: { password?: boolean; tenants?: number; google?: boolean } = {}): Promise<Person> {
    const id = randomUUID();
    const created: Person = { id, email: `${id}@example.com`, tenants: [] };
    await db.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Pessoa da Chave', 'active')", [id, created.email]);
    if (options.password !== false) {
      await db.query(
        "INSERT INTO user_credentials (id, user_id, password_hash, password_algorithm, password_version, status) VALUES ($1, $2, $3, 'argon2id', 1, 'active')",
        [randomUUID(), id, await new Argon2PasswordVerifier().hashPassword(PASSWORD)],
      );
    }
    if (options.google) {
      await context.database.withFederatedSubject(`sub-${id}`, (tx) => tx.execute(
        `INSERT INTO google_auth_identities (id, user_id, subject, email) VALUES ('${randomUUID()}', '${id}', 'sub-${id}', '${created.email}')`,
      ));
    }
    for (let index = 0; index < (options.tenants ?? 1); index += 1) {
      const tenant = { id: randomUUID(), slug: `empresa-${randomUUID()}`, companyId: randomUUID() };
      await db.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [tenant.id, tenant.slug, `Inquilino ${index}`]);
      await db.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [tenant.companyId, tenant.id, `c-${tenant.companyId}`]);
      await db.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'tenant_owner', 'active')", [randomUUID(), tenant.id, id]);
      await db.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'company_owner', 'active')", [randomUUID(), tenant.id, tenant.companyId, id]);
      created.tenants.push(tenant);
    }
    return created;
  }

  const asSession = (data: Json): Session => ({ token: data.accessToken as string, sessionId: data.sessionId as string });
  const signIn = async (user: Person) => asSession(await ok('POST', '/api/auth/login', { email: user.email, password: PASSWORD, tenantSlug: user.tenants[0]!.slug }));
  /** Sessão de quem não tem senha: nasce como a do Google, sem confirmação. */
  async function openSession(user: Person, authenticationMethods: string[] = [], authenticatedAt = new Date()): Promise<Session> {
    const [tenant] = user.tenants;
    const session = await context.app.sessions.createSession({
      userId: user.id, tenantId: tenant!.id, companyIds: [tenant!.companyId], allowedBusinessUnitIds: [], role: 'tenant_owner', metadata: {},
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({
      session, allowedRoles: ['tenant_owner'], ...(authenticationMethods.length ? { authenticationMethods, authenticatedAt } : {}),
    });
    return { token, sessionId: session.id };
  }
  const withPassword = async (session: Session) => asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: PASSWORD }, session));
  const withCode = async (session: Session, code: string) => asSession(await ok('POST', '/api/auth/step-up/code', { code }, session));

  async function enroll(session: Session, answer: AnswerOptions = {}, name = 'Aparelho') {
    const key = new VirtualAuthenticator(site);
    const options = await ok('POST', '/api/auth/passkeys/registration/options', undefined, session);
    const saved = await ok('POST', '/api/auth/passkeys/registration/verify', { name, response: key.register(options as never, answer) }, session);
    return { key, id: saved.id as string, saved };
  }
  const loginOptions = (user: Pick<Person, 'email'>) => ok('POST', '/api/auth/passkeys/authentication/options', { email: user.email }) as Promise<never>;
  const enter = async (user: Person, key: VirtualAuthenticator, answer: AnswerOptions = {}) => call(
    'POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response: key.answer(await loginOptions(user), answer) },
  );
  /** A senha primeiro; a chave só é procurada na lista que o servidor devolve depois. */
  const passwordFirst = (user: Pick<Person, 'email'>, input: { password?: string; tenantSlug?: string } = {}) => call(
    'POST', '/api/auth/passkeys/authentication/password-first/options', { email: user.email, password: PASSWORD, ...input },
  );
  const afterPassword = (asked: Json, key: VirtualAuthenticator, answer: AnswerOptions = {}) => call(
    'POST', '/api/auth/passkeys/authentication/password-first/verify', { challengeId: asked.challengeId, response: key.answer(asked.options as never, answer) },
  );
  const withPasskey = async (session: Session, key: VirtualAuthenticator, answer: AnswerOptions = {}) => call(
    'POST', '/api/auth/passkeys/step-up/verify',
    { response: key.answer(await ok('POST', '/api/auth/passkeys/step-up/options', undefined, session) as never, answer) }, session,
  );
  const sessions = async (user: Person) => (await db.query("SELECT count(*)::int AS total FROM auth_sessions WHERE user_id = $1 AND status = 'active'", [user.id])).rows[0].total as number;
  const nextCode = (secret: Buffer) => { clock += 30_000; return hotp(secret, Math.floor(clock / 30_000)); };
  async function enableTotp(session: Session, password: string | undefined = PASSWORD) {
    const { otpauthUrl } = await ok('POST', '/api/auth/totp/setup', password ? { currentPassword: password } : {}, session);
    const secret = base32Decode(new URL(otpauthUrl as string).searchParams.get('secret') ?? '');
    const { recoveryCodes } = await ok('POST', '/api/auth/totp/confirm', { code: nextCode(secret) }, session);
    return { secret, recoveryCodes: recoveryCodes as string[] };
  }
  const apiKeyBody = { name: 'Loja virtual', environment: 'sandbox', permissions: ['contacts:read'] };
  const createApiKey = (session: Session) => call('POST', '/api/developer/api-keys', apiKeyBody, session);
  /** Pessoa com senha e uma chave que confere a pessoa. */
  async function keyHolder(answer: AnswerOptions = {}) {
    const user = await person();
    const session = await signIn(user);
    return { user, session, ...(await enroll(await withPassword(session), answer)) };
  }

  /** Conta de antes: tem a chave de acesso e nunca teve códigos de recuperação. */
  const withoutCodes = (user: Pick<Person, 'id'>) => db.query('DELETE FROM account_recovery_codes WHERE user_id = $1', [user.id]);

  return {
    start, stop,
    /** Adianta o relógio do segundo fator. */
    advanceClock: (ms: number) => { clock += ms; },
    call, ok, person, asSession, signIn, openSession, withPassword, withCode, enroll, loginOptions, enter, passwordFirst, afterPassword, withPasskey, sessions, nextCode, enableTotp, createApiKey, keyHolder, withoutCodes,
    get context() { return context; }, get db() { return db; }, get site() { return site; },
  };
}
