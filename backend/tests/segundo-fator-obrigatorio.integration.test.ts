import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../api/src/access-control/access.types.js';
import { PRESET_PROFILES, presetKeyForMembershipRole } from '../api/src/access-control/presets.js';
import { accountChangesFor } from '../api/src/auth/account-changes/account-change.runtime.js';
import { AccountFlowRepositoryFactory } from '../api/src/auth/index.js';
import { DrizzleAccountFlowPersistenceClient } from '../api/src/auth/account-flows/account-flow.database-client.js';
import { OutboxPasswordResetTokenIssuer } from '../api/src/auth/account-flows/password-reset-outbox.token-issuer.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';
import { requiresSecondFactor } from './helpers/segundo-fator-por-permissao.js';

import type { Json, Person, Session } from './helpers/passkey-scenario.js';

/*
 * DEC-90: segundo fator obrigatório para dono, administrador e quem mexe com dinheiro, contratos, notas, acessos ou pedidos de privacidade. Pela rota HTTP, contra o
 * PostgreSQL real. Cada teste olha só para as pessoas e empresas que criou. Aqui a exigência vale e o servidor manda e-mail, menos onde o
 * teste diz o contrário; a data gravada no banco é de todos os arquivos e só é mexida em transação desfeita.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);
const NEW_PASSWORD = 'Terceira#Senha2026';
const DAY = 24 * 60 * 60 * 1000;
const USE = '/api/auth/sessions';
const SETUP = 'SECOND_FACTOR_SETUP_REQUIRED';
const CONFIRM = 'SECOND_FACTOR_CONFIRMATION_REQUIRED';
const identity = { reason: 'Falei por vídeo e conferi o documento', identityCheck: 'video_call' };

describeWithDatabase('segundo fator obrigatório', () => {
  const scenario = passkeyScenario();
  const { call, ok, person, signIn, withPassword, withPasskey, withCode, asSession, enroll, enter, enableTotp, createApiKey, keyHolder } = scenario;

  beforeAll(scenario.start, 60_000);
  afterAll(scenario.stop);
  const given = (enforced: boolean, emailProblem?: string) => Object.assign(scenario.context.app.secondFactorPolicy, { enforced: async () => enforced, emailProblem: () => emailProblem });
  beforeEach(() => { given(true); });
  afterEach(() => { vi.restoreAllMocks(); });

  const query = async (text: string, values: unknown[]) => (await scenario.db.query(text, values)).rows as Json[];
  /** O prazo da pessoa acabou ontem. */
  const expire = (user: Pick<Person, 'id'>) => query(
    `INSERT INTO auth_second_factor_deadlines (user_id, started_at, due_at) VALUES ($1, now() - interval '8 days', now() - interval '1 day')
       ON CONFLICT (user_id) DO UPDATE SET started_at = EXCLUDED.started_at, due_at = EXCLUDED.due_at`, [user.id]);
  const state = async (session: Session) => (await ok('GET', '/api/auth/me', undefined, session)).secondFactor as Json;
  const use = async (session: Session) => { const answer = await call('GET', USE, undefined, session); return answer.status === 200 ? 200 : answer.code; };
  const login = (user: Person, password = PASSWORD) => call('POST', '/api/auth/login', { email: user.email, password, tenantSlug: user.tenants[0]!.slug });
  async function link(user: Person): Promise<string> {
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await scenario.context.app.accountFlows.seedPasswordResetForTest({ token, userId: user.id });
    return token;
  }
  const reset = async (user: Person, extra: Json = {}) => call('POST', '/api/auth/password/reset/confirm', { token: await link(user), password: NEW_PASSWORD, ...extra });
  const notices = async (user: Person) => (await query(
    "SELECT notice_event FROM dz23_api.auth_password_reset_request_outbox WHERE recipient_email = $1 AND notice_event IS NOT NULL ORDER BY created_at", [user.email],
  )).map((row) => row.notice_event);
  const requestOf = async (user: Person) => (await query('SELECT id, status, wait_until FROM auth_second_factor_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [user.id]))[0];
  /** Passa o tempo de um pedido: ele foi feito 73 horas atrás. */
  const waited = (user: Person) => query(
    "UPDATE auth_second_factor_requests SET created_at = created_at - interval '73 hours', wait_until = wait_until - interval '73 hours' WHERE user_id = $1 AND status = 'open'", [user.id]);
  const aged = (user: Person) => query("UPDATE auth_second_factor_requests SET created_at = created_at - interval '20 days' WHERE user_id = $1 AND status = 'open'", [user.id]);
  /** Mais uma pessoa na empresa de `boss`. */
  async function member(boss: Person, role: string, tenantRole = 'viewer'): Promise<Person> {
    const [tenant] = boss.tenants;
    const user = { ...await person({ tenants: 0 }), tenants: [tenant!] };
    await query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), tenant!.id, user.id, tenantRole]);
    await query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, $5, 'active')", [randomUUID(), tenant!.id, tenant!.companyId, user.id, role]);
    return user;
  }
  const required = async (user: Pick<Person, 'id'>) => (await query('SELECT public.second_factor_required($1) AS required', [user.id]))[0]!.required;
  const strong = async (holder: Awaited<ReturnType<typeof keyHolder>>) => asSession((await withPasskey(holder.session, holder.key)).data);

  it('conta nova usa tudo por 7 dias, com a data à vista, e o prazo não recomeça', async () => {
    const user = await person();
    const session = await signIn(user);
    expect(await use(session)).toBe(200);
    const first = await state(session);
    expect(first).toMatchObject({ required: true, status: 'grace' });
    const left = Date.parse(first.dueAt as string) - Date.now();
    expect(left).toBeGreaterThan(7 * DAY - 60_000);
    expect(left).toBeLessThanOrEqual(7 * DAY);
    expect(await state(await signIn(user))).toEqual(first);
  }, 60_000);

  it('depois do prazo a pessoa entra só para ativar; com a chave de acesso ativa, recebe os códigos e segue na mesma sessão', async () => {
    const user = await person();
    await expire(user);
    const session = await signIn(user);
    expect(await state(session)).toMatchObject({ status: 'setup' });
    for (const [method, url] of [
      ['GET', USE], ['GET', '/api/access/profiles'], ['POST', '/api/auth/session/company'], ['POST', '/api/auth/recovery-codes'],
      ['POST', '/api/auth/password/change'], ['POST', '/api/developer/api-keys'], ['DELETE', `/api/auth/passkeys/${randomUUID()}`], ['POST', '/api/auth/totp/disable'],
      ['GET', '/api/access/second-factor-requests'],
    ] as const) {
      const answer = await call(method, url, method === 'POST' ? {} : undefined, session);
      expect([url, answer.status, answer.code]).toEqual([url, 403, SETUP]);
      expect(answer.details).toMatchObject({ status: 'setup' });
    }
    const { saved } = await enroll(await withPassword(session));
    expect(saved.recoveryCodes).toHaveLength(10);
    expect(await use(session)).toBe(200);
    expect(await state(session)).toMatchObject({ status: 'protected' });
    // A segunda chave não troca os códigos que a pessoa guardou.
    const again = await enroll(await withCode(session, (saved.recoveryCodes as string[])[0]!), {}, 'Outro');
    expect(again.saved.recoveryCodes).toBeUndefined();
  }, 60_000);

  it('o aplicativo autenticador também resolve, com os códigos de recuperação', async () => {
    const user = await person();
    await expire(user);
    const session = await signIn(user);
    const { recoveryCodes } = await enableTotp(session);
    expect(recoveryCodes).toHaveLength(10);
    expect(await use(session)).toBe(200);
  }, 60_000);

  it('quem já ativou confirma em toda sessão aberta só com a senha, dentro ou fora dos 7 dias, com a chave, o aplicativo ou um código; a senha de novo não basta', async () => {
    const holder = await keyHolder();
    const old = await signIn(holder.user);
    expect(await use(old)).toBe(CONFIRM);
    expect(await state(old)).toMatchObject({ status: 'confirm' });
    await expire(holder.user);
    expect(await use(old)).toBe(CONFIRM);
    expect(await use(await signIn(holder.user))).toBe(CONFIRM);
    expect((await call('POST', '/api/auth/step-up/password', { currentPassword: PASSWORD }, old)).code).toBe(CONFIRM);
    expect((await call('POST', '/api/auth/passkeys/registration/options', undefined, old)).code).toBe(CONFIRM);
    expect(await use(asSession((await withPasskey(old, holder.key)).data))).toBe(200);

    const code = (holder.saved.recoveryCodes as string[])[0]!;
    const other = await signIn(holder.user);
    await withCode(other, code);
    expect(await use(other)).toBe(200);

    const entered = await enter(holder.user, holder.key);
    expect(await use(asSession(entered.data))).toBe(200);
  }, 60_000);

  it('trocar de empresa não muda a resposta: leva a prova da sessão e cobra a mesma pessoa em todas', async () => {
    const user = await person({ tenants: 2 });
    const [first, second] = user.tenants;
    await query("UPDATE company_memberships SET role = 'viewer' WHERE user_id = $1 AND tenant_id = $2", [user.id, second!.id]);
    await query("UPDATE tenant_memberships SET role = 'viewer' WHERE user_id = $1 AND tenant_id = $2", [user.id, second!.id]);
    await expire(user);
    const inSecond = await call('POST', '/api/auth/login', { email: user.email, password: PASSWORD, tenantSlug: second!.slug });
    expect(await use(asSession(inSecond.data))).toBe(SETUP);
    const session = asSession(inSecond.data);
    await enroll(await withPassword(session));
    const cookie = String(inSecond.cookie).split(';')[0]!;
    const switched = await call('POST', '/api/auth/session/company', { companyId: first!.companyId }, session, { cookie });
    expect(switched.status, switched.body).toBe(200);
    const [row] = await query("SELECT count(*)::int AS total FROM auth_sessions WHERE user_id = $1 AND tenant_id = $2 AND status = 'active' AND second_factor_at IS NOT NULL", [user.id, first!.id]);
    expect(row!.total).toBe(1);
  }, 60_000);

  it('quem precisa, no banco, é quem a matriz de perfis diz: dinheiro, contratos, notas, acessos, pedidos de privacidade, aprovação de compra e consulta de crédito além de ver', async () => {
    const expected = (key: keyof typeof PRESET_PROFILES) => PRESET_PROFILES[key].grants.some(requiresSecondFactor);
    const boss = await person();
    const [tenant] = boss.tenants;
    for (const role of ['company_owner', 'company_admin', 'manager', 'financial', 'sales', 'operator', 'accountant', 'viewer', 'lawyer']) {
      expect([role, await required(await member(boss, role))]).toEqual([role, expected(presetKeyForMembershipRole(null, role))]);
    }
    for (const role of ['tenant_owner', 'tenant_admin', 'platform_owner']) expect([role, await required(await member(boss, 'viewer', role))]).toEqual([role, true]);

    const profiled = await member(boss, 'viewer');
    for (const key of Object.keys(PRESET_PROFILES) as Array<keyof typeof PRESET_PROFILES>) {
      const id = randomUUID();
      await query('INSERT INTO access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [id, tenant!.id, tenant!.companyId, `Cópia ${key} ${id}`]);
      for (const grant of PRESET_PROFILES[key].grants) {
        await query('INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, $5, $6)', [id, tenant!.id, tenant!.companyId, grant.resource, grant.actions, grant.ownOnly]);
      }
      await query('UPDATE company_memberships SET access_profile_id = $1 WHERE user_id = $2', [id, profiled.id]);
      expect([key, await required(profiled)]).toEqual([key, expected(key)]);
    }
  }, 120_000);

  it('papel novo começa a contar quando a pessoa passa a precisar; quem já teve o prazo não ganha outro', async () => {
    const boss = await person();
    const user = await member(boss, 'viewer');
    const session = await signIn(user);
    expect(await state(session)).toEqual({ required: false, status: 'not_required', dueAt: null, recovery: null });
    await query("UPDATE company_memberships SET role = 'company_admin' WHERE user_id = $1", [user.id]);
    expect(await state(session)).toMatchObject({ required: true, status: 'grace' });
    await expire(user);
    await query("UPDATE company_memberships SET role = 'viewer' WHERE user_id = $1", [user.id]);
    expect(await use(session)).toBe(200);
    await query("UPDATE company_memberships SET role = 'company_admin' WHERE user_id = $1", [user.id]);
    expect(await use(session)).toBe(SETUP);
  }, 60_000);

  it('a empresa pode pedir de todos e voltar atrás, com identidade confirmada; dono e administrador não têm dispensa', async () => {
    const holder = await keyHolder();
    const viewer = await member(holder.user, 'viewer');
    const url = '/api/access/second-factor-policy';
    expect((await call('PUT', url, { requiredForAll: true }, await signIn(viewer))).status).toBe(403);
    expect((await call('PUT', url, { requiredForAll: true }, holder.session)).code).toBe('AUTH_STEP_UP_REQUIRED');
    const confirmed = await strong(holder);
    expect((await call('PUT', url, { requiredForAll: false, exceptOwner: true }, confirmed)).status).toBe(400);
    expect(await ok('PUT', url, { requiredForAll: true }, confirmed)).toEqual({ requiredForAll: true });
    expect(await required(viewer)).toBe(true);
    expect(await ok('PUT', url, { requiredForAll: false }, confirmed)).toEqual({ requiredForAll: false });
    expect(await ok('GET', url, undefined, confirmed)).toEqual({ requiredForAll: false });
    expect([await required(viewer), await required(holder.user)]).toEqual([false, true]);
  }, 60_000);

  it('chave de integração de quem não ativou: a data aparece, os avisos saem, e só para um dia depois do último', async () => {
    const holder = await keyHolder();
    const { user } = holder;
    const partner = await member(user, 'company_owner');
    const owner = await strong(holder);
    const created = await createApiKey(owner);
    const token = (created.data.oneTimeToken ?? created.data.token) as string;
    const authenticate = () => scenario.context.app.developerApiKeys.authenticate({ token, sourceIp: '10.0.0.1', permission: 'contacts:read', requestId: randomUUID() });
    const shown = async (viewer = owner) => ((await ok('GET', '/api/developer/api-keys', undefined, viewer) as unknown as Json[])[0]!.creatorProtection) as Json;
    /** Uma rodada de avisos, desfeita em seguida: o banco é de todos os arquivos. */
    const queued = async () => {
      const client = await scenario.db.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT public.second_factor_queue_key_notices(true)');
        await client.query('SELECT public.second_factor_queue_key_notices(true)');
        return (await client.query(
          `SELECT item.kind, mail.recipient_email, mail.notice_event, mail.notice_due_at FROM auth_second_factor_key_notices item
             JOIN dz23_api.auth_password_reset_request_outbox mail ON mail.id = item.outbox_id WHERE item.user_id = $1 ORDER BY mail.notice_event`, [user.id],
        )).rows as Json[];
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await shown()).toEqual({ stopsAt: null, stopped: false, waitingNotice: false });
    await query('DELETE FROM user_passkeys WHERE user_id = $1', [user.id]);
    await query('DELETE FROM auth_second_factor_deadlines WHERE user_id = $1', [user.id]);
    given(false);
    await expect(authenticate()).resolves.toBeDefined();
    expect(await query('SELECT user_id FROM auth_second_factor_deadlines WHERE user_id = $1', [user.id])).toEqual([]);
    given(true);
    expect(await queued()).toEqual([]);

    // O primeiro uso começa o prazo, com aviso ao criador e ao outro dono.
    await expect(authenticate()).resolves.toMatchObject({ companyId: user.tenants[0]!.companyId });
    const [deadline] = await query('SELECT due_at FROM auth_second_factor_deadlines WHERE user_id = $1', [user.id]);
    const due = deadline!.due_at as Date;
    expect(await queued()).toEqual([
      { kind: 'start', recipient_email: user.email, notice_event: 'integration_key_stops', notice_due_at: due },
      { kind: 'start', recipient_email: partner.email, notice_event: 'team_integration_key_stops', notice_due_at: due },
    ]);

    // Prazo vencido sem o último aviso entregue: continua, e a data anunciada fica um dia à frente.
    await expire(user);
    const reminders = await queued();
    expect(reminders.map((item) => [item.kind, item.recipient_email])).toEqual([['reminder', user.email], ['reminder', partner.email]]);
    for (const item of reminders) expect((item.notice_due_at as Date).getTime()).toBeGreaterThan(Date.now() + DAY - 60_000);
    await expect(authenticate()).resolves.toBeDefined();
    // Sem aviso entregue a ninguém, a tela do outro dono diz o limite: 30 dias depois do prazo, a chave para de qualquer jeito.
    const other = await signIn(partner);
    const overdue = async (days: number) => {
      await query("UPDATE auth_second_factor_deadlines SET started_at = now() - make_interval(days => $2 + 7), due_at = now() - make_interval(days => $2) WHERE user_id = $1", [user.id, days]);
      const { stopsAt, ...rest } = await shown(other);
      return { ...rest, left: Math.round((Date.parse(stopsAt as string) - Date.now()) / DAY) };
    };
    expect(await overdue(1)).toEqual({ stopped: false, waitingNotice: true, left: 29 });
    expect(await overdue(29)).toEqual({ stopped: false, waitingNotice: true, left: 1 });
    await expect(authenticate()).resolves.toBeDefined();
    expect(await overdue(31)).toEqual({ stopped: true, waitingNotice: true, left: -1 });
    await expect(authenticate()).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_CREATOR_UNPROTECTED' });
    await expire(user);
    const sent = (hours: number) => query(
      `INSERT INTO auth_second_factor_key_notices (user_id, kind, recipient_id, outbox_id, sent_at) VALUES ($1, 'reminder', $1, $2, now() - make_interval(hours => $3))
         ON CONFLICT (user_id, kind, recipient_id) DO UPDATE SET sent_at = EXCLUDED.sent_at`, [user.id, randomUUID(), hours]);
    await sent(23);
    await expect(authenticate()).resolves.toBeDefined();
    await sent(25);
    await expect(authenticate()).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_CREATOR_UNPROTECTED', statusCode: 403 });

    await enableTotp(await withCode(await signIn(user), (holder.saved.recoveryCodes as string[])[0]!));
    await expect(authenticate()).resolves.toBeDefined();
  }, 90_000);

  it('o link do e-mail sozinho não troca a proteção: a chave fica suspensa até ser reativada ou até um código provar a pessoa', async () => {
    const holder = await keyHolder();
    const { user } = holder;
    await expire(user);
    const answer = await reset(user);
    expect(answer.status, answer.body).toBe(200);
    const { ticket } = answer.data.passkeyReview as { ticket: string };
    expect(await ok('POST', '/api/auth/passkeys/review/finish', { ticket })).toEqual({ removed: 0, kept: 1 });
    expect((await call('POST', '/api/auth/passkeys/review/finish', { ticket })).status).toBe(410);

    const session = asSession((await login(user, NEW_PASSWORD)).data);
    expect(await state(session)).toMatchObject({ status: 'review' });
    expect(await use(session)).toBe(CONFIRM);
    await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, session);
    for (const [method, url] of [['POST', '/api/auth/passkeys/registration/options'], ['POST', '/api/auth/totp/setup'], ['DELETE', `/api/auth/passkeys/${holder.id}`]] as const) {
      expect([url, (await call(method, url, method === 'POST' ? {} : undefined, session)).code]).toEqual([url, CONFIRM]);
    }

    const byCode = asSession((await login(user, NEW_PASSWORD)).data);
    const proven = await withCode(byCode, (holder.saved.recoveryCodes as string[])[1]!);
    expect(await state(proven)).toMatchObject({ status: 'setup' });
    await enroll(proven, {}, 'Aparelho novo');
    expect(await use(proven)).toBe(200);
  }, 60_000);

  it('a chave suspensa volta com a senha e o aparelho, mesmo para quem tem códigos guardados', async () => {
    const holder = await keyHolder();
    await expire(holder.user);
    await reset(holder.user);
    const first = asSession((await login(holder.user, NEW_PASSWORD)).data);
    const session = asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, first));
    const url = `/api/auth/passkeys/${holder.id}/reactivation`;
    const options = await ok('POST', `${url}/options`, undefined, session);
    await ok('POST', `${url}/verify`, { response: holder.key.answer(options as never) }, session);
    expect(await use(asSession((await withPasskey(session, holder.key)).data))).toBe(200);
  }, 60_000);

  it('recuperação pela própria pessoa: link, senha atual e 72 horas, com ela e todos os donos avisados', async () => {
    const boss = await person();
    const partner = await member(boss, 'company_owner');
    const user = await member(boss, 'financial');
    const session = await signIn(user);
    const { secret } = await enableTotp(session);
    const ask = async (currentPassword?: string) => call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), ...(currentPassword ? { currentPassword } : {}) });

    expect((await ask('Senha#Errada2026')).status).toBeGreaterThanOrEqual(400);
    expect(await requestOf(user)).toBeUndefined();
    // Só o link: registra, e a pessoa não conclui sozinha.
    expect((await ask()).data).toEqual({ accepted: true, waitUntil: null });
    const asked = await ask(PASSWORD);
    const wait = Date.parse(asked.data.waitUntil as string) - Date.now();
    expect(wait).toBeGreaterThan(71 * 3_600_000);
    expect((await ask(PASSWORD)).data.waitUntil).toBe(asked.data.waitUntil);
    expect(await notices(user)).toContain('recovery_wait_started');
    for (const owner of [boss, partner]) expect(await notices(owner)).toContain('team_recovery_requested');

    expect((await reset(user)).code).toBe('AUTH_RESET_SECOND_FACTOR_REQUIRED');
    await waited(user);
    const done = await reset(user);
    expect(done.status, done.body).toBe(200);
    expect((await query('SELECT status FROM auth_second_factor_requests WHERE user_id = $1 ORDER BY status', [user.id])).map((row) => row.status)).toEqual(['cancelled', 'recovered']);
    expect(await use(session)).not.toBe(200);
    for (const owner of [boss, partner]) expect(await notices(owner)).toContain('team_access_released');
    // Faltavam dias do prazo: eles acabam, e a entrada serve só para ativar.
    const after = await login(user, NEW_PASSWORD);
    expect(after.data.status).toBeUndefined();
    expect(await use(asSession(after.data))).toBe(SETUP);
    expect(secret.length).toBeGreaterThan(0);
  }, 90_000);

  it('usar a chave, o aplicativo ou um código durante a espera cancela a recuperação', async () => {
    const holder = await keyHolder();
    const { user } = holder;
    const ask = async () => call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), currentPassword: PASSWORD });
    for (const prove of [() => enter(user, holder.key), () => strong(holder), () => withCode(holder.session, (holder.saved.recoveryCodes as string[])[2]!)]) {
      expect((await ask()).data.waitUntil).not.toBeNull();
      await prove();
      expect(await requestOf(user)).toMatchObject({ status: 'cancelled' });
    }
  }, 60_000);

  it('senha que nasceu de um link do mesmo e-mail não conta como prova: sem espera que conclua sozinha', async () => {
    const holder = await keyHolder();
    await expire(holder.user);
    await reset(holder.user);
    const asked = await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(holder.user), currentPassword: NEW_PASSWORD });
    expect(asked.data).toEqual({ accepted: true, waitUntil: null });
  }, 60_000);

  it('o banco recusa concluir antes da espera e uma espera menor que 72 horas', async () => {
    const holder = await keyHolder();
    await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(holder.user), currentPassword: PASSWORD });
    await expect(scenario.context.database.withCredentialUserId(holder.user.id, (transaction) => transaction.execute(
      `UPDATE auth_second_factor_requests SET status = 'recovered', resolved_at = now(), resolved_by = user_id::text WHERE user_id = '${holder.user.id}' AND status = 'open'`,
    ))).rejects.toThrow();
    await expect(query("UPDATE auth_second_factor_requests SET wait_until = created_at + interval '1 hour' WHERE user_id = $1", [holder.user.id])).rejects.toThrow(/wait_check/u);
    await expect(scenario.context.database.getClient().execute('SELECT * FROM auth_second_factor_deadlines')).rejects.toThrow();
  }, 60_000);

  it('o dono libera quem perdeu o aparelho, com a identidade dele confirmada; só vê quem está inteiramente nas empresas dele', async () => {
    const holder = await keyHolder();
    const url = '/api/access/second-factor-requests';
    const user = await member(holder.user, 'financial');
    const shared = await member(holder.user, 'financial');
    const elsewhere = await person();
    await query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'viewer', 'active')", [randomUUID(), elsewhere.tenants[0]!.id, shared.id]);
    await query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'viewer', 'active')", [randomUUID(), elsewhere.tenants[0]!.id, elsewhere.tenants[0]!.companyId, shared.id]);
    for (const item of [user, shared]) {
      await enableTotp(await signIn(item));
      // O relógio dos códigos anda à frente neste cenário; o aplicativo foi ligado ontem.
      await query("UPDATE user_totp SET created_at = now() - interval '1 day', confirmed_at = now() - interval '1 day' WHERE user_id = $1", [item.id]);
      expect((await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(item) })).status).toBe(200);
    }
    const id = (await requestOf(user))!.id as string;
    const listed = async (session: Session) => (await ok('GET', url, undefined, session) as unknown as Json[]).map((item) => item.userId);
    const owner = await strong(holder);
    expect(await listed(owner)).toEqual([user.id]);
    expect(await listed(await signIn(elsewhere))).toEqual([]);
    expect(await listed(await signIn(await member(holder.user, 'company_admin')))).toEqual([]);

    const body = { decision: 'release', ...identity };
    expect((await call('POST', `${url}/${id}/resolve`, body, holder.session)).code).toBe('AUTH_STEP_UP_REQUIRED');
    expect((await call('POST', `${url}/${id}/resolve`, { decision: 'release', reason: identity.reason }, owner)).status).toBe(400);
    // Fora do alcance e inexistente respondem igual.
    const outside = await call('POST', `${url}/${(await requestOf(shared))!.id as string}/resolve`, body, owner);
    const missing = await call('POST', `${url}/${randomUUID()}/resolve`, body, owner);
    expect([outside.status, outside.code]).toEqual([409, missing.code]);
    expect(missing.status).toBe(409);
    expect((await requestOf(shared))!.status).toBe('open');
    expect(await ok('POST', `${url}/${id}/resolve`, body, owner)).toEqual({ resolved: true });
    expect((await login(user)).status).toBe(401);
    expect((await reset(user)).status).toBe(200);
    expect(await use(asSession((await login(user, NEW_PASSWORD)).data))).toBe(SETUP);
  }, 90_000);

  it('dono não decide o próprio pedido; com um dono só, a espera e a administração master continuam como saída', async () => {
    const holder = await keyHolder();
    await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(holder.user), currentPassword: PASSWORD });
    expect(await ok('GET', '/api/access/second-factor-requests', undefined, holder.session)).toEqual([]);
    await waited(holder.user);
    expect((await reset(holder.user)).status).toBe(200);
    expect(await query('SELECT id FROM user_passkeys WHERE user_id = $1', [holder.user.id])).toEqual([]);
    const back = asSession((await login(holder.user, NEW_PASSWORD)).data);
    const confirmed = asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, back));
    expect((await enroll(confirmed)).saved.recoveryCodes).toHaveLength(10);
    expect(await use(confirmed)).toBe(200);
  }, 60_000);

  it('só códigos de recuperação não protegem: o prazo continua a correr', async () => {
    const user = await person();
    const session = await withPassword(await signIn(user));
    await ok('POST', '/api/auth/recovery-codes', undefined, session);
    expect(await state(session)).toMatchObject({ status: 'grace' });
  }, 60_000);

  it('antes de a exigência valer, a tela recomenda, nada bloqueia e nenhum prazo corre', async () => {
    given(false, 'EMAIL_PROVIDER_NOT_CONFIGURED');
    const user = await person();
    const session = await signIn(user);
    expect(await state(session)).toMatchObject({ required: true, status: 'recommended', dueAt: null });
    expect(await use(session)).toBe(200);
    expect(await query('SELECT user_id FROM auth_second_factor_deadlines WHERE user_id = $1', [user.id])).toEqual([]);
    await expire(user);
    expect(await use(session)).toBe(200);
    await enableTotp(session);
    expect(await state(session)).toMatchObject({ status: 'protected' });
  }, 60_000);

  it('a exigência começa uma vez, só por quem entrega os e-mails, e o sistema não tem como desligar', async () => {
    const client = await scenario.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM auth_second_factor_enforcement');
      const start = async () => (await client.query('SELECT public.second_factor_start_enforcement() AS started')).rows[0].started as boolean;
      expect([await start(), await start()]).toEqual([true, false]);
      expect((await client.query('SELECT public.second_factor_enforced_since() AS since')).rows[0].since).toBeInstanceOf(Date);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    // Quem entrega os e-mails consegue, com o papel dele, o que faz em cada rodada.
    const mailer = new Pool({ connectionString: process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL, max: 1 });
    try {
      await mailer.query('BEGIN');
      await mailer.query('SELECT public.second_factor_queue_key_notices(public.second_factor_enforced_since() IS NOT NULL)');
      await mailer.query('SELECT public.second_factor_queue_key_notices(true)');
      await mailer.query('SELECT public.second_factor_unwarned_key_creators()');
      expect((await mailer.query('SELECT public.second_factor_start_enforcement() AS started')).rows).toHaveLength(1);
      await mailer.query('ROLLBACK');
    } finally {
      await mailer.end();
    }
    const app = scenario.context.database.getClient();
    for (const attempt of ['SELECT public.second_factor_start_enforcement()', 'DELETE FROM public.auth_second_factor_enforcement', 'SELECT public.second_factor_queue_key_notices(true)']) {
      await expect(app.execute(attempt), attempt).rejects.toThrow();
    }
  }, 60_000);

  it('chave 7 dias além do prazo sem ninguém avisado entra na conta que vira erro no registro, e sai quando um aviso é aceito', async () => {
    const holder = await keyHolder();
    await createApiKey(await strong(holder));
    await query('DELETE FROM user_passkeys WHERE user_id = $1', [holder.user.id]);
    await expire(holder.user);
    const client = await scenario.db.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const total = async () => (await client.query('SELECT public.second_factor_unwarned_key_creators() AS total')).rows[0].total as number;
      const late = (days: number) => client.query("UPDATE auth_second_factor_deadlines SET started_at = now() - make_interval(days => $2 + 7), due_at = now() - make_interval(days => $2) WHERE user_id = $1", [holder.user.id, days]);
      const before = await total();
      await late(6);
      expect(await total()).toBe(before);
      await late(8);
      expect(await total()).toBe(before + 1);
      await client.query("INSERT INTO auth_second_factor_key_notices (user_id, kind, recipient_id, outbox_id, sent_at) VALUES ($1, 'reminder', $1, $2, now())", [holder.user.id, randomUUID()]);
      expect(await total()).toBe(before);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 60_000);

  it('depois de "não é a pessoa da conta", pedido novo só anda com decisão de alguém, até a prova do segundo fator ou a liberação', async () => {
    const boss = await person();
    const user = await member(boss, 'financial');
    const { key } = await enroll(await withPassword(await signIn(user)));
    const ask = async (currentPassword = PASSWORD) => (await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), currentPassword })).data;
    const waits = { accepted: true, waitUntil: expect.any(String) };
    const refuse = async () => expect(await query(
      "SELECT public.close_team_second_factor_request($1, $2, 'refused', 'Não foi a pessoa.', NULL, 'not_recognized') AS closed", [boss.id, (await requestOf(user))!.id],
    )).toEqual([{ closed: true }]);
    expect(await ask()).toEqual(waits);
    await refuse();
    // Nem repetir, nem entrar só com a senha devolve a conclusão automática.
    for (let turn = 0; turn < 2; turn += 1) {
      expect(await ask()).toEqual({ accepted: true, waitUntil: null });
      expect(await requestOf(user)).toMatchObject({ status: 'open', wait_until: null });
      await signIn(user);
    }
    // A volta da migração também não a devolve.
    const down = await readFile(new URL('../api/src/database/migration/scripts/down/20261229000965_segundo_fator_decisao_e_integracao.sql', import.meta.url), 'utf8');
    const client = await scenario.db.connect();
    try {
      await client.query('BEGIN');
      await expect(client.query(down)).rejects.toMatchObject({ message: 'DZ23_SEGUNDO_FATOR_EM_USO' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }

    await enter(user, key);
    expect(await ask()).toEqual(waits);
    await refuse();
    expect(await ask()).toEqual({ accepted: true, waitUntil: null });
    const { id } = (await requestOf(user))! as { id: string };
    // A chave e os códigos são de ontem: o pedido vem depois deles.
    await query("UPDATE user_passkeys SET created_at = created_at - interval '1 day', last_used_at = last_used_at - interval '1 day' WHERE user_id = $1", [user.id]);
    await query("UPDATE account_recovery_codes SET generated_at = generated_at - interval '1 day' WHERE user_id = $1", [user.id]);
    await accountChangesFor(scenario.context.app).resolveSecondFactorRequest({ id, platformActorId: 'master', decision: 'release', reason: identity.reason, identityCheck: 'video_call' });
    expect((await reset(user)).status).toBe(200);
    const back = asSession((await login(user, NEW_PASSWORD)).data);
    await enroll(asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, back)));
    expect(await ask(NEW_PASSWORD)).toEqual(waits);
  }, 90_000);

  /** Dono com chave de integração e chave de acesso; outro dono lê a tela. `off` e `on` tiram e põem a proteção. */
  async function integrationOwner() {
    const holder = await keyHolder();
    const { user } = holder;
    const partner = await member(user, 'company_owner');
    const token = ((data) => (data.oneTimeToken ?? data.token) as string)((await createApiKey(await strong(holder))).data);
    const other = await signIn(partner);
    await expire(user);
    const inTransaction = async <T>(work: (client: Awaited<ReturnType<typeof scenario.db.connect>>) => Promise<T>) => {
      const client = await scenario.db.connect();
      try {
        await client.query('BEGIN');
        return await work(client);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    return {
      user,
      on: () => query('UPDATE user_passkeys SET suspended_at = NULL WHERE user_id = $1', [user.id]),
      off: () => query('UPDATE user_passkeys SET suspended_at = now() WHERE user_id = $1', [user.id]),
      works: () => scenario.context.app.developerApiKeys.authenticate({ token, sourceIp: '10.0.0.1', permission: 'contacts:read', requestId: randomUUID() })
        .then(() => true, (error: { code?: string }) => error.code),
      /** O prazo de entrada acabou há `due` dias; a pessoa está protegida há `since`. */
      late: (due: number, since: number) => query(
        `UPDATE auth_second_factor_deadlines SET started_at = now() - make_interval(days => $2 + 7), due_at = now() - make_interval(days => $2),
           protected_since = now() - make_interval(days => $3), key_due_at = NULL WHERE user_id = $1`, [user.id, due, since]),
      warned: (hours: number) => query(
        `INSERT INTO auth_second_factor_key_notices (user_id, kind, recipient_id, outbox_id, sent_at) VALUES ($1, 'reminder', $1, $2, now() - make_interval(hours => $3))
         ON CONFLICT (user_id, kind, recipient_id) DO UPDATE SET sent_at = EXCLUDED.sent_at`, [user.id, randomUUID(), hours]),
      shown: async () => {
        const { stopsAt, ...rest } = ((await ok('GET', '/api/developer/api-keys', undefined, other) as unknown as Json[])[0]!.creatorProtection) as Json;
        return { ...rest, hours: Math.round((Date.parse(stopsAt as string) - Date.now()) / 3_600_000) };
      },
      /** O que a próxima volta do envio põe na fila: tipo, data e até quando o e-mail pode sair, em horas. */
      queued: () => inTransaction(async (client) => {
        const before = (await client.query('SELECT outbox_id FROM auth_second_factor_key_notices WHERE user_id = $1', [user.id])).rows.map((row: Json) => row.outbox_id);
        await client.query('SELECT public.second_factor_queue_key_notices(true)');
        const rows = (await client.query(
          `SELECT item.kind, item.outbox_id, mail.notice_due_at, mail.expires_at <= mail.notice_due_at AS in_time FROM auth_second_factor_key_notices item
             JOIN dz23_api.auth_password_reset_request_outbox mail ON mail.id = item.outbox_id WHERE item.user_id = $1`, [user.id],
        )).rows as Array<{ kind: string; outbox_id: string; notice_due_at: Date; in_time: boolean }>;
        return rows.filter((row) => !before.includes(row.outbox_id)).map((row) => [row.kind, Math.round((row.notice_due_at.getTime() - Date.now()) / 3_600_000), row.in_time]);
      }),
      /** Proteção ligada, uma volta do envio e proteção tirada: a integração continua parada? */
      staysStopped: () => inTransaction(async (client) => {
        await client.query('UPDATE user_passkeys SET suspended_at = NULL WHERE user_id = $1', [user.id]);
        await client.query('SELECT public.second_factor_queue_key_notices(true)');
        await client.query('UPDATE user_passkeys SET suspended_at = now() WHERE user_id = $1', [user.id]);
        return (await client.query('SELECT stopped FROM public.second_factor_key_stop($1, true, false)', [user.id])).rows[0].stopped as boolean;
      }),
      unwarned: () => inTransaction(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const total = async () => (await client.query('SELECT public.second_factor_unwarned_key_creators() AS total')).rows[0].total as number;
        const withKey = await total();
        await client.query('UPDATE developer_api_keys SET active = false WHERE created_by = $1', [user.id]);
        return withKey - await total();
      }),
    };
  }
  const STOPPED = 'DEVELOPER_API_KEY_CREATOR_UNPROTECTED';

  it('integração: pôr e tirar a proteção não dá prazo novo, e a que já parou só volta enquanto a proteção está ligada', async () => {
    const owner = await integrationOwner();
    // Protegida há 10 dias só, com o último dia já passado: vale a data de antes, e nenhum e-mail sai com ela.
    await owner.late(60, 10);
    for (let turn = 0; turn < 2; turn += 1) {
      await owner.off();
      expect(await owner.works()).toBe(STOPPED);
      expect(await owner.shown()).toMatchObject({ stopped: true, hours: -30 * 24 });
      expect(await owner.queued()).toEqual([]);
      expect(await owner.unwarned()).toBe(0);
      await owner.on();
      expect(await owner.works()).toBe(true);
    }
    // Parada pelo aviso entregue: uma volta do envio com a proteção ligada não apaga o aviso.
    await owner.late(10, 10);
    await owner.off();
    await owner.warned(48);
    expect(await owner.works()).toBe(STOPPED);
    expect(await owner.staysStopped()).toBe(true);
  }, 90_000);

  it('integração: depois de 30 dias protegida, a data é sempre 7 dias desde a remoção, no 25º e no 31º dia do prazo, com aviso novo', async () => {
    const owner = await integrationOwner();
    for (const late of [25, 31]) {
      await owner.on();
      await owner.late(late, 60);
      await owner.warned(20 * 24);
      await owner.off();
      expect([late, await owner.shown()]).toEqual([late, { stopped: false, waitingNotice: false, hours: 168 }]);
      expect(await owner.queued()).toEqual([['start', 168, true], ['start', 168, true]]);
      expect(await owner.works()).toBe(true);
    }
  }, 90_000);

  it('integração: o prazo novo corre uma vez, com a mesma data na tela e no e-mail, e apagar a chave que já não valia não o recomeça', async () => {
    const owner = await integrationOwner();
    const passed = (hours: number) => query(
      'UPDATE auth_second_factor_deadlines SET key_due_at = key_due_at - make_interval(hours => $2), unprotected_at = unprotected_at - make_interval(hours => $2) WHERE user_id = $1', [owner.user.id, hours]);
    await owner.late(60, 67);
    await owner.off();
    await passed(150);
    await owner.on();
    await owner.off();
    expect(await owner.shown()).toEqual({ stopped: false, waitingNotice: false, hours: 18 });
    expect(await owner.queued()).toEqual([['reminder', 18, true], ['reminder', 18, true]]);
    await query('DELETE FROM user_passkeys WHERE user_id = $1', [owner.user.id]);
    expect(await owner.shown()).toMatchObject({ hours: 18 });
    await passed(19);
    expect(await owner.works()).toBe(STOPPED);
    expect(await owner.queued()).toEqual([]);
    // Ninguém foi avisado dentro do prazo: esta conta como aviso que não saiu.
    expect(await owner.unwarned()).toBe(1);
  }, 90_000);

  it('integração: a proteção conta desde o primeiro método; trocar um pelo outro não a recomeça', async () => {
    const owner = await integrationOwner();
    const since = async () => (await query("SELECT protected_since > now() - interval '1 hour' AS recent FROM auth_second_factor_deadlines WHERE user_id = $1", [owner.user.id]))[0]!.recent;
    await owner.off();
    await owner.on();
    expect(await since()).toBe(true);
    await query("UPDATE auth_second_factor_deadlines SET protected_since = now() - interval '40 days' WHERE user_id = $1", [owner.user.id]);
    await query("INSERT INTO user_totp (user_id, secret_encrypted, confirmed_at) VALUES ($1, decode(repeat('00', 32), 'hex'), now())", [owner.user.id]);
    await owner.off();
    expect(await since()).toBe(false);
    await owner.late(60, 67);
    await query('DELETE FROM user_totp WHERE user_id = $1', [owner.user.id]);
    expect(await owner.shown()).toEqual({ stopped: false, waitingNotice: false, hours: 168 });
  }, 90_000);

  it('com a exigência já começada, a volta da migração é recusada', async () => {
    const down = await readFile(new URL('../api/src/database/migration/scripts/down/20261229000840_segundo_fator_obrigatorio.sql', import.meta.url), 'utf8');
    const client = await scenario.db.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT public.second_factor_start_enforcement()');
      await expect(client.query(down)).rejects.toMatchObject({ message: 'DZ23_SEGUNDO_FATOR_EM_USO', hint: 'O segundo fator já é exigido.' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 60_000);

  it('se o e-mail parar depois, quem já tem proteção continua precisando dela', async () => {
    const holder = await keyHolder();
    given(true, 'EMAIL_PROVIDER_NOT_CONFIGURED');
    expect(await use(await signIn(holder.user))).toBe(CONFIRM);
    const proven = await person();
    await expire(proven);
    expect(await use(await signIn(proven))).toBe(SETUP);
  }, 60_000);

  it('convite inteiro: aceita, entra, comprova o próprio e-mail com ajuda do dono, cadastra a chave e usa', async () => {
    const holder = await keyHolder();
    const boss = await strong(holder);
    const email = `${randomUUID()}@example.com`;
    const people = '/api/access/second-factor-people';
    // A licença e a vaga do plano não são o que se mede aqui.
    vi.spyOn(scenario.context.app.billing.licenses, 'evaluateWriteAccess').mockResolvedValue({ allowed: true } as never);
    vi.spyOn(scenario.context.app.billing.limits, 'withCountedLimit').mockImplementation(async (_scope, work) => work(async () => undefined));
    const invited = await ok('POST', '/api/users/invitations', { email, name: 'Convidada', role: 'financial' }, boss);
    const token = new URL((invited.invitation as Json).acceptPath as string, 'https://example.com').searchParams.get('token')!;
    await ok('POST', `/api/auth/invitations/${token}/accept`, { name: 'Convidada', password: PASSWORD, acceptTerms: true });
    const [row] = await query('SELECT id FROM users WHERE email = $1', [email]);
    const user: Person = { id: row!.id as string, email, tenants: holder.user.tenants };
    const session = await signIn(user);
    expect(await use(session)).toBe(200);
    expect(await state(session)).toMatchObject({ status: 'grace' });
    const confirmed = await withPassword(session);
    expect((await call('POST', '/api/auth/passkeys/registration/options', undefined, confirmed)).code).toBe('AUTH_EMAIL_PROOF_REQUIRED');
    await expire(user);
    expect(await use(confirmed)).toBe(SETUP);
    expect(await ok('GET', '/api/auth/passkeys', undefined, confirmed)).toMatchObject({ emailProven: false, canSendEmail: true });

    // Sem ter como mandar o link, ela não fica presa, e o dono sabe por quê.
    given(true, 'EMAIL_PROVIDER_NOT_CONFIGURED');
    expect(await use(confirmed)).toBe(200);
    expect(await ok('GET', people, undefined, boss)).toMatchObject({ canSendEmail: false });
    expect((await call('POST', `${people}/${user.id}/email-proof`, {}, boss)).code).toBe('TEAM_EMAIL_UNAVAILABLE');
    given(true);

    const listed = await ok('GET', people, undefined, boss);
    expect(listed).toMatchObject({ enforced: true, canSendEmail: true, people: [{ userId: user.id, name: 'Convidada', email, emailProven: false }] });
    expect((await call('GET', people, undefined, await signIn(await member(holder.user, 'viewer')))).status).toBe(403);
    const outsider = await keyHolder();
    const stranger = await strong(outsider);
    for (const id of [user.id, randomUUID()]) expect(await call('POST', `${people}/${id}/email-proof`, {}, stranger)).toMatchObject({ status: 409, code: 'TEAM_EMAIL_PROOF_NOT_PENDING' });
    const sent = await call('POST', `${people}/${user.id}/email-proof`, {}, boss);
    expect(sent.data, sent.body).toEqual({ requested: true });
    expect(await query("SELECT delivery_kind, notice_event, state FROM dz23_api.auth_password_reset_request_outbox WHERE recipient_email = $1 AND delivery_kind = 'password_reset'", [email]))
      .toEqual([{ delivery_kind: 'password_reset', notice_event: 'email_proof', state: 'pending' }]);

    // O que quem entrega os e-mails faz com essa linha: o link vai só para ela.
    const { app, config, database } = scenario.context;
    const flows = new AccountFlowRepositoryFactory(config, database, { persistenceClient: new DrizzleAccountFlowPersistenceClient(database, database.getClient()) });
    const issued = await new OutboxPasswordResetTokenIssuer({
      findUserByEmail: (address) => app.users.getUserByEmail(address), repository: (await flows.create()).repository, ttlMs: 30 * 60_000, maxAttempts: 5,
    }).issue({ recipientEmail: email, now: new Date() });
    expect(issued.ok).toBe(true);
    expect((await call('POST', '/api/auth/password/reset/confirm', { token: issued.ok && issued.token, password: NEW_PASSWORD })).status).toBe(200);
    const back = asSession((await login(user, NEW_PASSWORD)).data);
    expect(await use(back)).toBe(SETUP);
    expect(((await ok('GET', people, undefined, boss)).people as Json[])[0]).toMatchObject({ emailProven: true });
    expect((await call('POST', `${people}/${user.id}/email-proof`, {}, boss)).code).toBe('TEAM_EMAIL_PROOF_NOT_PENDING');
    await enroll(asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, back)));
    expect(await use(back)).toBe(200);
    expect((await ok('GET', people, undefined, boss)).people).toEqual([]);
  }, 120_000);

  it('dentro dos 7 dias, o link do e-mail sozinho também não dá uso a quem já tem a chave', async () => {
    const holder = await keyHolder();
    const answer = await reset(holder.user);
    const { ticket } = answer.data.passkeyReview as { ticket: string };
    expect(await ok('POST', '/api/auth/passkeys/review/finish', { ticket })).toEqual({ removed: 0, kept: 1 });
    const session = asSession((await login(holder.user, NEW_PASSWORD)).data);
    expect(await state(session)).toMatchObject({ status: 'review' });
    expect(await use(session)).toBe(CONFIRM);
  }, 60_000);

  it('a recuperação em andamento aparece em toda entrada; quem usou o segundo fator cancela, quem só tem a senha apenas impede que conclua sozinha', async () => {
    const boss = await person();
    const user = await member(boss, 'financial');
    const { key } = await enroll(await withPassword(await signIn(user)));
    const session = await signIn(user);
    expect((await state(session)).recovery).toBeNull();
    const ask = async () => call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), currentPassword: PASSWORD });
    const asked = await ask();
    const { id } = (await requestOf(user))!;
    for (const entry of [session, await signIn(user)]) {
      expect(await state(entry)).toMatchObject({ status: 'confirm', recovery: { waitUntil: asked.data.waitUntil, contested: false, canCancel: false } });
    }
    const cancel = '/api/auth/second-factor-requests/cancel';
    expect(await ok('POST', cancel, undefined, await signIn(boss))).toEqual({ cancelled: false, awaitingDecision: false });
    expect(await ok('POST', cancel, undefined, session)).toEqual({ cancelled: false, awaitingDecision: true });
    expect(await ok('POST', cancel, undefined, session)).toEqual({ cancelled: false, awaitingDecision: false });
    expect(await requestOf(user)).toEqual({ id, status: 'open', wait_until: null });
    expect((await state(session)).recovery).toMatchObject({ waitUntil: null, contested: true });
    expect(await notices(user)).toContain('recovery_contested');
    expect(await notices(boss)).toContain('team_recovery_contested');
    // Vinte dias depois, continua na tela da pessoa e na do dono. Pedir de novo, com a senha e o link, não devolve a conclusão automática nem perde o lugar na fila.
    await aged(user);
    expect((await state(session)).recovery).toMatchObject({ contested: true });
    expect(await query('SELECT id, contested_at IS NOT NULL AS contested FROM public.list_team_second_factor_requests($1)', [boss.id])).toEqual([{ id, contested: true }]);
    const listed = await accountChangesFor(scenario.context.app).listSecondFactorRequests('master', { limit: 500, offset: 0 });
    expect(listed.find((request) => request.id === id)).toMatchObject({ contestedAt: expect.any(String) });
    expect((await ask()).data).toEqual({ accepted: true, waitUntil: null });
    expect(await requestOf(user)).toEqual({ id, status: 'open', wait_until: null });

    await enter(user, key);
    expect(await requestOf(user)).toMatchObject({ id, status: 'cancelled' });
    const proven = asSession((await withPasskey(session, key)).data);
    expect((await ask()).data.waitUntil).not.toBeNull();
    expect((await state(proven)).recovery).toMatchObject({ canCancel: true });
    expect(await ok('POST', cancel, undefined, proven)).toEqual({ cancelled: true, awaitingDecision: false });
    expect((await state(proven)).recovery).toBeNull();
    expect(await notices(user)).toContain('recovery_cancelled');
    expect((await call('POST', cancel)).status).toBe(401);
  }, 60_000);

  it('quem perdeu o aparelho continua na fila, mesmo com outra pessoa entrando com a senha: cria a senha nova e a administração master libera', async () => {
    const holder = await keyHolder();
    const { user } = holder;
    const other = await signIn(user);
    // A chave e os códigos são de um mês atrás: o pedido, que anda 20 dias para trás, continua depois deles.
    await query("UPDATE user_passkeys SET created_at = created_at - interval '30 days' WHERE user_id = $1", [user.id]);
    await query("UPDATE account_recovery_codes SET generated_at = generated_at - interval '30 days' WHERE user_id = $1", [user.id]);
    await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), currentPassword: PASSWORD });
    const { id } = (await requestOf(user))! as { id: string };
    await ok('POST', '/api/auth/second-factor-requests/cancel', undefined, other);
    await aged(user);
    // O pedido não vence, e a espera não existe mais: a senha nova não traz a conta de volta, mas tira quem entrou com a antiga.
    expect((await reset(user)).status).toBe(200);
    expect((await call('GET', '/api/auth/me', undefined, other)).status).toBe(401);
    expect((await login(user)).status).toBe(401);
    expect(await use(asSession((await login(user, NEW_PASSWORD)).data))).toBe(CONFIRM);
    expect(await requestOf(user)).toEqual({ id, status: 'open', wait_until: null });

    const accounts = accountChangesFor(scenario.context.app);
    expect((await accounts.listSecondFactorRequests('master', { limit: 500, offset: 0 })).map((request) => request.id)).toContain(id);
    await accounts.resolveSecondFactorRequest({ id, platformActorId: 'master', decision: 'release', reason: identity.reason, identityCheck: 'video_call' });
    expect(await requestOf(user)).toMatchObject({ id, status: 'released' });
    expect((await login(user, NEW_PASSWORD)).status).toBe(401);
    expect((await reset(user)).status).toBe(200);
    const back = asSession((await login(user, NEW_PASSWORD)).data);
    expect(await use(back)).toBe(SETUP);
    await enroll(asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, back)));
    expect(await use(back)).toBe(200);
  }, 90_000);

  it('trocar a senha, que pede o segundo fator, ou ativar outro método cancela a recuperação; a senha nova só pelo link tira a conclusão automática, e o dono é avisado', async () => {
    const boss = await person();
    for (const act of ['senha', 'link', 'chave', 'aplicativo', 'reativar'] as const) {
      const user = await member(boss, 'financial');
      const first = await signIn(user);
      const { key, id } = await enroll(await withPassword(first));
      // Confirmada com a chave antes do pedido; depois dele, só o gesto de cada caso.
      const session = asSession((await withPasskey(first, key)).data);
      const ask = async (password = PASSWORD) => {
        expect((await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), currentPassword: password })).status).toBe(200);
        expect(await requestOf(user)).toMatchObject({ status: 'open' });
      };
      if (act !== 'reativar') await ask();
      if (act === 'senha') {
        const entered = await login(user);
        const own = asSession(entered.data);
        const change = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
        // Mesmo antes de a exigência valer, só com a senha ninguém a troca.
        given(false);
        expect((await call('POST', '/api/auth/password/change', change, own)).code).toBe('AUTH_STEP_UP_REQUIRED');
        given(true);
        const proven = asSession((await withPasskey(own, key)).data);
        await ask();
        const changed = await call('POST', '/api/auth/password/change', change, proven, { cookie: String(entered.cookie).split(';')[0]! });
        expect(changed.status, changed.body).toBe(200);
      }
      if (act === 'link') expect((await reset(user)).status).toBe(200);
      if (act === 'chave') await enroll(session, {}, 'Outro aparelho');
      if (act === 'aplicativo') await enableTotp(session);
      if (act === 'reativar') {
        await reset(user);
        await ask(NEW_PASSWORD);
        const back = asSession(await ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, asSession((await login(user, NEW_PASSWORD)).data)));
        const url = `/api/auth/passkeys/${id}/reactivation`;
        await ok('POST', `${url}/verify`, { response: key.answer(await ok('POST', `${url}/options`, undefined, back) as never) }, back);
      }
      const contested = act === 'link';
      expect([act, await requestOf(user)]).toEqual([act, expect.objectContaining(contested ? { status: 'open', wait_until: null } : { status: 'cancelled' })]);
      expect([act, await notices(user)]).toEqual([act, expect.arrayContaining([contested ? 'recovery_contested' : 'recovery_cancelled'])]);
    }
    expect((await notices(boss)).filter((event) => event === 'team_recovery_cancelled').length).toBeGreaterThanOrEqual(4);
    expect((await notices(boss)).filter((event) => event === 'team_recovery_contested')).toHaveLength(1);
    // O dono ainda decide, vinte dias depois.
    const [pending] = (await query('SELECT id, user_id FROM public.list_team_second_factor_requests($1)', [boss.id])) as Array<{ id: string; user_id: string }>;
    await aged({ id: pending!.user_id } as Person);
    const closed = await query("SELECT public.close_team_second_factor_request($1, $2, 'refused', 'Não foi a pessoa.', NULL, 'not_recognized') AS closed", [boss.id, pending!.id]);
    expect(closed).toEqual([{ closed: true }]);
  }, 120_000);

  it('renovar a sessão mantém a prova do segundo fator', async () => {
    const user = await person();
    await expire(user);
    const entered = await login(user);
    const session = asSession(entered.data);
    await enroll(await withPassword(session));
    const renewed = await call('POST', '/api/auth/refresh', { sessionId: session.sessionId, attemptId: randomUUID() }, undefined, { cookie: String(entered.cookie).split(';')[0]! });
    expect(renewed.status, renewed.body).toBe(200);
    expect(await use(asSession(renewed.data))).toBe(200);
    // Uma sessão que nunca provou também não ganha a prova ao renovar.
    const other = await login(user);
    const plain = await call('POST', '/api/auth/refresh', { sessionId: other.data.sessionId, attemptId: randomUUID() }, undefined, { cookie: String(other.cookie).split(';')[0]! });
    expect(await use(asSession(plain.data))).toBe(CONFIRM);
  }, 60_000);

  it('cada permissão do sistema, sozinha, exige ou não como foi classificada; só ver não exige, e vínculo que não está ativo não conta', async () => {
    const boss = await person();
    const [tenant] = boss.tenants;
    const user = await member(boss, 'viewer');
    const id = randomUUID();
    await query('INSERT INTO access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [id, tenant!.id, tenant!.companyId, `Uma permissão ${id}`]);
    await query('UPDATE company_memberships SET access_profile_id = $1 WHERE user_id = $2', [id, user.id]);
    const asked: unknown[] = [];
    const expected: unknown[] = [];
    for (const resource of ACCESS_RESOURCES) {
      for (const action of ACCESS_ACTIONS) {
        for (const ownOnly of resource === 'charges' ? [false, true] : [false]) {
          const actions = action === 'view' ? [action] : ['view' as const, action];
          await query('DELETE FROM access_profile_grants WHERE profile_id = $1', [id]);
          await query('INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, $5, $6)', [id, tenant!.id, tenant!.companyId, resource, actions, ownOnly]);
          asked.push([resource, action, ownOnly, await required(user)]);
          expected.push([resource, action, ownOnly, requiresSecondFactor({ resource, actions, ownOnly })]);
        }
      }
    }
    expect(asked).toEqual(expected);
    const admin = await member(boss, 'company_admin');
    expect(await required(admin)).toBe(true);
    for (const status of ['suspended', 'revoked']) {
      await query('UPDATE company_memberships SET status = $1 WHERE user_id = $2', [status, admin.id]);
      expect([status, await required(admin)]).toEqual([status, false]);
    }
  }, 90_000);

  it('quem deixou de ser dono não recebe aviso, e a lista do dono só traz pedido que ainda vale', async () => {
    const holder = await keyHolder();
    const former = await member(holder.user, 'company_owner');
    const user = await member(holder.user, 'financial');
    await query("UPDATE company_memberships SET status = 'revoked' WHERE user_id = $1", [former.id]);
    await enroll(await withPassword(await signIn(user)));
    expect((await call('POST', '/api/auth/second-factor-requests', { resetToken: await link(user), currentPassword: PASSWORD })).status).toBe(200);
    expect(await notices(holder.user)).toContain('team_recovery_requested');
    expect(await notices(former)).not.toContain('team_recovery_requested');
    const owner = await strong(holder);
    const listed = async () => (await ok('GET', '/api/access/second-factor-requests', undefined, owner) as unknown as Json[]).map((item) => item.userId);
    expect(await listed()).toEqual([user.id]);
    await query("UPDATE auth_second_factor_requests SET created_at = created_at - interval '8 days', wait_until = wait_until - interval '8 days' WHERE user_id = $1", [user.id]);
    expect(await listed()).toEqual([]);
    expect((await state(await signIn(user))).recovery).toBeNull();
  }, 60_000);

  it('sem conseguir ler a situação, responde 503 e nada passa', async () => {
    const session = await signIn(await person());
    vi.spyOn(scenario.context.app.secondFactorPolicy, 'stateOf').mockRejectedValue(new Error('falha de teste'));
    expect((await call('GET', USE, undefined, session)).status).toBe(503);
  }, 60_000);
});
