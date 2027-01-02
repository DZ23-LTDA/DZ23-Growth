import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { accountChangesFor } from '../api/src/auth/index.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';
import { VirtualAuthenticator } from './helpers/virtual-authenticator.js';

import type { Json, Person, Session } from './helpers/passkey-scenario.js';
import type { AnswerOptions } from './helpers/virtual-authenticator.js';

/*
 * Chave de acesso, confirmação de identidade, códigos de recuperação e última entrada da conta, pela rota HTTP e contra o
 * PostgreSQL real (papéis e RLS do app). O autenticador é virtual, mas assina de verdade; nada da conferência é trocado.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const STEP_UP = { code: 'AUTH_STEP_UP_REQUIRED' };

describeWithDatabase('chave de acesso contra o PostgreSQL', () => {
  const scenario = passkeyScenario();
  const { call, ok, person, asSession, signIn, openSession, withPassword, withCode, enroll, loginOptions, enter, withPasskey, sessions, nextCode, enableTotp, createApiKey, keyHolder, withoutCodes } = scenario;

  beforeAll(scenario.start, 60_000);
  afterAll(scenario.stop);

  describe('cadastro e entrada', () => {
    it('cadastra, lista, entra e guarda só o que confere a assinatura', async () => {
      const { user, session, key, id, saved } = await keyHolder();
      expect(saved).toEqual({ id, name: 'Aparelho', deviceType: 'singleDevice', backedUp: false, suspended: false, createdAt: expect.any(String), recoveryCodes: expect.any(Array) });
      expect(saved.recoveryCodes).toHaveLength(10);

      const entered = await enter(user, key);
      expect(entered.status, entered.body).toBe(200);
      expect(entered.data).toMatchObject({ user: { userId: user.id }, tenant: { tenantId: user.tenants[0]!.id }, effectiveRole: expect.any(String) });
      expect(entered.cookie).toBeDefined();
      expect(await ok('GET', '/api/auth/passkeys', undefined, session)).toEqual({
        passkeys: [{ id, name: 'Aparelho', deviceType: 'singleDevice', backedUp: false, suspended: false, createdAt: expect.any(String), lastUsedAt: expect.any(String) }],
        emailProven: true,
        canSendEmail: false,
      });
      const { rows } = await scenario.db.query('SELECT * FROM user_passkeys WHERE user_id = $1', [user.id]);
      expect(Object.keys(rows[0]).sort()).toEqual([
        'backed_up', 'counter', 'created_at', 'credential_id', 'device_type', 'id', 'last_used_at', 'name', 'public_key', 'suspended_at', 'transports', 'user_id',
      ]);
      // Entrar com a chave que conferiu a pessoa já é a confirmação desta sessão.
      expect((await createApiKey(asSession(entered.data))).status).toBe(200);
    }, 60_000);

    it('a lista diz se o e-mail da própria pessoa foi comprovado; o cadastro continua recusando sem isso', async () => {
      const [user, other] = [await person(), await person()];
      const session = await withPassword(await signIn(user));
      await scenario.db.query('UPDATE user_credentials SET email_verified = false WHERE user_id = $1', [user.id]);
      expect(await ok('GET', '/api/auth/passkeys', undefined, session)).toEqual({ passkeys: [], emailProven: false, canSendEmail: false });
      expect(await call('POST', '/api/auth/passkeys/registration/options', undefined, session)).toMatchObject({ status: 403, code: 'AUTH_EMAIL_PROOF_REQUIRED' });
      expect(await ok('GET', '/api/auth/passkeys', undefined, await signIn(other))).toEqual({ passkeys: [], emailProven: true, canSendEmail: false });
      const googleOnly = await person({ password: false, google: true });
      expect(await ok('GET', '/api/auth/passkeys', undefined, await openSession(googleOnly))).toEqual({ passkeys: [], emailProven: true, canSendEmail: false });
    }, 60_000);

    it('as opções pedem a conferência sem exigir, aceitam qualquer aparelho e não dizem quem tem conta', async () => {
      const { user, session, key } = await keyHolder();
      const confirmed = asSession((await withPasskey(session, key)).data);
      const registration = await ok('POST', '/api/auth/passkeys/registration/options', undefined, confirmed);
      expect(registration.authenticatorSelection).toMatchObject({ residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' });
      expect(registration.authenticatorSelection).not.toHaveProperty('authenticatorAttachment');
      const real = await loginOptions(user) as Json;
      const stranger = await loginOptions({ email: `${randomUUID()}@example.com` }) as Json;
      expect(real).toMatchObject({ userVerification: 'preferred', allowCredentials: [] });
      expect(stranger).toEqual({ ...real, challenge: expect.any(String) });
      expect(stranger.challenge).not.toBe(real.challenge);
    }, 60_000);

    it('recusa resposta repetida, também depois de um pedido novo', async () => {
      const { user, key } = await keyHolder();
      const response = key.answer(await loginOptions(user));
      const send = () => call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response });
      expect((await send()).status).toBe(200);
      const before = await sessions(user);
      expect(await send()).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID', cookie: undefined });
      await loginOptions(user);
      expect(await send()).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect(await sessions(user)).toBe(before);
    }, 60_000);

    it('a mesma resposta enviada duas vezes ao mesmo tempo abre uma sessão só', async () => {
      const { user, key } = await keyHolder();
      const response = key.answer(await loginOptions(user));
      const answers = await Promise.all([1, 2].map(() => call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response })));
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 400]);
    }, 60_000);

    it.each<[string, AnswerOptions]>([
      ['outro endereço', { origin: 'https://dz23.exemplo-falso.com' }],
      ['mesmo endereço em outra porta', { origin: 'https://localhost:9443' }],
      ['outro rpId', { rpId: 'exemplo-falso.com' }],
      ['contador que não avança', { counter: 1 }],
      ['contador que volta a zero', { counter: 0 }],
    ])('recusa entrada e cadastro com %s', async (name, answer) => {
      const { user, key, session } = await keyHolder();
      const before = await sessions(user);
      expect(await enter(user, key, answer)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID', cookie: undefined });
      expect(await sessions(user)).toBe(before);
      expect((await enter(user, key)).status).toBe(200);

      if (name.startsWith('contador')) return;
      const confirmed = asSession((await withPasskey(session, key)).data);
      const options = await ok('POST', '/api/auth/passkeys/registration/options', undefined, confirmed);
      const response = new VirtualAuthenticator(scenario.site).register(options as never, answer);
      expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'Outro', response }, confirmed)).toMatchObject({ status: 400, code: 'PASSKEY_REGISTRATION_INVALID' });
    }, 60_000);

    it('recusa desafio vencido, de outra finalidade e inventado, e a chave de outra pessoa', async () => {
      const [mine, other] = [await keyHolder(), await keyHolder()];
      const verify = (response: unknown) => call('POST', '/api/auth/passkeys/authentication/verify', { email: mine.user.email, response });
      const refused = { status: 400, code: 'PASSKEY_CHALLENGE_INVALID', cookie: undefined };

      const expired = await loginOptions(mine.user) as Json;
      await scenario.db.query("UPDATE passkey_challenges SET expires_at = now() - interval '1 second' WHERE challenge = $1", [expired.challenge]);
      expect(await verify(mine.key.answer(expired as never))).toMatchObject(refused);
      expect(await verify(mine.key.answer(await ok('POST', '/api/auth/passkeys/step-up/options', undefined, mine.session) as never))).toMatchObject(refused);
      expect(await verify(mine.key.answer({ challenge: 'aW52ZW50YWRv' }))).toMatchObject(refused);
      // A chave de outra pessoa não entra na minha conta.
      expect(await verify(other.key.answer(await loginOptions(mine.user)))).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID' });
      for (const response of [{}, { id: 5 }, null, { id: mine.key.credentialId.toString('base64url') }]) expect((await verify(response)).status).toBeLessThan(500);
    }, 60_000);

    it('pedidos de entrada feitos por outra pessoa não derrubam o desafio de quem está entrando', async () => {
      const { user, key } = await keyHolder();
      const options = await loginOptions(user);
      await loginOptions(user);
      expect((await call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response: key.answer(options) })).status).toBe(200);
    }, 60_000);

    it('assinaturas com o mesmo contador ao mesmo tempo: só uma vale', async () => {
      const { user, key } = await keyHolder();
      const responses = [key.answer(await loginOptions(user), { counter: 50 }), key.answer(await loginOptions(user), { counter: 50 })];
      const answers = await Promise.all(responses.map((response) => call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response })));
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401]);
    }, 60_000);

    it('chave que não conta fica em zero e continua entrando', async () => {
      const { user, key } = await keyHolder({ counter: 0 });
      for (let turn = 0; turn < 2; turn += 1) expect((await enter(user, key, { counter: 0 })).status).toBe(200);
    }, 60_000);

    it('o cadastro só é concluído pela sessão que o começou, uma vez, e só com a chave ainda livre', async () => {
      const user = await person();
      const [first, second] = [await withPassword(await signIn(user)), await withPassword(await signIn(user))];
      const key = new VirtualAuthenticator(scenario.site);
      const response = key.register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, first) as never);
      const send = (session: Session, body: unknown = response) => call('POST', '/api/auth/passkeys/registration/verify', { name: 'Aparelho', response: body }, session);
      expect(await send(second)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect((await send(first)).status).toBe(200);
      expect(await send(first)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });

      const other = await withPassword(await signIn(await person()));
      const copied = key.register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, other) as never);
      expect(await send(other, copied)).toMatchObject({ status: 409, code: 'PASSKEY_ALREADY_REGISTERED' });
    }, 60_000);
  });

  describe('chave que não confere a pessoa', () => {
    it('não abre sessão sozinha; a senha completa, uma vez', async () => {
      const { user, key } = await keyHolder({ userVerified: false });
      await withoutCodes(user);
      const before = await sessions(user);
      const pending = await enter(user, key, { userVerified: false });
      expect(pending.status, pending.body).toBe(200);
      expect(pending.data).toEqual({ status: 'password_required', challengeId: expect.any(String), expiresAt: expect.any(String), methods: ['password'] });
      expect(pending.cookie).toBeUndefined();
      expect(await sessions(user)).toBe(before);

      const { challengeId } = pending.data;
      const send = (password: string) => call('POST', '/api/auth/passkeys/authentication/password', { challengeId, password });
      expect(await send('Outra#Senha2026')).toMatchObject({ status: 400, code: 'AUTH_PASSWORD_CURRENT_INVALID', details: { remainingAttempts: 4 } });
      const entered = await send(PASSWORD);
      expect(entered.status, entered.body).toBe(200);
      expect(await send(PASSWORD)).toMatchObject({ status: 401, code: 'TOTP_CHALLENGE_INVALID' });
      // Entrou, mas a ação sensível ainda pede confirmação.
      expect(await createApiKey(asSession(entered.data))).toMatchObject({ status: 403, ...STEP_UP });
    }, 60_000);

    it('cinco senhas erradas encerram o desafio e contam no limite do login', async () => {
      const { user, key } = await keyHolder({ userVerified: false });
      const { challengeId } = (await enter(user, key, { userVerified: false })).data;
      const codes: string[] = [];
      for (let turn = 0; turn < 6; turn += 1) codes.push((await call('POST', '/api/auth/passkeys/authentication/password', { challengeId, password: 'Outra#Senha2026' })).code);
      expect(codes).toEqual([...Array<string>(4).fill('AUTH_PASSWORD_CURRENT_INVALID'), 'TOTP_CHALLENGE_INVALID', 'TOTP_CHALLENGE_INVALID']);
      expect((await call('POST', '/api/auth/login', { email: user.email, password: PASSWORD })).code).toBe('LOGIN_BRUTE_FORCE_BLOCKED');
      const { challengeId: next } = (await enter(user, key, { userVerified: false })).data;
      expect((await call('POST', '/api/auth/passkeys/authentication/password', { challengeId: next, password: PASSWORD })).code).toBe('LOGIN_BRUTE_FORCE_BLOCKED');
    }, 60_000);

    it('com segundo fator, o código do aplicativo ou de recuperação completa a entrada', async () => {
      const { user, session, key } = await keyHolder();
      const { secret, recoveryCodes } = await enableTotp(asSession((await withPasskey(session, key)).data));
      for (const code of [() => nextCode(secret), () => recoveryCodes[0]!]) {
        const pending = await enter(user, key, { userVerified: false });
        expect(pending.data).toMatchObject({ status: 'totp_required', methods: ['totp', 'recovery_code', 'password'] });
        const entered = await call('POST', '/api/auth/login/totp', { challengeId: pending.data.challengeId, code: code() });
        expect(entered.status, entered.body).toBe(200);
        expect((await createApiKey(asSession(entered.data))).status).toBe(200);
      }
      const again = await enter(user, key, { userVerified: false });
      expect((await call('POST', '/api/auth/login/totp', { challengeId: again.data.challengeId, code: recoveryCodes[0]! })).code).toBe('TOTP_CODE_INVALID');
    }, 60_000);

    it('conta sem senha, segundo fator nem códigos: não entra por ela', async () => {
      const user = await person({ password: false, google: true });
      const { key } = await enroll(await openSession(user), { userVerified: false });
      await withoutCodes(user);
      expect(await enter(user, key, { userVerified: false })).toMatchObject({ status: 403, code: 'PASSKEY_VERIFICATION_REQUIRED', cookie: undefined });
      expect((await enter(user, key)).status).toBe(200);
    }, 60_000);

    it('não confirma a identidade de quem já está dentro', async () => {
      const { session, key } = await keyHolder();
      expect(await withPasskey(session, key, { userVerified: false })).toMatchObject({ status: 403, code: 'PASSKEY_VERIFICATION_REQUIRED' });
    }, 60_000);

    it('quem só tem essa chave liga o segundo fator entrando de novo com a chave e a senha, e chega à ação', async () => {
      const { user, session, key } = await keyHolder({ userVerified: false });
      await withoutCodes(user);
      const confirmed = await withPassword(session);
      expect(await call('POST', '/api/auth/totp/setup', { currentPassword: PASSWORD }, confirmed)).toMatchObject({
        status: 403, ...STEP_UP, details: { methods: ['passkey'], reauthentication: 'password' },
      });

      const { challengeId } = (await enter(user, key, { userVerified: false })).data;
      const again = asSession(await ok('POST', '/api/auth/passkeys/authentication/password', { challengeId, password: PASSWORD }));
      expect(await createApiKey(again)).toMatchObject({ status: 403, ...STEP_UP });
      const { secret } = await enableTotp(again);
      expect((await createApiKey(await withCode(again, nextCode(secret)))).status).toBe(200);
    }, 60_000);
  });

  describe('quem participa de mais de uma empresa', () => {
    it('escolhe a empresa como no login por senha, sem usar a chave de novo', async () => {
      const user = await person({ tenants: 2 });
      const { key } = await enroll(await withPassword(await signIn(user)));
      const asked = await enter(user, key);
      expect(asked).toMatchObject({ status: 409, code: 'LOGIN_TENANT_SELECTION_REQUIRED', cookie: undefined });
      expect(asked.details).toEqual({
        challengeId: expect.any(String), expiresAt: expect.any(String),
        tenants: user.tenants.map((tenant, index) => ({ id: tenant.id, slug: tenant.slug, name: `Inquilino ${index}` })),
      });

      const { challengeId } = asked.details;
      const choose = (tenantSlug: string) => call('POST', '/api/auth/passkeys/authentication/tenant', { challengeId, tenantSlug });
      const stranger = await person();
      expect(await choose(stranger.tenants[0]!.slug)).toMatchObject({ status: 401, code: 'LOGIN_PASSWORD_INVALID', cookie: undefined });
      // O desafio de escolher a empresa não serve como segundo passo de outro login.
      expect((await call('POST', '/api/auth/passkeys/authentication/password', { challengeId, password: PASSWORD })).code).toBe('TOTP_CHALLENGE_INVALID');
      const entered = await choose(user.tenants[1]!.slug);
      expect(entered.status, entered.body).toBe(200);
      expect(entered.data).toMatchObject({ tenant: { tenantId: user.tenants[1]!.id } });
      expect(await choose(user.tenants[0]!.slug)).toMatchObject({ status: 401, code: 'TOTP_CHALLENGE_INVALID' });

      const direct = await call('POST', '/api/auth/passkeys/authentication/verify', {
        email: user.email, tenantSlug: user.tenants[0]!.slug, response: key.answer(await loginOptions(user)),
      });
      expect(direct.data).toMatchObject({ tenant: { tenantId: user.tenants[0]!.id } });
    }, 60_000);

    it('a chave que não confere a pessoa ainda pede a senha depois da empresa', async () => {
      const user = await person({ tenants: 2 });
      const { key } = await enroll(await withPassword(await signIn(user)));
      await withoutCodes(user);
      const { challengeId } = (await enter(user, key, { userVerified: false })).details;
      const pending = await call('POST', '/api/auth/passkeys/authentication/tenant', { challengeId, tenantSlug: user.tenants[1]!.slug });
      expect(pending.data).toMatchObject({ status: 'password_required' });
      expect(pending.cookie).toBeUndefined();
      const entered = await ok('POST', '/api/auth/passkeys/authentication/password', { challengeId: pending.data.challengeId, password: PASSWORD });
      expect(entered).toMatchObject({ tenant: { tenantId: user.tenants[1]!.id } });
    }, 60_000);

    it('conta desativada ou senha trocada entre os passos: nenhuma sessão', async () => {
      for (const change of ["UPDATE users SET status = 'inactive' WHERE id = $1", 'UPDATE user_credentials SET password_version = password_version + 1 WHERE user_id = $1']) {
        const user = await person({ tenants: 2 });
        const { key } = await enroll(await withPassword(await signIn(user)));
        const { challengeId } = (await enter(user, key)).details;
        const before = await sessions(user);
        await scenario.db.query(change, [user.id]);
        expect(await call('POST', '/api/auth/passkeys/authentication/tenant', { challengeId, tenantSlug: user.tenants[0]!.slug })).toMatchObject({ status: 401, cookie: undefined });
        expect(await sessions(user)).toBe(before);
      }
    }, 60_000);
  });

  describe('confirmação de identidade', () => {
    const anyId = randomUUID();
    const SENSITIVE: Array<['POST' | 'PATCH' | 'DELETE', string]> = [
      ['POST', '/api/developer/api-keys'], ['PATCH', `/api/developer/api-keys/${anyId}`], ['POST', `/api/developer/api-keys/${anyId}/toggle`],
      ['POST', `/api/developer/api-keys/${anyId}/rotate`], ['DELETE', `/api/developer/api-keys/${anyId}`],
      ['POST', '/api/fiscal/v2/certificates'], ['DELETE', `/api/fiscal/v2/certificates/${anyId}`], ['POST', '/api/fiscal/certificate'],
    ];

    it('sem confirmação forte, todas as ações sensíveis são recusadas dizendo o que a pessoa tem', async () => {
      const user = await person();
      const session = await signIn(user);
      const old = new Date(Date.now() - 6 * 60_000);
      const weak = [session, await withPassword(session), await openSession(user, ['webauthn'], old), await openSession(user, ['otp', 'recovery'], old), await openSession(user, ['hwk', 'pwd'])];
      for (const current of weak) {
        for (const [method, url] of SENSITIVE) {
          const refused = await call(method, url, {}, current);
          expect(refused, `${method} ${url}`).toMatchObject({ status: 403, ...STEP_UP });
          expect(refused.details, `${method} ${url}`).toEqual({ methods: [], reauthentication: 'password' });
        }
      }
      for (const [method, url] of SENSITIVE) expect((await call(method, url, {}, await openSession(user, ['webauthn']))).code, `${method} ${url}`).not.toBe(STEP_UP.code);
    }, 60_000);

    it('chave, código do aplicativo e código de recuperação confirmam; o cadastro não conta', async () => {
      const { session, key } = await keyHolder();
      expect(await createApiKey(session)).toMatchObject({ status: 403, details: { methods: ['passkey', 'recovery_code'], reauthentication: 'password' } });
      const byKey = asSession((await withPasskey(session, key)).data);
      expect((await createApiKey(byKey)).status).toBe(200);
      expect(await ok('GET', '/api/auth/step-up', undefined, byKey)).toEqual({ confirmed: true, confirmedUntil: expect.any(String), methods: ['passkey', 'recovery_code'], reauthentication: 'password' });

      const { secret, recoveryCodes } = await enableTotp(byKey);
      const fresh = { token: session.token, sessionId: session.sessionId };
      expect(await createApiKey(fresh)).toMatchObject({ status: 403, details: { methods: ['passkey', 'totp', 'recovery_code'] } });
      expect((await createApiKey(await withCode(fresh, nextCode(secret)))).status).toBe(200);
      expect((await createApiKey(await withCode(fresh, recoveryCodes[1]!))).status).toBe(200);
      expect((await call('POST', '/api/auth/step-up/code', { code: recoveryCodes[1]! }, fresh)).code).toBe('TOTP_CODE_INVALID');
    }, 60_000);

    it('vale só para a sessão que a fez e cai com ela', async () => {
      const { user, session, key } = await keyHolder();
      const other = await signIn(user);
      const response = key.answer(await ok('POST', '/api/auth/passkeys/step-up/options', undefined, session) as never);
      expect(await call('POST', '/api/auth/passkeys/step-up/verify', { response }, other)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      const login = key.answer(await loginOptions(user));
      expect(await call('POST', '/api/auth/passkeys/step-up/verify', { response: login }, session)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });

      const confirmed = asSession((await withPasskey(session, key)).data);
      expect(confirmed.sessionId).toBe(session.sessionId);
      expect(await createApiKey(other)).toMatchObject({ status: 403, ...STEP_UP });
      await scenario.context.app.sessions.revokeSession({ sessionId: session.sessionId });
      expect((await createApiKey(confirmed)).status).toBe(401);
    }, 60_000);

    it('sessão roubada não cadastra método em conta que já tem um, nem sabendo a senha', async () => {
      const { session, id } = await keyHolder();
      const attempts: Array<['POST' | 'DELETE', string, Json?]> = [
        ['POST', '/api/auth/passkeys/registration/options'], ['POST', '/api/auth/totp/setup', { currentPassword: PASSWORD }],
        ['POST', '/api/auth/totp/confirm', { code: '123456' }], ['POST', '/api/auth/recovery-codes'], ['DELETE', `/api/auth/passkeys/${id}`],
      ];
      for (const current of [session, await withPassword(session)]) {
        for (const [method, url, payload] of attempts) {
          const refused = await call(method, url, payload, current);
          expect(refused, url).toMatchObject({ status: 403, ...STEP_UP });
          expect(refused.details, url).toEqual({ methods: ['passkey', 'recovery_code'], reauthentication: 'password' });
        }
      }
    }, 60_000);

    it('sem método nenhum, cadastrar pede a senha ou, sem senha, ter acabado de entrar', async () => {
      const session = await signIn(await person());
      for (const url of ['/api/auth/passkeys/registration/options', '/api/auth/recovery-codes']) {
        expect(await call('POST', url, undefined, session)).toMatchObject({ status: 403, code: 'AUTH_REAUTH_REQUIRED', details: { reauthentication: 'password' } });
      }
      expect(await call('POST', '/api/auth/step-up/password', { currentPassword: 'Outra#Senha2026' }, session)).toMatchObject({ status: 400, code: 'AUTH_PASSWORD_CURRENT_INVALID' });

      const google = await openSession(await person({ password: false, google: true }));
      await scenario.db.query("UPDATE auth_sessions SET created_at = now() - interval '6 minutes' WHERE id = $1", [google.sessionId]);
      expect(await call('POST', '/api/auth/passkeys/registration/options', undefined, google)).toMatchObject({ status: 403, code: 'AUTH_REAUTH_REQUIRED', details: { reauthentication: 'recent_login' } });
    }, 60_000);
  });

  describe('códigos de recuperação da conta', () => {
    it('dez, só o hash guardado, uma vez cada; gerar de novo invalida os anteriores', async () => {
      const user = await person();
      const session = await signIn(user);
      const generate = async (current: Session) => (await ok('POST', '/api/auth/recovery-codes', undefined, current)).recoveryCodes as string[];
      const first = await generate(await withPassword(session));
      expect(new Set(first).size).toBe(10);
      expect(await ok('GET', '/api/auth/recovery-codes', undefined, session)).toEqual({ remaining: 10, generatedAt: expect.any(String) });
      const { rows } = await scenario.db.query('SELECT codes_hash FROM account_recovery_codes WHERE user_id = $1', [user.id]);
      expect(rows[0].codes_hash).toHaveLength(10);
      for (const code of first) expect(JSON.stringify(rows)).not.toContain(code);

      const together = await Promise.all([1, 2].map(() => call('POST', '/api/auth/step-up/code', { code: first[0]! }, session)));
      expect(together.map((answer) => answer.status).sort()).toEqual([200, 400]);
      expect(await call('POST', '/api/auth/recovery-codes', undefined, await withPassword(session))).toMatchObject({ status: 403, ...STEP_UP, details: { methods: ['recovery_code'] } });
      const second = await generate(await withCode(session, first[1]!));
      expect((await call('POST', '/api/auth/step-up/code', { code: first[2]! }, session)).code).toBe('TOTP_CODE_INVALID');
      expect((await createApiKey(await withCode(session, second[0]!))).status).toBe(200);
    }, 60_000);

    it('dez erros seguidos travam a conferência, mesmo com o código certo', async () => {
      const user = await person();
      const { recoveryCodes } = await ok('POST', '/api/auth/recovery-codes', undefined, await withPassword(await signIn(user))) as { recoveryCodes: string[] };
      // A trava é da pessoa: abrir outra sessão não recomeça a conta.
      for (let turn = 0; turn < 10; turn += 1) expect((await call('POST', '/api/auth/step-up/code', { code: '000000' }, await openSession(user))).status).toBe(400);
      const session = await openSession(user);
      expect(await call('POST', '/api/auth/step-up/code', { code: recoveryCodes[0]! }, session)).toMatchObject({ status: 429, code: 'TOTP_LOCKED' });
      scenario.advanceClock(16 * 60_000);
      expect((await call('POST', '/api/auth/step-up/code', { code: recoveryCodes[0]! }, session)).status).toBe(200);
    }, 60_000);

    it('os códigos gerados com o aplicativo continuam valendo e passam para a conta ao desligar', async () => {
      const user = await person();
      const session = await signIn(user);
      const { recoveryCodes } = await enableTotp(session);
      const confirmed = await withCode(session, recoveryCodes[0]!);
      expect(await ok('GET', '/api/auth/recovery-codes', undefined, session)).toMatchObject({ remaining: 9 });
      expect((await call('POST', '/api/auth/totp/disable', { code: '000000' }, confirmed)).code).toBe('TOTP_CODE_INVALID');
      expect((await scenario.db.query('SELECT failed_attempts FROM user_totp WHERE user_id = $1', [user.id])).rows[0].failed_attempts).toBe(1);
      await ok('POST', '/api/auth/totp/disable', { code: recoveryCodes[1]! }, confirmed);
      expect(await ok('GET', '/api/auth/recovery-codes', undefined, session)).toMatchObject({ remaining: 8 });
      expect((await createApiKey(await withCode(session, recoveryCodes[2]!))).status).toBe(200);
      expect((await call('POST', '/api/auth/step-up/code', { code: recoveryCodes[1]! }, session)).code).toBe('TOTP_CODE_INVALID');
    }, 60_000);

    it('a pessoa só alcança os próprios códigos no banco', async () => {
      const [mine, other] = [await person(), await person()];
      await ok('POST', '/api/auth/recovery-codes', undefined, await withPassword(await signIn(mine)));
      const seen = (userId: string) => scenario.context.database.withCredentialUserId(userId, async (tx) => (await tx.execute('SELECT user_id FROM account_recovery_codes')).rows.length);
      expect(await seen(other.id)).toBe(0);
      expect(await seen(mine.id)).toBe(1);
      expect((await scenario.context.database.getClient().execute('SELECT user_id FROM account_recovery_codes')).rows).toHaveLength(0);
    }, 60_000);
  });

  describe('remover chave e a última entrada da conta', () => {
    const removeKey = (session: Session, id: string) => call('DELETE', `/api/auth/passkeys/${id}`, undefined, session);
    const strong = (user: Person) => openSession(user, ['webauthn']);

    it('encerra as outras sessões, mantém a atual, registra e avisa', async () => {
      const { user, session, key, id } = await keyHolder();
      const other = await signIn(user);
      const current = asSession((await withPasskey(session, key)).data);
      const pending = await loginOptions(user);
      const removed = await removeKey(current, id);
      expect(removed.data).toEqual({ removed: true, revokedOtherSessions: 1 });
      expect((await call('GET', '/api/auth/me', undefined, other)).status).toBe(401);
      expect((await call('GET', '/api/auth/me', undefined, current)).status).toBe(200);
      expect((await call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response: key.answer(pending) })).status).toBe(401);
      expect(await removeKey(current, id)).toMatchObject({ status: 404, code: 'PASSKEY_NOT_FOUND' });
      const events = (await scenario.db.query("SELECT action, reason_code FROM auth_session_audit_events WHERE user_id = $1 AND action IN ('credential_removed', 'passkey_removed') AND status = 'success'", [user.id])).rows;
      expect(events).toEqual(expect.arrayContaining([{ action: 'credential_removed', reason_code: 'PASSKEY_REMOVED' }, { action: 'passkey_removed', reason_code: null }]));
      expect((await scenario.db.query("SELECT 1 FROM dz23_api.auth_password_reset_request_outbox WHERE recipient_email = $1 AND delivery_kind = 'security_notice' AND notice_event = 'passkey_removed'", [user.email])).rowCount).toBe(1);
    }, 60_000);

    it('a chave de outra pessoa não é alcançada', async () => {
      const [mine, other] = [await keyHolder(), await keyHolder()];
      expect(await removeKey(await strong(mine.user), other.id)).toMatchObject({ status: 404, code: 'PASSKEY_NOT_FOUND' });
      expect((await enter(other.user, other.key)).status).toBe(200);
    }, 60_000);

    it('sem senha nem Google, a última chave fica; segundo fator e códigos não contam', async () => {
      const user = await person({ password: false });
      const { id } = await enroll(await openSession(user));
      const session = await strong(user);
      const { secret } = await enableTotp(session, '');
      await ok('POST', '/api/auth/recovery-codes', undefined, session);
      expect(await removeKey(session, id)).toMatchObject({ status: 409, code: 'AUTH_LAST_SIGN_IN_METHOD' });
      expect(await call('POST', '/api/auth/totp/disable', { code: nextCode(secret) }, session)).toMatchObject({ status: 409, code: 'AUTH_LAST_SIGN_IN_METHOD' });
      expect((await ok('GET', '/api/auth/passkeys', undefined, session)).passkeys).toHaveLength(1);
    }, 60_000);

    it('senha aposentada não conta; senha ativa e Google vinculado contam', async () => {
      const retired = await keyHolder();
      await scenario.db.query("UPDATE user_credentials SET status = 'revoked' WHERE user_id = $1", [retired.user.id]);
      expect(await removeKey(await strong(retired.user), retired.id)).toMatchObject({ status: 409, code: 'AUTH_LAST_SIGN_IN_METHOD' });
      const google = await person({ password: false, google: true });
      const { id } = await enroll(await openSession(google));
      expect((await removeKey(await strong(google), id)).status).toBe(200);
    }, 60_000);

    it('duas remoções ao mesmo tempo, de sessões diferentes: uma chave sempre fica', async () => {
      for (let turn = 0; turn < 5; turn += 1) {
        const user = await person({ password: false });
        const ids = [(await enroll(await openSession(user))).id, (await enroll(await strong(user))).id];
        const holders = [await strong(user), await strong(user)];
        const answers = await Promise.all(ids.map((id, index) => removeKey(holders[index]!, id)));
        // Quem perde a corrida é recusado pela última entrada ou porque a própria sessão caiu com a primeira remoção.
        expect(answers.filter((answer) => answer.status === 200)).toHaveLength(1);
        const { rows } = await scenario.db.query('SELECT id FROM user_passkeys WHERE user_id = $1', [user.id]);
        expect(rows).toHaveLength(1);
      }
      const user = await person({ password: false });
      const ids = [(await enroll(await openSession(user))).id, (await enroll(await strong(user))).id];
      const session = await strong(user);
      const answers = await Promise.all(ids.map((id) => removeKey(session, id)));
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      expect(answers.find((answer) => answer.status === 409)?.code).toBe('AUTH_LAST_SIGN_IN_METHOD');
    }, 60_000);
  });

  it('quem perdeu o único método pede revisão pelo link do e-mail, e a liberação retira tudo', async () => {
    const { user, session } = await keyHolder();
    // O relógio dos códigos anda à frente neste cenário; eles nasceram com a chave, ontem.
    await scenario.db.query("UPDATE account_recovery_codes SET generated_at = now() - interval '1 day' WHERE user_id = $1", [user.id]);
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await scenario.context.app.accountFlows.seedPasswordResetForTest({ token, userId: user.id });
    await ok('POST', '/api/auth/second-factor-requests', { resetToken: token });
    const { rows } = await scenario.db.query('SELECT id FROM auth_second_factor_requests WHERE user_id = $1', [user.id]);
    const admin = await person();
    await accountChangesFor(scenario.context.app).resolveSecondFactorRequest({
      id: rows[0].id, platformActorId: admin.id, decision: 'release', reason: 'Falei com a pessoa e conferi o cadastro', identityCheck: 'phone_call',
    });
    expect((await call('GET', '/api/auth/me', undefined, session)).status).toBe(401);
    expect((await scenario.db.query('SELECT 1 FROM user_passkeys WHERE user_id = $1', [user.id])).rowCount).toBe(0);
  }, 60_000);
});
