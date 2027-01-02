import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';
import { VirtualAuthenticator } from './helpers/virtual-authenticator.js';

import type { Json, Person, Session } from './helpers/passkey-scenario.js';

/*
 * R-CHAVE-05 a 07: o que acontece com as chaves de acesso quando a pessoa redefine ou troca a senha e encerra sessões, quem
 * é avisado, o que o banco garante sozinho, o que a entrada responde e o que cada endereço (site e Administração Master)
 * aceita. Pela rota HTTP, contra o PostgreSQL real.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const NEW_PASSWORD = 'Terceira#Senha2026';
const ADMIN = 'http://localhost:5174';
const STEP_UP = { status: 403, code: 'AUTH_STEP_UP_REQUIRED' };
const DEVICE = expect.stringContaining('Chrome');

describeWithDatabase('chave de acesso na recuperação da conta', () => {
  const scenario = passkeyScenario({ WEBAUTHN_ADMIN_ORIGIN: ADMIN, CORS_ORIGIN: `http://localhost:5173,${ADMIN}` });
  const { call, ok, person, asSession, signIn, openSession, withPassword, withCode, enroll, loginOptions, enter, passwordFirst, afterPassword, withPasskey, sessions, nextCode, enableTotp, createApiKey, keyHolder } = scenario;

  beforeAll(scenario.start, 60_000);
  afterAll(scenario.stop);
  afterEach(() => { vi.restoreAllMocks(); });

  async function reset(user: Person, password = NEW_PASSWORD, code?: string) {
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await scenario.context.app.accountFlows.seedPasswordResetForTest({ token, userId: user.id });
    return call('POST', '/api/auth/password/reset/confirm', { token, password, ...(code ? { code } : {}) });
  }
  type Review = { ticket: string; expiresAt: string; passkeys: Json[] };
  const resetAndReview = async (user: Person) => {
    const done = await reset(user);
    expect(done.status, done.body).toBe(200);
    return done.data.passkeyReview as Review;
  };
  const login = (user: Person, password: string) => call('POST', '/api/auth/login', { email: user.email, password, tenantSlug: user.tenants[0]!.slug });
  const reauthenticated = async (session: Session, password = NEW_PASSWORD) => asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: password }, session));
  const reviewKey = async (review: Review, passkeyId: string, key: VirtualAuthenticator) => {
    const options = await ok('POST', '/api/auth/passkeys/review/options', { ticket: review.ticket, passkeyId });
    return call('POST', '/api/auth/passkeys/review/verify', { ticket: review.ticket, passkeyId, response: key.answer(options as never) });
  };
  const finish = (review: Review) => call('POST', '/api/auth/passkeys/review/finish', { ticket: review.ticket });
  const keysOf = async (user: Person) => (await scenario.db.query(
    "SELECT id, to_jsonb(passkey)->>'suspended_at' IS NOT NULL AS suspended FROM user_passkeys passkey WHERE user_id = $1 ORDER BY created_at", [user.id])).rows as Array<{ id: string; suspended: boolean }>;
  const notices = async (user: Person) => (await scenario.db.query(
    "SELECT to_jsonb(notice)->>'notice_event' AS event, to_jsonb(notice)->>'notice_device' AS device FROM dz23_api.auth_password_reset_request_outbox notice WHERE recipient_email = $1 AND delivery_kind = 'security_notice' ORDER BY created_at, id", [user.email],
  )).rows as Array<{ event: string | null; device: string | null }>;
  const methodsOf = (entered: Json) => (JSON.parse(Buffer.from((entered.accessToken as string).split('.')[1]!, 'base64url').toString('utf8')) as { amr: string[] }).amr;
  const cookieOf = (answer: { cookie: unknown }) => `dz23_rt=${/dz23_rt=([^;]*)/u.exec(String(answer.cookie))?.[1] ?? ''}`;

  describe('redefinir a senha pelo e-mail', () => {
    it('a chave cadastrada antes não entra, não confirma e a pessoa a remove só com a senha nova', async () => {
      const owner = await person();
      const other = await enroll(await withPassword(await signIn(owner)), {}, 'Celular');
      const inside = asSession((await enter(owner, other.key)).data);
      expect((await createApiKey(inside)).status).toBe(200);

      await resetAndReview(owner);
      expect(await enter(owner, other.key)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID', cookie: undefined });
      expect(await call('GET', '/api/auth/me', undefined, inside)).toMatchObject({ status: 401 });
      expect((await login(owner, PASSWORD)).status).toBe(401);
      expect((await scenario.db.query('SELECT active FROM developer_api_keys WHERE tenant_id = $1', [owner.tenants[0]!.id])).rows).toEqual([{ active: false }]);

      const session = asSession((await login(owner, NEW_PASSWORD)).data);
      expect((await ok('GET', '/api/auth/passkeys', undefined, session)).passkeys).toEqual([expect.objectContaining({ id: other.id, suspended: true })]);
      expect(await call('POST', '/api/auth/passkeys/step-up/options', undefined, session)).toMatchObject({ status: 404 });
      expect(await call('DELETE', `/api/auth/passkeys/${other.id}`, undefined, session)).toMatchObject({ status: 403, code: 'AUTH_REAUTH_REQUIRED' });
      const confirmed = await reauthenticated(session);
      expect((await call('DELETE', `/api/auth/passkeys/${other.id}`, undefined, confirmed)).status).toBe(200);
      const { key } = await enroll(await withCode(confirmed, (other.saved.recoveryCodes as string[])[0]!));
      expect((await enter(owner, key)).status).toBe(200);
      expect(await enter(owner, other.key)).toMatchObject({ status: 401 });
    }, 60_000);

    it('na mesma tela a pessoa reativa, com o aparelho, só as que reconhece; as outras são removidas', async () => {
      const { user, session, key, id } = await keyHolder();
      const other = await enroll(asSession((await withPasskey(session, key)).data), {}, 'Outro');
      const review = await resetAndReview(user);
      expect(review.passkeys).toHaveLength(2);
      expect(review.passkeys).toEqual(expect.arrayContaining([
        { id, name: 'Aparelho', deviceType: 'singleDevice', backedUp: false, suspended: true, createdAt: expect.any(String), lastUsedAt: expect.any(String) },
        { id: other.id, name: 'Outro', deviceType: 'singleDevice', backedUp: false, suspended: true, createdAt: expect.any(String) },
      ]));

      // O aparelho de outra chave não reativa esta.
      expect(await reviewKey(review, id, other.key)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID' });
      const reactivated = await reviewKey(review, id, key);
      expect(reactivated.data).toMatchObject({ id, suspended: false });
      expect((await enter(user, key)).status).toBe(200);
      expect(await enter(user, other.key)).toMatchObject({ status: 401 });
      expect((await finish(review)).data).toEqual({ removed: 1, kept: 0 });
      expect(await keysOf(user)).toEqual([{ id, suspended: false }]);
      expect(await finish(review)).toMatchObject({ status: 410, code: 'PASSKEY_REVIEW_EXPIRED' });
      expect(await call('POST', '/api/auth/passkeys/review/options', { ticket: review.ticket, passkeyId: id })).toMatchObject({ status: 410, code: 'PASSKEY_REVIEW_EXPIRED' });
    }, 60_000);

    it('o bilhete da revisão não abre sessão, vence, não alcança outra conta e só o hash fica guardado', async () => {
      const [mine, other] = [await keyHolder(), await keyHolder()];
      const review = await resetAndReview(mine.user);
      await resetAndReview(other.user);
      expect((await scenario.db.query('SELECT 1 FROM passkey_challenges WHERE challenge = $1', [review.ticket])).rowCount).toBe(0);
      expect(await call('GET', '/api/auth/me', undefined, { token: review.ticket, sessionId: '' })).toMatchObject({ status: 401 });
      expect(await call('POST', '/api/auth/passkeys/review/options', { ticket: review.ticket, passkeyId: other.id })).toMatchObject({ status: 404, code: 'PASSKEY_NOT_FOUND' });
      expect(await call('POST', '/api/auth/passkeys/review/finish', { ticket: 'A'.repeat(43) })).toMatchObject({ status: 410 });

      const options = await ok('POST', '/api/auth/passkeys/review/options', { ticket: review.ticket, passkeyId: mine.id });
      await scenario.db.query("UPDATE passkey_challenges SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND purpose = 'reactivation_ticket'", [mine.user.id]);
      expect(await call('POST', '/api/auth/passkeys/review/verify', { ticket: review.ticket, passkeyId: mine.id, response: mine.key.answer(options as never) })).toMatchObject({ status: 410 });
      expect(await finish(review)).toMatchObject({ status: 410 });
      expect([...await keysOf(mine.user), ...await keysOf(other.user)]).toEqual([{ id: mine.id, suspended: true }, { id: other.id, suspended: true }]);
    }, 60_000);

    it('concluir duas vezes ao mesmo tempo conclui uma; um pedido novo de senha encerra o bilhete anterior', async () => {
      const { user } = await keyHolder();
      const review = await resetAndReview(user);
      const answers = await Promise.all([finish(review), finish(review)]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 410]);

      const again = await keyHolder();
      const first = await resetAndReview(again.user);
      const second = await resetAndReview(again.user);
      expect(await finish(first)).toMatchObject({ status: 410 });
      expect((await finish(second)).status).toBe(200);
    }, 60_000);

    it('quem deixou para depois reativa em Segurança, confirmando a senha e com o aparelho', async () => {
      const { user, key, id } = await keyHolder();
      await resetAndReview(user);
      const session = asSession((await login(user, NEW_PASSWORD)).data);
      const url = `/api/auth/passkeys/${id}/reactivation`;
      expect(await call('POST', `${url}/options`, undefined, session)).toMatchObject({ status: 403, code: 'AUTH_REAUTH_REQUIRED' });
      const confirmed = await reauthenticated(session);
      const response = key.answer(await ok('POST', `${url}/options`, undefined, confirmed) as never);
      // A prova é da sessão que pediu.
      expect(await call('POST', `${url}/verify`, { response }, asSession((await login(user, NEW_PASSWORD)).data))).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect((await ok('POST', `${url}/verify`, { response }, confirmed))).toMatchObject({ id, suspended: false });
      expect((await enter(user, key)).status).toBe(200);
      expect(await call('POST', `${url}/options`, undefined, confirmed)).toMatchObject({ status: 404 });
    }, 60_000);

    it('o segundo fator ligado continua sendo pedido, para redefinir, entrar e remover', async () => {
      const { user, session, key, id } = await keyHolder();
      const { secret, recoveryCodes } = await enableTotp(asSession((await withPasskey(session, key)).data));
      const refused = await reset(user);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      expect(await keysOf(user)).toEqual([{ id, suspended: false }]);
      expect((await reset(user, NEW_PASSWORD, recoveryCodes[0]!)).status).toBe(200);
      expect(await keysOf(user)).toEqual([{ id, suspended: true }]);

      const asked = await login(user, NEW_PASSWORD);
      expect(asked.cookie).toBeUndefined();
      const entered = asSession(await ok('POST', '/api/auth/login/totp', { challengeId: (asked.data ?? asked.details).challengeId as string, code: nextCode(secret) }));
      const old = await openSession(user);
      expect(await call('DELETE', `/api/auth/passkeys/${id}`, undefined, await reauthenticated(old))).toMatchObject({ ...STEP_UP, details: { methods: ['totp', 'recovery_code'] } });
      expect((await call('DELETE', `/api/auth/passkeys/${id}`, undefined, entered)).status).toBe(200);
    }, 60_000);

    it('códigos de recuperação gerados antes não impedem de remover a chave com a senha nova', async () => {
      const { user, session, key, id } = await keyHolder();
      await ok('POST', '/api/auth/recovery-codes', undefined, asSession((await withPasskey(session, key)).data));
      await resetAndReview(user);
      const confirmed = await reauthenticated(asSession((await login(user, NEW_PASSWORD)).data));
      expect((await call('DELETE', `/api/auth/passkeys/${id}`, undefined, confirmed)).status).toBe(200);
      expect(await keysOf(user)).toEqual([]);
    }, 60_000);

    it('chave cadastrada antes de o e-mail ser comprovado é removida, sem revisão', async () => {
      const { user } = await keyHolder();
      await scenario.db.query('UPDATE user_credentials SET email_verified = false WHERE user_id = $1', [user.id]);
      expect((await reset(user)).data).not.toHaveProperty('passkeyReview');
      expect(await keysOf(user)).toEqual([]);
    }, 60_000);

    it('quem não tem chave não recebe revisão', async () => {
      expect((await reset(await person())).data).not.toHaveProperty('passkeyReview');
    }, 60_000);
  });

  describe('trocar a senha por dentro e encerrar as sessões', () => {
    const change = (session: Session, cookie: string) => call('POST', '/api/auth/password/change', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, session, { cookie });
    async function opened(user: Person) {
      const entered = await login(user, PASSWORD);
      return { session: asSession(entered.data), cookie: cookieOf(entered) };
    }
    const signOutAll = (session: Session, cookie: string) => call('POST', '/api/auth/logout', { sessionId: session.sessionId, revokeAllDevices: true }, session, { cookie });

    it.each([
      ['trocar a senha', change, 1],
      ['encerrar as outras sessões', (session: Session) => call('POST', '/api/auth/sessions/revoke-others', {}, session), 1],
      ['sair de todos os aparelhos', signOutAll, 0],
    ] as const)('%s pede um método que já existia e mantém a chave', async (_name, act, left) => {
      const { user, key, id } = await keyHolder();
      const { session, cookie } = await opened(user);
      const before = await sessions(user);
      for (const weak of [session, await withPassword(session)]) expect(await act(weak, cookie)).toMatchObject(STEP_UP);
      expect(await sessions(user)).toBe(before);
      expect((await login(user, NEW_PASSWORD)).status).toBe(401);

      const confirmed = asSession((await withPasskey(session, key)).data);
      const done = await act(confirmed, cookie);
      expect(done.status, done.body).toBe(200);
      expect(await sessions(user)).toBe(left);
      expect(await keysOf(user)).toEqual([{ id, suspended: false }]);
      expect((await enter(user, key)).status).toBe(200);
    }, 60_000);

    it('sem outro método, a senha basta: a atual na troca, a confirmada há pouco nas outras', async () => {
      const first = await opened(await person());
      expect((await change(first.session, first.cookie)).status).toBe(200);
      const second = await opened(await person());
      expect(await signOutAll(second.session, second.cookie)).toMatchObject({ status: 403, code: 'AUTH_REAUTH_REQUIRED' });
      expect((await signOutAll(await withPassword(second.session), second.cookie)).status).toBe(200);
    }, 60_000);

    it('a resposta perdida da renovação não impede sair; um cookie mais antigo impede', async () => {
      const { session, cookie } = await opened(await person());
      const renew = (current: string) => call('POST', '/api/auth/refresh', { sessionId: session.sessionId, attemptId: randomUUID() }, undefined, { cookie: current });
      const leave = (current: string) => call('POST', '/api/auth/logout', { sessionId: session.sessionId }, undefined, { cookie: current });
      const second = cookieOf(await renew(cookie));
      expect((await renew(second)).status).toBe(200);
      expect(await leave(cookie)).toMatchObject({ status: 401 });
      expect((await call('GET', '/api/auth/me', undefined, session)).status).toBe(200);
      expect((await leave(second)).status).toBe(200);
      expect((await call('GET', '/api/auth/me', undefined, session)).status).toBe(401);
    }, 60_000);
  });

  it('todo método que nasce, volta ou sai entra na fila de aviso, com o aparelho do navegador e não o nome digitado', async () => {
    const { user, session, key, id } = await keyHolder();
    expect(await notices(user)).toEqual([{ event: 'passkey_added', device: DEVICE }]);
    const confirmed = asSession((await withPasskey(session, key)).data);
    const { secret } = await enableTotp(confirmed);
    await ok('POST', '/api/auth/recovery-codes', undefined, confirmed);
    await ok('POST', '/api/auth/totp/disable', { code: nextCode(secret) }, confirmed);
    const second = await enroll(confirmed, {}, 'Nome digitado');
    await ok('DELETE', `/api/auth/passkeys/${second.id}`, undefined, confirmed);
    const review = await resetAndReview(user);
    expect((await reviewKey(review, id, key)).status).toBe(200);
    expect((await finish(review)).data).toEqual({ removed: 0, kept: 0 });
    const queued = await notices(user);
    expect(queued.map((notice) => notice.event)).toEqual([
      'passkey_added', 'second_factor_enabled', 'recovery_codes_generated', 'second_factor_disabled', 'passkey_added', 'passkey_removed', 'passkeys_suspended', 'passkey_reactivated',
    ]);
    for (const notice of queued) expect(notice).toMatchObject({ device: DEVICE });
    expect(JSON.stringify(queued)).not.toContain('Nome digitado');
  }, 60_000);

  it('concluir a revisão removendo chaves avisa e deixa no histórico', async () => {
    const { user, id } = await keyHolder();
    const review = await resetAndReview(user);
    expect((await finish(review)).data).toEqual({ removed: 1, kept: 0 });
    expect(await keysOf(user)).not.toContainEqual(expect.objectContaining({ id }));
    expect(await notices(user)).toEqual(['passkey_added', 'passkeys_suspended', 'passkey_removed'].map((event) => ({ event, device: DEVICE })));
    const { rows } = await scenario.db.query("SELECT reason_code FROM auth_session_audit_events WHERE user_id = $1 AND action = 'credential_removed'", [user.id]);
    expect(rows.map((row) => row.reason_code)).toContain('PASSKEY_REMOVED');
  }, 60_000);

  it('cadastro recusado não avisa', async () => {
    const { user, session, key } = await keyHolder();
    const confirmed = asSession((await withPasskey(session, key)).data);
    const repeated = key.register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, confirmed) as never);
    expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'De novo', response: repeated }, confirmed)).toMatchObject({ status: 409 });
    await ok('POST', '/api/auth/totp/setup', { currentPassword: PASSWORD }, confirmed);
    expect((await call('POST', '/api/auth/totp/confirm', { code: '000000' }, confirmed)).status).toBe(400);
    expect(await notices(user)).toHaveLength(1);
  }, 60_000);

  describe('entrada', () => {
    it('a recusa é a mesma, e demora o mesmo mínimo, com ou sem conta e com ou sem chave', async () => {
      const { user } = await keyHolder();
      const answers = [];
      for (const email of [user.email, (await person()).email, `${randomUUID()}@example.com`]) {
        const options = await loginOptions({ email });
        const started = performance.now();
        const answer = await call('POST', '/api/auth/passkeys/authentication/verify', { email, response: new VirtualAuthenticator(scenario.site).answer(options) });
        expect(performance.now() - started).toBeGreaterThanOrEqual(290);
        const { requestId: _requestId, timestamp: _timestamp, ...body } = JSON.parse(answer.body) as Json;
        answers.push({ status: answer.status, body });
      }
      expect(answers[0]).toMatchObject({ status: 401, body: { code: 'PASSKEY_AUTHENTICATION_INVALID' } });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    }, 60_000);

    it('a resposta é a mesma, byte a byte, com ou sem conta, antes e depois de cadastrar, redefinir, reativar e remover', async () => {
      const { user, session, key, id } = await keyHolder();
      const emails = [user.email, (await person()).email, `${randomUUID()}@example.com`];
      const looked = vi.spyOn(scenario.context.app.users, 'getUserByEmail');
      const body = async (email: string) => {
        const answer = await call('POST', '/api/auth/passkeys/authentication/options', { email });
        const { data, requestId, timestamp } = JSON.parse(answer.body) as { data: Json; requestId: string; timestamp: string };
        expect(data.allowCredentials).toEqual([]);
        // Só estes três mudam de um pedido para o outro, e sempre com o mesmo tamanho.
        return [data.challenge as string, requestId, timestamp].reduce((text, value) => text.replaceAll(value, '#'.repeat(value.length)), answer.body);
      };
      const reference = await body(emails[2]!);
      const same = async () => {
        looked.mockClear();
        for (const email of [...emails, ...emails, emails[0]!.toUpperCase()]) expect(await body(email)).toBe(reference);
        expect(looked).not.toHaveBeenCalled();
      };
      await same();
      await enroll(asSession((await withPasskey(session, key)).data), {}, 'Outro');
      await same();
      const review = await resetAndReview(user);
      await same();
      expect((await reviewKey(review, id, key)).status).toBe(200);
      await same();
      expect((await finish(review)).data).toEqual({ removed: 1, kept: 0 });
      await same();
      expect((await enter(user, key)).status).toBe(200);
      await same();
    }, 60_000);

    it('a chave que diz ser de outra pessoa é recusada; a que diz ser desta entra', async () => {
      const { user, key } = await keyHolder();
      expect(await enter(user, key, { userHandle: randomUUID() })).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID' });
      expect((await enter(user, key, { userHandle: user.id })).status).toBe(200);
    }, 60_000);

    it('o desafio de uma finalidade não serve para outra', async () => {
      const { user, session, key } = await keyHolder();
      const confirmed = asSession((await withPasskey(session, key)).data);
      const registration = await ok('POST', '/api/auth/passkeys/registration/options', undefined, confirmed) as never;
      const refused = { status: 400, code: 'PASSKEY_CHALLENGE_INVALID' };
      expect(await call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response: key.answer(registration) })).toMatchObject(refused);
      expect(await call('POST', '/api/auth/passkeys/step-up/verify', { response: key.answer(registration) }, confirmed)).toMatchObject(refused);
      for (const options of [await loginOptions(user), await ok('POST', '/api/auth/passkeys/step-up/options', undefined, confirmed) as never]) {
        const response = new VirtualAuthenticator(scenario.site).register(options);
        expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'Outra', response }, confirmed)).toMatchObject(refused);
      }
    }, 60_000);

    it('conta desativada ou sessão encerrada entre pedir e responder: nada nasce', async () => {
      const { user, key } = await keyHolder();
      const response = key.answer(await loginOptions(user));
      const before = await sessions(user);
      await scenario.db.query("UPDATE users SET status = 'inactive' WHERE id = $1", [user.id]);
      expect(await call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response })).toMatchObject({ status: 401, cookie: undefined });
      expect(await sessions(user)).toBe(before);

      const other = await person();
      const session = await withPassword(await signIn(other));
      const registration = new VirtualAuthenticator(scenario.site).register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, session) as never);
      await scenario.context.app.sessions.revokeSession({ sessionId: session.sessionId });
      expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'Tarde', response: registration }, session)).toMatchObject({ status: 401 });
      expect(await keysOf(other)).toEqual([]);
    }, 60_000);
  });

  describe('a senha primeiro e a chave depois', () => {
    it('com a senha certa recebe só as próprias chaves ativas e entra com a que não conferiu a pessoa', async () => {
      const { user, session, key, id } = await keyHolder();
      const other = await enroll(asSession((await withPasskey(session, key)).data), {}, 'Outra');
      const before = await sessions(user);
      const trail = async () => (await scenario.db.query("SELECT count(*)::int AS total FROM auth_session_audit_events WHERE user_id = $1 AND action = 'passkey_authenticated'", [user.id])).rows[0].total as number;
      const recorded = await trail();
      const asked = await passwordFirst(user);
      expect(asked, asked.body).toMatchObject({ status: 200, cookie: undefined, data: { challengeId: expect.any(String), expiresAt: expect.any(String) } });
      expect(asked.data).not.toHaveProperty('accessToken');
      expect(await sessions(user)).toBe(before);
      const listed = (data: Json) => ((data.options as Json).allowCredentials as Json[]).map((item) => item.id).sort();
      const ids = [key, other.key].map((item) => item.credentialId.toString('base64url')).sort();
      expect(listed(asked.data)).toEqual(ids);

      const entered = await afterPassword(asked.data, key, { userVerified: false });
      expect(entered, entered.body).toMatchObject({ status: 200, cookie: expect.anything() });
      expect(await sessions(user)).toBe(before + 1);
      expect(methodsOf(entered.data)).toEqual(['hwk', 'pwd']);
      expect(methodsOf((await afterPassword((await passwordFirst(user)).data, key)).data)).toEqual(['webauthn']);
      expect(await trail()).toBe(recorded + 2);

      await scenario.db.query('UPDATE user_passkeys SET suspended_at = now() WHERE id = $1', [id]);
      expect(listed((await passwordFirst(user)).data)).toEqual([other.key.credentialId.toString('base64url')]);
    }, 60_000);

    it('a senha errada recusa igual ao login, com ou sem conta, sem lista nenhuma, e soma no mesmo limite', async () => {
      const { user, key } = await keyHolder();
      const stranger = { email: `${randomUUID()}@example.com` };
      const wrong = 'Errada#Senha2026';
      const plain = ({ status, body }: { status: number; body: string }) => {
        const { requestId: _requestId, timestamp: _timestamp, ...rest } = JSON.parse(body) as Json;
        return { status, body: rest };
      };
      const reference = plain(await call('POST', '/api/auth/login', { email: stranger.email, password: wrong }));
      expect(reference.status).toBe(401);
      for (const who of [stranger, user, user, user, user, user]) expect(plain(await passwordFirst(who, { password: wrong }))).toEqual(reference);
      expect(await passwordFirst(user)).toMatchObject({ code: 'LOGIN_BRUTE_FORCE_BLOCKED' });
      expect(await login(user, PASSWORD)).toMatchObject({ code: 'LOGIN_BRUTE_FORCE_BLOCKED' });
      expect((await enter(user, key)).status).toBe(200);
    }, 60_000);

    it('conta sem chave ativa é avisada só depois da senha; com mais de uma empresa, a pessoa escolhe', async () => {
      expect(await passwordFirst(await person())).toMatchObject({ status: 404, code: 'PASSKEY_NOT_FOUND', cookie: undefined });
      const user = await person({ tenants: 2 });
      const { key } = await enroll(await withPassword(await signIn(user)));
      const asked = await passwordFirst(user);
      expect(asked).toMatchObject({ status: 409, code: 'LOGIN_TENANT_SELECTION_REQUIRED', details: { tenants: [expect.anything(), expect.anything()] } });
      expect(asked.body).not.toContain(key.credentialId.toString('base64url'));
      const [, second] = user.tenants;
      const chosen = await passwordFirst(user, { tenantSlug: second!.slug });
      expect((await afterPassword(chosen.data, key, { userVerified: false })).data).toMatchObject({ tenant: { tenantId: second!.id } });
    }, 60_000);

    it('o pedido vale uma vez, para a mesma pessoa, e não se conclui por nenhum outro caminho', async () => {
      const [mine, other] = [await keyHolder(), await keyHolder()];
      const { recoveryCodes } = await ok('POST', '/api/auth/recovery-codes', undefined, asSession((await withPasskey(mine.session, mine.key)).data));
      const before = await sessions(mine.user);
      const asked = (await passwordFirst(mine.user)).data;
      const expired = { status: 401, code: 'TOTP_CHALLENGE_INVALID', cookie: undefined };
      expect(await call('POST', '/api/auth/login/totp', { challengeId: asked.challengeId, code: (recoveryCodes as string[])[0]! })).toMatchObject(expired);
      expect(await call('POST', '/api/auth/passkeys/authentication/password', { challengeId: asked.challengeId, password: PASSWORD })).toMatchObject(expired);
      expect(await call('POST', '/api/auth/passkeys/authentication/tenant', { challengeId: asked.challengeId, tenantSlug: mine.user.tenants[0]!.slug })).toMatchObject(expired);
      // A assinatura feita para a entrada comum não serve aqui, nem esta serve lá.
      expect(await afterPassword({ ...asked, options: await loginOptions(mine.user) as Json }, mine.key)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect(await call('POST', '/api/auth/passkeys/authentication/verify', { email: mine.user.email, response: mine.key.answer(asked.options as never) })).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect(await sessions(mine.user)).toBe(before);

      expect((await afterPassword(asked, mine.key)).status).toBe(200);
      expect(await afterPassword(asked, mine.key)).toMatchObject(expired);
      const again = (await passwordFirst(mine.user)).data;
      expect(await afterPassword(again, other.key)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID', cookie: undefined });
      expect(await afterPassword(again, mine.key)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      // Desafio da chave de uma pessoa com o login de outra.
      const [a, b] = [(await passwordFirst(mine.user)).data, (await passwordFirst(other.user)).data];
      expect(await afterPassword({ ...a, options: b.options }, mine.key)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
    }, 60_000);

    it('redefinir a senha no meio encerra o pedido: nada nasce', async () => {
      const { user, key } = await keyHolder();
      const asked = (await passwordFirst(user)).data;
      await resetAndReview(user);
      expect((await afterPassword(asked, key)).status).toBeGreaterThanOrEqual(400);
      expect(await sessions(user)).toBe(0);
    }, 60_000);
  });

  describe('a suspensão vale no banco, qualquer que seja o servidor', () => {
    const useOf = async (id: string) => (await scenario.db.query('SELECT counter::int, last_used_at, suspended_at IS NOT NULL AS suspended FROM user_passkeys WHERE id = $1', [id])).rows[0];
    const consumeLink = async (user: Person) => {
      await scenario.context.app.accountFlows.seedPasswordResetForTest({ token: randomUUID().replace(/-/gu, '').repeat(2), userId: user.id });
      await scenario.db.query("UPDATE auth_password_reset_tokens SET status = 'consumed', consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL", [user.id]);
    };
    const insertKey = (user: Person) => scenario.db.query(
      "INSERT INTO user_passkeys (id, user_id, credential_id, public_key, device_type, name) VALUES ($1, $2, $3, 'ficticia', 'singleDevice', 'Gravada') RETURNING suspended_at IS NOT NULL AS suspended",
      [randomUUID(), user.id, randomUUID()]);
    const asked = async (user: Person) => (await scenario.db.query('SELECT purpose FROM passkey_challenges WHERE user_id = $1', [user.id])).rows;

    it('chave suspensa não registra uso; o nome muda, e reativar com o uso junto vale', async () => {
      const { id } = await keyHolder();
      const use = (rest: string) => scenario.db.query(`UPDATE user_passkeys SET counter = counter + 1, last_used_at = now() ${rest} WHERE id = $1`, [id]);
      expect((await use('')).rowCount).toBe(1);
      await scenario.db.query('UPDATE user_passkeys SET suspended_at = now() WHERE id = $1', [id]);
      const before = await useOf(id);
      expect((await use('')).rowCount).toBe(0);
      expect(await useOf(id)).toEqual(before);
      expect((await scenario.db.query("UPDATE user_passkeys SET name = 'Outro nome' WHERE id = $1", [id])).rowCount).toBe(1);
      expect((await use(', suspended_at = NULL')).rowCount).toBe(1);
      expect(await useOf(id)).toMatchObject({ counter: before.counter + 1, suspended: false });
    }, 60_000);

    it('usar o link da redefinição suspende as chaves da pessoa, e só dela, e encerra os pedidos de chave abertos', async () => {
      const [mine, other] = [await keyHolder(), await keyHolder()];
      const confirmed = asSession((await withPasskey(mine.session, mine.key)).data);
      const pending = new VirtualAuthenticator(scenario.site).register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, confirmed) as never);
      const theirs = await asked(other.user);
      await consumeLink(mine.user);
      expect(await keysOf(mine.user)).toEqual([{ id: mine.id, suspended: true }]);
      expect(await asked(mine.user)).toEqual([]);
      expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'Pedida antes', response: pending }, confirmed)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect(await enter(mine.user, mine.key)).toMatchObject({ status: 401 });
      expect(await keysOf(other.user)).toEqual([{ id: other.id, suspended: false }]);
      expect(await asked(other.user)).toEqual(theirs);
    }, 60_000);

    it('usar o link da contratação também suspende', async () => {
      const { user, id } = await keyHolder();
      const request = randomUUID();
      await scenario.db.query(`INSERT INTO billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug, plan_code, "interval", status, user_id)
        VALUES ($1, $2, $3, 'Pessoa', 'Empresa', 'e', 'e', 'starter', 'monthly', 'email_sent', $4)`, [request, `cs_${request}`, user.email, user.id]);
      await scenario.db.query("UPDATE billing_onboarding_requests SET email_status = 'sent' WHERE id = $1", [request]);
      expect(await keysOf(user)).toEqual([{ id, suspended: false }]);
      await scenario.db.query('UPDATE billing_onboarding_requests SET setup_token_consumed_at = now() WHERE id = $1', [request]);
      expect(await keysOf(user)).toEqual([{ id, suspended: true }]);
    }, 60_000);

    it('chave gravada logo depois da redefinição só nasce ativa se o cadastro foi pedido depois dela', async () => {
      expect((await insertKey(await person())).rows).toEqual([{ suspended: false }]);
      const { user, saved } = await keyHolder();
      await resetAndReview(user);
      expect((await insertKey(user)).rows).toEqual([{ suspended: true }]);
      // A senha redefinida não basta para cadastrar outra chave: a conta ainda tem códigos.
      const back = asSession((await login(user, NEW_PASSWORD)).data);
      expect(await call('POST', '/api/auth/passkeys/registration/options', undefined, await reauthenticated(back))).toMatchObject(STEP_UP);
      const { key } = await enroll(await withCode(back, (saved.recoveryCodes as string[])[0]!));
      expect((await enter(user, key)).status).toBe(200);
      // Redefinição antiga não alcança o cadastro de hoje.
      const old = await person();
      await consumeLink(old);
      await scenario.db.query("UPDATE auth_password_reset_tokens SET consumed_at = now() - interval '16 minutes' WHERE user_id = $1", [old.id]);
      expect((await insertKey(old)).rows).toEqual([{ suspended: false }]);
    }, 60_000);
  });

  describe('o que é conferido de novo na hora de gravar', () => {
    it('o bilhete da revisão que venceu com o pedido em andamento não reativa', async () => {
      const { passkeys } = scenario.context.app;
      const { user, key, id } = await keyHolder();
      const review = await resetAndReview(user);
      const reactivate = passkeys.verifyReactivation.bind(passkeys);
      vi.spyOn(passkeys, 'verifyReactivation').mockImplementationOnce(async (requester, response, passkeyId, commit) => reactivate(requester, response, passkeyId, async (save) => {
        await scenario.db.query("UPDATE passkey_challenges SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND purpose = 'reactivation_ticket'", [user.id]);
        return commit(save);
      }));
      expect(await reviewKey(review, id, key)).toMatchObject({ status: 410, code: 'PASSKEY_REVIEW_EXPIRED' });
      expect(await keysOf(user)).toEqual([{ id, suspended: true }]);
      expect((await notices(user)).map((notice) => notice.event)).not.toContain('passkey_reactivated');
    }, 60_000);

    it('a chave que já foi usada mais adiante, entre conferir e gravar, não reativa', async () => {
      const { passkeys } = scenario.context.app;
      const { user, key, id } = await keyHolder();
      const review = await resetAndReview(user);
      const reactivate = passkeys.verifyReactivation.bind(passkeys);
      vi.spyOn(passkeys, 'verifyReactivation').mockImplementationOnce(async (requester, response, passkeyId, commit) => reactivate(requester, response, passkeyId, async (save) => {
        // Reativada e suspensa de novo no meio: o contador andou.
        await scenario.db.query('UPDATE user_passkeys SET counter = 1000, suspended_at = NULL WHERE id = $1', [id]);
        await scenario.db.query('UPDATE user_passkeys SET suspended_at = now() WHERE id = $1', [id]);
        return commit(save);
      }));
      expect(await reviewKey(review, id, key)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID' });
      expect(await keysOf(user)).toEqual([{ id, suspended: true }]);
    }, 60_000);

    it('a senha que mudou entre provar e abrir a sessão encerra a sessão, com a chave sozinha e com a senha antes', async () => {
      const { sessions: open } = scenario.context.app;
      const { user, key } = await keyHolder();
      const before = await sessions(user);
      const create = open.createSession.bind(open);
      const changing = () => vi.spyOn(open, 'createSession').mockImplementationOnce(async (input) => {
        await scenario.db.query('UPDATE user_credentials SET password_version = password_version + 1 WHERE user_id = $1', [user.id]);
        return create(input);
      });
      changing();
      expect(await enter(user, key)).toMatchObject({ status: 401, code: 'TOTP_CHALLENGE_INVALID', cookie: undefined });
      expect(await sessions(user)).toBe(before);
      const asked = (await passwordFirst(user)).data;
      changing();
      expect(await afterPassword(asked, key)).toMatchObject({ status: 401, code: 'TOTP_CHALLENGE_INVALID', cookie: undefined });
      expect(await sessions(user)).toBe(before);
    }, 60_000);
  });

  it('conta desativada entre a chave e o passo seguinte: o pedido vence, sem conferir empresa nem senha', async () => {
    for (const [tenants, verified, step] of [[2, true, 'tenant'], [1, false, 'password']] as const) {
      const user = await person({ tenants });
      const { key } = await enroll(await withPassword(await signIn(user)));
      const asked = await enter(user, key, { userVerified: verified });
      const challengeId = (asked.data ?? asked.details).challengeId as string;
      const before = await sessions(user);
      await scenario.db.query("UPDATE users SET status = 'inactive' WHERE id = $1", [user.id]);
      const body = step === 'tenant' ? { challengeId, tenantSlug: user.tenants[0]!.slug } : { challengeId, password: PASSWORD };
      expect(await call('POST', `/api/auth/passkeys/authentication/${step}`, body), step).toMatchObject({ status: 401, code: 'TOTP_CHALLENGE_INVALID', cookie: undefined });
      expect(await sessions(user)).toBe(before);
    }
  }, 60_000);

  it('sessão encerrada com o pedido já em andamento: a chave não é gravada, não volta e não há aviso', async () => {
    const { passkeys, sessions: open } = scenario.context.app;
    const user = await person();
    const session = await withPassword(await signIn(user));
    const response = new VirtualAuthenticator(scenario.site).register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, session) as never);
    const register = passkeys.verifyRegistration.bind(passkeys);
    const registering = vi.spyOn(passkeys, 'verifyRegistration').mockImplementationOnce(async (...input) => {
      await open.revokeSession({ sessionId: session.sessionId });
      return register(...input);
    });
    expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'Tarde', response }, session)).toMatchObject({ status: 401 });
    expect(registering).toHaveBeenCalledOnce();
    expect(await keysOf(user)).toEqual([]);
    expect(await notices(user)).toEqual([]);

    const holder = await keyHolder();
    await resetAndReview(holder.user);
    const back = await reauthenticated(asSession((await login(holder.user, NEW_PASSWORD)).data));
    const url = `/api/auth/passkeys/${holder.id}/reactivation`;
    const proof = holder.key.answer(await ok('POST', `${url}/options`, undefined, back) as never);
    const reactivate = passkeys.verifyReactivation.bind(passkeys);
    vi.spyOn(passkeys, 'verifyReactivation').mockImplementationOnce(async (...input) => {
      await open.revokeSession({ sessionId: back.sessionId });
      return reactivate(...input);
    });
    expect(await call('POST', `${url}/verify`, { response: proof }, back)).toMatchObject({ status: 401 });
    expect(await keysOf(holder.user)).toEqual([{ id: holder.id, suspended: true }]);
  }, 60_000);

  it('o e-mail precisa estar comprovado também quando o cadastro da chave termina', async () => {
    const user = await person();
    const session = await withPassword(await signIn(user));
    const response = new VirtualAuthenticator(scenario.site).register(await ok('POST', '/api/auth/passkeys/registration/options', undefined, session) as never);
    await scenario.db.query('UPDATE user_credentials SET email_verified = false WHERE user_id = $1', [user.id]);
    expect(await call('POST', '/api/auth/passkeys/registration/verify', { name: 'Cedo', response }, session)).toMatchObject({ code: 'AUTH_EMAIL_PROOF_REQUIRED' });
    expect(await keysOf(user)).toEqual([]);
    expect(await notices(user)).toEqual([]);
  }, 60_000);

  describe('site e Administração Master', () => {
    const at = (origin: string) => ({ origin });
    const ask = async (user: Person, origin: string) => {
      const asked = await call('POST', '/api/auth/passkeys/authentication/options', { email: user.email }, undefined, at(origin));
      expect(asked.status, asked.body).toBe(200);
      return asked.data as never;
    };
    const send = (user: Person, response: unknown, origin: string) => call('POST', '/api/auth/passkeys/authentication/verify', { email: user.email, response }, undefined, at(origin));

    it('a mesma chave entra nos dois; o pedido feito em um não se conclui no outro', async () => {
      const { user, key } = await keyHolder();
      const { origin: site } = scenario.site;
      expect((await send(user, key.answer(await ask(user, ADMIN), { origin: ADMIN }), ADMIN)).status).toBe(200);
      expect((await send(user, key.answer(await ask(user, site)), site)).status).toBe(200);
      expect(await send(user, key.answer(await ask(user, site)), ADMIN)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect(await send(user, key.answer(await ask(user, ADMIN), { origin: ADMIN }), site)).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect(await send(user, key.answer(await ask(user, ADMIN)), ADMIN)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID' });
    }, 60_000);

    it('outro endereço não pede nem conclui', async () => {
      const { user } = await keyHolder();
      for (const origin of ['http://localhost:5175', 'http://app.localhost:5173', 'https://localhost:5173', 'null']) {
        expect((await call('POST', '/api/auth/passkeys/authentication/options', { email: user.email }, undefined, at(origin))).status, origin).toBe(403);
      }
    }, 60_000);

    it('a confirmação pedida no site não vale na Administração Master', async () => {
      const { session, key } = await keyHolder();
      const response = key.answer(await ok('POST', '/api/auth/passkeys/step-up/options', undefined, session) as never);
      expect(await call('POST', '/api/auth/passkeys/step-up/verify', { response }, session, at(ADMIN))).toMatchObject({ status: 400, code: 'PASSKEY_CHALLENGE_INVALID' });
      expect((await call('POST', '/api/auth/passkeys/step-up/verify', { response }, session)).status).toBe(200);
    }, 60_000);
  });
});
