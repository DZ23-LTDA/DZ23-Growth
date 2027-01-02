import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { accountChangesFor } from '../api/src/auth/account-changes/account-change.runtime.js';
import { ADD_PHRASE } from '../api/src/privacy/retention/erasure-replay.js';
import { runPlatformOwnerAccessReviewCommand } from '../scripts/platform-owner-access-review.js';
import { FIRST_TIME_PHRASE, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';

import type * as AuthModule from '../api/src/auth/index.js';
import type { ReplayTools } from '../api/src/privacy/retention/erasure-replay.js';
import type { Json, Person } from './helpers/passkey-scenario.js';

/*
 * PEND-345 no Postgres real, pela rota HTTP: depois de restaurar uma cópia, a senha trocada e o vínculo encerrado depois dela continuam sem valer, pelo
 * registro que fica fora do banco. Quem trocou a senha cria outra pelo e-mail; quem não mudou nada entra como antes. "Restaurar" aqui é pôr de volta as
 * linhas da pessoa como estavam, sem os gatilhos. O mesmo vale para o papel, as permissões de um perfil e o aplicativo autenticador. Dados SINTÉTICOS.
 */
const google = vi.hoisted(() => ({ identity: { subject: '', email: '', name: 'Pessoa' } }));
vi.mock('../api/src/auth/index.js', async (importOriginal) => ({ ...await importOriginal<typeof AuthModule>(), verifyGoogleIdToken: vi.fn(async () => google.identity) }));

const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ROWS = { 'public.user_credentials': 'user_id', 'public.tenant_memberships': 'user_id', 'public.company_memberships': 'user_id', 'public.user_totp': 'user_id', 'dz23_private.privacy_erasures': 'subject_id' } as const;
const NEW_PASSWORD = 'Segunda#Senha2026';

describeWithDatabase('PEND-345: a senha e o vínculo depois de restaurar uma cópia', () => {
  const scenario = passkeyScenario();
  const { call, person, signIn, withPassword } = scenario;
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const env = validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_MIGRATION_URL: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '2' });
  const free = () => admin.query("UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = NULL, recovery = 'liberado', home = dz23_private.privacy_database_home()");
  let folder: string;

  beforeAll(async () => { await admin.connect(); await scenario.start(); }, 60_000);
  beforeEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = await mkdtemp(join(tmpdir(), 'dz23-senha-'));
    await free();
    expect((await command('exportar', '--arquivo', log(), '--primeira-vez', FIRST_TIME_PHRASE)).code).toBe(0);
  });
  afterAll(async () => {
    await free();
    await admin.end();
    await scenario.stop();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  async function command(...argv: string[]): Promise<{ code: number; answer: Json }> {
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation((line: unknown) => { lines.push(String(line)); }));
    try {
      const code = await runPrivacyErasuresCommand(env, argv, () => ({ jobs: () => ({ runPending: async () => ({ done: 0 }) }) }) as unknown as ReplayTools);
      return { code, answer: JSON.parse(lines.at(-1)!) as Json };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }
  const log = () => join(folder, 'apagamentos.jsonl');
  const keyOf = async (table: string, column: string, user: Person) => (column === 'subject_id'
    ? [user.id, ...(await admin.query('SELECT id::text AS id FROM public.tenant_memberships WHERE user_id = $1 UNION SELECT id::text FROM public.company_memberships WHERE user_id = $1', [user.id])).rows.map((row) => row.id as string)]
    : [user.id]);
  async function snapshot(user: Person) {
    const copy: Record<string, unknown[]> = {};
    for (const [table, column] of Object.entries(ROWS)) copy[table] = (await admin.query(`SELECT to_jsonb(t) AS row FROM ${table} AS t WHERE ${column}::text = ANY ($1::text[])`, [await keyOf(table, column, user)])).rows.map(({ row }) => row);
    return copy;
  }
  /** A cópia volta com as linhas de antes, sem passar por gatilho nenhum, em outro lugar. */
  async function restore(user: Person, copy: Record<string, unknown[]>) {
    await admin.query('BEGIN');
    for (const [table, column] of Object.entries(ROWS)) {
      await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      await admin.query(`DELETE FROM ${table} WHERE ${column}::text = ANY ($1::text[])`, [await keyOf(table, column, user)]);
      const { rows } = await admin.query("SELECT pg_catalog.string_agg(pg_catalog.quote_ident(attname), ', ' ORDER BY attnum) AS list FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''", [table]);
      await admin.query(`INSERT INTO ${table} (${rows[0].list}) OVERRIDING SYSTEM VALUE SELECT ${rows[0].list} FROM pg_catalog.jsonb_populate_recordset(NULL::${table}, $1::jsonb)`, [JSON.stringify(copy[table])]);
      await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    }
    await admin.query("UPDATE dz23_private.privacy_erasure_origin SET home = repeat('0', 64), recovery = 'liberado', replay_log_hash = NULL");
    await admin.query('COMMIT');
  }
  const login = (user: Person, password = PASSWORD) => call('POST', '/api/auth/login', { email: user.email, password, tenantSlug: user.tenants[0]!.slug });
  /** Entra e tenta ler os dados da empresa: quem só perdeu o vínculo ainda tem conta, mas não alcança nada dela. */
  const reach = async (user: Person) => (await call('GET', '/api/parties?role=customer', undefined, await signIn(user))).status;
  const change = async (user: Person, from: string, to: string) => {
    const session = await signIn(user);
    const changed = await call('POST', '/api/auth/password/change', { currentPassword: from, newPassword: to }, await withPassword(session));
    expect(changed.status, changed.body).toBe(200);
  };
  const leave = (user: Person, status = 'revoked') => admin.query('UPDATE public.company_memberships SET status = $2, updated_at = now() WHERE user_id = $1', [user.id, status]);
  async function close(): Promise<string> {
    const closed = await command('exportar', '--arquivo', log(), '--encerrar');
    expect(closed.code, JSON.stringify(closed.answer)).toBe(0);
    return String(closed.answer.em);
  }
  const replay = (stopped: string, ...extra: string[]) => command('reaplicar', '--arquivo', log(), '--parou-em', stopped, ...extra);
  /** A pessoa cria outra senha pelo link do e-mail. */
  async function recoverPassword(user: Person, password: string) {
    const token = randomUUID().replace(/-/gu, '').repeat(2);
    await scenario.context.app.accountFlows.seedPasswordResetForTest({ token, userId: user.id });
    return call('POST', '/api/auth/password/reset/confirm', { token, password });
  }

  it('a senha trocada depois da cópia não volta: a pessoa cria outra pelo e-mail; quem não trocou entra como antes', async () => {
    const [changed, same] = [await person(), await person()];
    const copies = [await snapshot(changed), await snapshot(same)] as const;
    await change(changed, PASSWORD, NEW_PASSWORD);
    const stopped = await close();
    await restore(changed, copies[0]);
    await restore(same, copies[1]);
    expect((await login(changed)).status).toBe(200);

    expect(await command('conferir', '--arquivo', log())).toMatchObject({ code: 2, answer: { aindaGuardados: expect.arrayContaining([expect.objectContaining({ kind: 'senha', subjectId: changed.id })]) } });
    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer).not.toHaveProperty('todasAsSenhas');
    // A conferência do guia, com o banco já liberado: nada do que o registro conhece voltou.
    expect(await command('conferir', '--arquivo', log())).toMatchObject({ code: 0, answer: { aindaGuardados: [] } });
    for (const password of [PASSWORD, NEW_PASSWORD]) expect(await login(changed, password)).toMatchObject({ status: 401, cookie: undefined });
    expect((await login(same)).status).toBe(200);

    const third = 'Terceira#Senha2026';
    expect((await recoverPassword(changed, third)).status).toBe(200);
    expect((await login(changed, third)).status).toBe(200);
    // A senha nova é de depois: refazer de novo, com a próxima exportação, não a derruba.
    expect((await command('exportar', '--arquivo', log())).code).toBe(0);
    const again = await close();
    await command('restaurado');
    expect((await replay(again)).code).toBe(0);
    expect((await login(changed, third)).status).toBe(200);
  }, 120_000);

  it('senha trocada antes e depois da cópia: a do meio, que a cópia traz com a data dela, também não volta; a trocada só antes continua', async () => {
    const [twice, once] = [await person(), await person()];
    const changedAt = async (user: Person) => (await admin.query('SELECT password_changed_at AS at FROM public.user_credentials WHERE user_id = $1', [user.id])).rows[0].at as Date | null;
    for (const user of [twice, once]) await change(user, PASSWORD, NEW_PASSWORD);
    const middle = await changedAt(twice);
    expect(middle).toBeInstanceOf(Date);
    const copies = [await snapshot(twice), await snapshot(once)] as const;
    const last = 'Terceira#Senha2026';
    const session = scenario.asSession((await login(twice, NEW_PASSWORD)).data);
    const proved = scenario.asSession(await scenario.ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, session));
    expect((await call('POST', '/api/auth/password/change', { currentPassword: NEW_PASSWORD, newPassword: last }, proved)).status).toBe(200);
    const stopped = await close();
    await restore(twice, copies[0]);
    await restore(once, copies[1]);
    // A cópia voltou com a hora da primeira troca: é a comparação das duas que decide.
    expect(await changedAt(twice)).toEqual(middle);
    expect((await login(twice, NEW_PASSWORD)).status).toBe(200);

    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    for (const password of [PASSWORD, NEW_PASSWORD, last]) expect((await login(twice, password)).status).toBe(401);
    expect((await login(once, NEW_PASSWORD)).status).toBe(200);
  }, 120_000);

  it('quem saiu da empresa depois da cópia não volta; quem saiu e foi chamado de novo continua', async () => {
    const [left, back] = [await person(), await person()];
    const copies = [await snapshot(left), await snapshot(back)] as const;
    expect(await reach(left)).toBe(200);
    await leave(left);
    const outside = await reach(left);
    expect([401, 403]).toContain(outside);
    await leave(back);
    await leave(back, 'active');
    const stopped = await close();
    await restore(left, copies[0]);
    await restore(back, copies[1]);
    expect(await reach(left)).toBe(200);

    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(await reach(left)).toBe(outside);
    expect((await admin.query('SELECT status FROM public.company_memberships WHERE user_id = $1', [left.id])).rows).toEqual([{ status: 'suspended' }]);
    expect(await reach(back)).toBe(200);
    // A empresa ficou sem quem a administre: quem opera precisa saber antes de abrir.
    const semDono = (answer.empresasSemAdministrador as Array<{ companyId: string }>).map((item) => item.companyId);
    expect(semDono).toContain(left.tenants[0]!.companyId);
    expect(semDono).not.toContain(back.tenants[0]!.companyId);
  }, 120_000);

  const roleOf = async (user: Person) => (await admin.query(`SELECT 'empresa' AS at, role, status, access_profile_id FROM public.company_memberships WHERE user_id = $1
      UNION ALL SELECT 'cliente', role, status, NULL FROM public.tenant_memberships WHERE user_id = $1 ORDER BY 1`, [user.id])).rows as Array<{ at: string; role: string; status: string; access_profile_id: string | null }>;
  /** Passa de dono a atendente, no cliente e na empresa. */
  async function demote(user: Person): Promise<void> {
    await admin.query("UPDATE public.tenant_memberships SET role = 'operator', updated_at = now() WHERE user_id = $1", [user.id]);
    await admin.query("UPDATE public.company_memberships SET role = 'operator', updated_at = now() WHERE user_id = $1", [user.id]);
  }

  it('quem deixou de ser dono depois da cópia não volta como dono, nem quando é reativado; quem não mudou de papel continua', async () => {
    const [demoted, same] = [await person(), await person()];
    const copies = [await snapshot(demoted), await snapshot(same)] as const;
    await demote(demoted);
    const stopped = await close();
    await restore(demoted, copies[0]);
    await restore(same, copies[1]);
    expect(await reach(demoted)).toBe(200);

    expect(await command('conferir', '--arquivo', log())).toMatchObject({ code: 2, answer: { aindaGuardados: expect.arrayContaining([expect.objectContaining({ kind: 'papel' })]) } });
    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer.acessosEncerrados).toMatchObject({ papel: 2 });
    expect((await login(demoted)).status).toBe(401);
    const lowered = [{ at: 'cliente', role: 'viewer', status: 'suspended', access_profile_id: null }, { at: 'empresa', role: 'viewer', status: 'suspended', access_profile_id: null }];
    expect(await roleOf(demoted)).toEqual(lowered);
    expect((answer.empresasSemAdministrador as Array<{ companyId: string }>).map((item) => item.companyId)).toContain(demoted.tenants[0]!.companyId);
    expect(await reach(same)).toBe(200);
    expect((await roleOf(same)).map((row) => row.role)).toEqual(['tenant_owner', 'company_owner']);

    // Reativar com um clique devolve só a leitura, e refazer de novo não desfaz a escolha de quem administra.
    for (const table of ['tenant_memberships', 'company_memberships']) await admin.query(`UPDATE public.${table} SET status = 'active' WHERE user_id = $1`, [demoted.id]);
    expect((await call('POST', '/api/parties', { name: 'Cliente', kind: 'pf', roles: ['customer'] }, await signIn(demoted))).status).toBe(403);
    await admin.query("UPDATE public.company_memberships SET role = 'manager' WHERE user_id = $1", [demoted.id]);
    expect((await command('exportar', '--arquivo', log())).code).toBe(0);
    const again = await close();
    await command('restaurado');
    expect((await replay(again)).code).toBe(0);
    expect((await roleOf(demoted)).map((row) => [row.role, row.status])).toEqual([['viewer', 'active'], ['manager', 'active']]);
  }, 120_000);

  it('o perfil que perdeu permissões depois da cópia volta sem nenhuma, até alguém o gravar de novo; o que não mudou fica', async () => {
    const user = await person();
    const [tenantId, companyId] = [user.tenants[0]!.id, user.tenants[0]!.companyId];
    const [edited, kept] = [randomUUID(), randomUUID()];
    const grants = (id: string) => admin.query('SELECT resource FROM public.access_profile_grants WHERE profile_id = $1', [id]).then(({ rows }) => rows.map((row) => row.resource as string));
    const give = (id: string, resource: string) => admin.query("INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, ARRAY['view'], false)", [id, tenantId, companyId, resource]);
    for (const [id, name] of [[edited, 'Caixa da noite'], [kept, 'Caixa do dia']]) {
      await admin.query('INSERT INTO public.access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [id, tenantId, companyId, name]);
      await give(id!, 'sales');
    }
    await admin.query('UPDATE public.access_profiles SET updated_at = now() WHERE id = $1', [edited]);
    await admin.query('DELETE FROM public.access_profile_grants WHERE profile_id = $1', [edited]);
    const stopped = await close();
    const copy = await snapshot(user);
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.access_profiles DISABLE TRIGGER USER');
    await admin.query('UPDATE public.access_profiles SET access_changed_at = NULL WHERE id = $1', [edited]);
    await admin.query('ALTER TABLE public.access_profiles ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    await give(edited, 'sales');
    await restore(user, copy);

    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer.acessosEncerrados).toMatchObject({ perfil: 1 });
    expect([await grants(edited), await grants(kept)]).toEqual([[], ['sales']]);
    await admin.query("UPDATE public.access_profiles SET name = 'Caixa da noite 2' WHERE id = $1", [edited]);
    await give(edited, 'sales');
    await command('restaurado');
    await replay(stopped, '--acrescentar', ADD_PHRASE);
    expect(await grants(edited)).toEqual(['sales']);
  }, 120_000);

  it('o aplicativo que a pessoa trocou ou desligou depois da cópia não aceita mais código; o que não mudou continua valendo', async () => {
    const [swapped, off, same] = [await person(), await person(), await person()];
    const turnOn = async (user: Person) => scenario.enableTotp(await withPassword(await signIn(user)));
    const turnOff = async (user: Person, secret: Buffer) => {
      const waiting = await login(user);
      const session = scenario.asSession(await scenario.ok('POST', '/api/auth/login/totp', { challengeId: waiting.data.challengeId, code: scenario.nextCode(secret) }));
      return { session, done: await call('POST', '/api/auth/totp/disable', { code: scenario.nextCode(secret) }, session) };
    };
    const old = { swapped: await turnOn(swapped), off: await turnOn(off), same: await turnOn(same) };
    const copies = [await snapshot(swapped), await snapshot(off), await snapshot(same)] as const;
    const first = await turnOff(swapped, old.swapped.secret);
    expect(first.done.status, first.done.body).toBe(200);
    const fresh = await scenario.enableTotp(await scenario.withCode(await signIn(swapped), old.swapped.recoveryCodes[0]!));
    expect((await turnOff(off, old.off.secret)).done.status).toBe(200);
    const stopped = await close();
    for (const [index, user] of [swapped, off, same].entries()) await restore(user, copies[index]!);

    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer.acessosEncerrados).toMatchObject({ aplicativo_fim: 1, aplicativo_volta: 1 });
    // O trocado continua pedindo o código, e nenhum dos dois aplicativos abre: o caminho é a liberação pela Administração Master.
    for (const secret of [old.swapped.secret, fresh.secret]) {
      const waiting = await login(swapped);
      expect(waiting.data).not.toHaveProperty('accessToken');
      expect(await call('POST', '/api/auth/login/totp', { challengeId: waiting.data.challengeId, code: scenario.nextCode(secret) })).toMatchObject({ code: 'TOTP_CODE_INVALID', cookie: undefined });
    }
    // O desligado some: a pessoa entra como estava, só com a senha.
    expect((await login(off)).data).toHaveProperty('accessToken');
    const asked = await login(same);
    expect((await call('POST', '/api/auth/login/totp', { challengeId: asked.data.challengeId, code: scenario.nextCode(old.same.secret) })).status).toBe(200);
    expect(await command('conferir', '--arquivo', log())).toMatchObject({ answer: { aindaGuardados: [] } });
  }, 120_000);

  it('a única pessoa da administração master que trocou o aplicativo volta pelo comando do servidor e pelo e-mail; com a cópia e a senha dela, ninguém entra', async () => {
    const master = await person();
    for (const table of ['tenant_memberships', 'company_memberships']) await admin.query(`UPDATE public.${table} SET role = 'platform_owner' WHERE user_id = $1`, [master.id]);
    const old = await scenario.enableTotp(await withPassword(await signIn(master)));
    const copy = await snapshot(master);
    const waiting = await login(master);
    const inside = scenario.asSession(await scenario.ok('POST', '/api/auth/login/totp', { challengeId: waiting.data.challengeId, code: scenario.nextCode(old.secret) }));
    expect((await call('POST', '/api/auth/totp/disable', { code: scenario.nextCode(old.secret) }, inside)).status).toBe(200);
    const fresh = await scenario.enableTotp(await scenario.withCode(await signIn(master), old.recoveryCodes[0]!));
    const stopped = await close();
    await restore(master, copy);
    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);

    /** O que a cópia e a senha dela dão: a senha, os dois aplicativos e os códigos guardados. */
    const fromTheCopy = async () => {
      const answers: Json[] = [await login(master)];
      const { challengeId } = answers[0]!.data ?? {};
      if (challengeId) for (const typed of [old.recoveryCodes[1]!, fresh.recoveryCodes[1]!, scenario.nextCode(old.secret), scenario.nextCode(fresh.secret)]) answers.push(await call('POST', '/api/auth/login/totp', { challengeId, code: typed }));
      return answers;
    };
    for (const attempt of await fromTheCopy()) {
      expect(attempt.data ?? {}).not.toHaveProperty('accessToken');
      expect(attempt.cookie).toBeUndefined();
    }
    // Ela não libera a si mesma: o pedido fica aberto até alguém decidir.
    const { challengeId } = (await login(master)).data;
    expect((await call('POST', '/api/auth/second-factor-requests', { challengeId })).status).toBe(200);
    const { rows: [request] } = await admin.query('SELECT id FROM public.auth_second_factor_requests WHERE user_id::text = $1', [master.id]);
    await expect(accountChangesFor(scenario.context.app).resolveSecondFactorRequest({
      id: request.id, platformActorId: master.id, decision: 'release', reason: 'Falei por vídeo com a pessoa', identityCheck: 'video_call',
    })).rejects.toMatchObject({ reason: 'own_request' });

    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation(() => undefined));
    try {
      const run = (...argv: string[]) => runPlatformOwnerAccessReviewCommand(env, argv);
      expect(await run('--encerrar', (await person()).id, '--operador', 'Quem Opera')).toBe(1);
      expect([0, 2]).toContain(await run('--encerrar', master.id, '--operador', 'Quem Opera'));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // Encerrada, a conta não fica só com a senha da cópia: a senha caiu junto.
    expect(await fromTheCopy()).toEqual([expect.objectContaining({ status: 401, cookie: undefined })]);
    expect((await admin.query("SELECT status FROM public.auth_second_factor_requests WHERE user_id::text = $1", [master.id])).rows).toEqual([{ status: 'cancelled' }]);

    // Só quem abre o e-mail dela cria a senha; o prazo acabou junto com o acesso, e com a senha sozinha só se ativa a proteção.
    const enforced = vi.spyOn(scenario.context.app.secondFactorPolicy, 'enforced').mockResolvedValue(true);
    try {
      expect((await recoverPassword(master, NEW_PASSWORD)).status).toBe(200);
      const session = scenario.asSession((await login(master, NEW_PASSWORD)).data);
      expect(await call('GET', '/api/auth/sessions', undefined, session)).toMatchObject({ code: 'SECOND_FACTOR_SETUP_REQUIRED' });
      const proved = scenario.asSession(await scenario.ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, session));
      await scenario.enroll(proved);
      expect((await call('GET', '/api/auth/sessions', undefined, proved)).status).toBe(200);
    } finally {
      enforced.mockRestore();
    }
  }, 120_000);

  it('quem ligou o aplicativo depois da cópia não entra só com a senha dela: cria outra pelo e-mail', async () => {
    const user = await person();
    const copy = await snapshot(user);
    await scenario.enableTotp(await withPassword(await signIn(user)));
    const stopped = await close();
    await restore(user, copy);
    expect((await login(user)).data).toHaveProperty('accessToken');
    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect((await login(user)).status).toBe(401);
    expect((await recoverPassword(user, NEW_PASSWORD)).status).toBe(200);
    expect((await login(user, NEW_PASSWORD)).status).toBe(200);
  }, 120_000);

  const withGoogle = (user: Person) => {
    google.identity = { subject: `sub-${user.id}`, email: user.email, name: 'Pessoa' };
    return call('POST', '/api/auth/google', { credential: `google-${'x'.repeat(120)}`, acceptTerms: true });
  };
  const setRole = async (user: Person, role: string) => { for (const table of ['tenant_memberships', 'company_memberships']) await admin.query(`UPDATE public.${table} SET role = $2 WHERE user_id = $1`, [user.id, role]); };
  async function review(...argv: string[]): Promise<Array<Json>> {
    const lines: string[] = [];
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error')].map((spy) => spy.mockImplementation((line: unknown) => { lines.push(String(line)); }));
    try { await runPlatformOwnerAccessReviewCommand(env, argv); } finally { for (const spy of spies) spy.mockRestore(); }
    return ((JSON.parse(lines.at(-1)!) as Json).contas ?? []) as Json[];
  }
  /** Só o link do e-mail devolve a conta, e com a proteção por ativar. */
  async function returnsByEmail(user: Person) {
    expect(await withGoogle(user)).toMatchObject({ status: 403, code: 'AUTH_EMAIL_PROOF_REQUIRED', cookie: undefined });
    expect((await review()).find((account) => account.id === user.id)).toMatchObject({ aguardaProvaDoEmail: true, pendente: true });
    const enforced = vi.spyOn(scenario.context.app.secondFactorPolicy, 'enforced').mockResolvedValue(true);
    try {
      expect((await recoverPassword(user, NEW_PASSWORD)).status).toBe(200);
      const back = await withGoogle(user);
      expect(back.status, back.body).toBe(200);
      expect(await call('GET', '/api/auth/sessions', undefined, scenario.asSession(back.data))).toMatchObject({ code: 'SECOND_FACTOR_SETUP_REQUIRED' });
      const session = scenario.asSession((await login(user, NEW_PASSWORD)).data);
      const proved = scenario.asSession(await scenario.ok('POST', '/api/auth/step-up/password', { currentPassword: NEW_PASSWORD }, session));
      await scenario.enroll(proved);
      expect((await call('GET', '/api/auth/sessions', undefined, proved)).status).toBe(200);
    } finally {
      enforced.mockRestore();
    }
    expect((await review()).find((account) => account.id === user.id)).toMatchObject({ aguardaProvaDoEmail: false, pendente: false });
  }

  it.each([['tenant_owner', false], ['tenant_admin', true], ['platform_owner', false]] as const)('%s que ligou o aplicativo depois da cópia prova o e-mail e ativa a proteção antes de voltar, também pelo Google', async (role, password) => {
    const user = await person({ google: true, password });
    await setRole(user, role);
    const copy = await snapshot(user);
    await scenario.enableTotp(password ? await withPassword(await signIn(user)) : scenario.asSession((await withGoogle(user)).data));
    const stopped = await close();
    await restore(user, copy);
    expect((await withGoogle(user)).status).toBe(200);

    expect(await command('conferir', '--arquivo', log())).toMatchObject({ code: 2, answer: { aindaGuardados: expect.arrayContaining([expect.objectContaining({ kind: 'aplicativo_volta', subjectId: user.id })]) } });
    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer.acessosEncerrados).toMatchObject({ aplicativo_volta: 1 });
    expect(await command('conferir', '--arquivo', log())).toMatchObject({ answer: { aindaGuardados: [] } });
    // Encerrar pelo servidor não troca a prova do e-mail pelo Google.
    if (role === 'platform_owner') {
      await review('--encerrar', user.id, '--operador', 'Quem Opera');
      expect(await withGoogle(user)).toMatchObject({ status: 403, code: 'AUTH_EMAIL_PROOF_REQUIRED' });
      expect((await recoverPassword(user, NEW_PASSWORD)).status).toBe(200);
      expect((await withGoogle(user)).status).toBe(200);
      return;
    }
    await returnsByEmail(user);
  }, 120_000);

  it('a prova é pedida pelo papel que a cópia trouxe, mesmo que ele volte ao menor em seguida', async () => {
    const user = await person({ google: true, password: false });
    await setRole(user, 'tenant_admin');
    const copy = await snapshot(user);
    await setRole(user, 'tenant_owner');
    await scenario.enableTotp(await scenario.openSession(user));
    const stopped = await close();
    await restore(user, copy);
    const { code, answer } = await replay(stopped);
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer.acessosEncerrados).toMatchObject({ aplicativo_volta: 1, papel: 2 });
    expect((await admin.query('SELECT status, email_verified FROM public.user_credentials WHERE user_id = $1', [user.id])).rows).toEqual([{ status: 'revoked', email_verified: false }]);
  }, 120_000);

  it('quem não administra e ligou o aplicativo depois da cópia, e quem não mudou nada, continuam entrando pelo Google', async () => {
    const [worker, same] = [await person({ google: true, password: false }), await person({ google: true, password: false })];
    await setRole(worker, 'operator');
    const copies = [await snapshot(worker), await snapshot(same)] as const;
    await scenario.enableTotp(scenario.asSession((await withGoogle(worker)).data));
    const stopped = await close();
    await restore(worker, copies[0]);
    await restore(same, copies[1]);
    expect((await replay(stopped)).code).toBe(0);
    for (const user of [worker, same]) expect((await withGoogle(user)).status).toBe(200);
  }, 120_000);

  it('o registro leva só o identificador e a hora, e a hora de cada pessoa só anda para a frente', async () => {
    const user = await person();
    const { rows: [hash] } = await admin.query('SELECT password_hash AS value FROM public.user_credentials WHERE user_id = $1', [user.id]);
    await change(user, PASSWORD, NEW_PASSWORD);
    await leave(user);
    await demote(user);
    await admin.query("UPDATE public.user_credentials SET password_hash = password_hash || 'x' WHERE user_id = $1", [user.id]);
    await close();
    const lines = (await readFile(log(), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Json);
    const mine = lines.filter((line) => line.subjectId === user.id);
    expect(mine.map((line) => line.kind)).toEqual(['senha', 'senha']);
    expect(Date.parse(String(mine[1]!.erasedAt))).toBeGreaterThan(Date.parse(String(mine[0]!.erasedAt)));
    expect(lines.filter((line) => line.kind === 'vinculo_fim' && line.tenantId === user.tenants[0]!.id)).toHaveLength(1);
    expect(lines.filter((line) => line.kind === 'papel' && line.tenantId === user.tenants[0]!.id).map((line) => line.companyId).sort()).toEqual(['-', user.tenants[0]!.companyId].sort());
    for (const line of lines) expect(Object.keys(line).sort()).toEqual(['companyId', 'digest', 'erasedAt', 'hash', 'kind', 'subjectId', 'tenantId']);
    const text = await readFile(log(), 'utf8');
    for (const secret of [hash.value as string, 'argon2', user.email, 'Pessoa da Chave', 'operator', 'owner']) expect(text).not.toContain(secret);
    // Entrar não é trocar de senha, e a aplicação não escreve a hora por conta própria.
    await admin.query("UPDATE public.user_credentials SET last_verified_at = now(), password_changed_at = '2099-01-01' WHERE user_id = $1", [user.id]);
    expect((await admin.query('SELECT password_changed_at AS at FROM public.user_credentials WHERE user_id = $1', [user.id])).rows[0].at.toISOString()).toBe(mine[1]!.erasedAt);
  }, 120_000);

  it('sem o registro de fora, a abertura recusa e explica; sem nenhum, só abre com a conferência de alguém, e todas as senhas caem', async () => {
    const user = await person();
    const copy = await snapshot(user);
    await change(user, PASSWORD, NEW_PASSWORD);
    const stopped = await close();
    await restore(user, copy);
    await rm(log());
    await rm(`${log()}.cabeca.json`);
    expect(await replay(stopped)).toMatchObject({ code: 1, answer: { code: 'ERASURE_LOG_MISSING', message: expect.stringContaining('senha') } });
    expect((await command('conferir', '--arquivo', log())).code).toBe(1);

    const later = new Date(Date.now() + 1_000).toISOString();
    const { code, answer } = await replay(later, '--acrescentar', ADD_PHRASE, '--janela-conferida', 'Operadora', '--ultima-exportacao', 'nunca');
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(answer.todasAsSenhas).toMatchObject({ encerradas: expect.any(Number), motivo: expect.any(String) });
    expect(await login(user)).toMatchObject({ status: 401 });
    expect((await admin.query("SELECT count(*)::int AS n FROM public.user_credentials WHERE status = 'active'")).rows[0].n).toBe(0);
    expect((await recoverPassword(user, NEW_PASSWORD)).status).toBe(200);
    expect((await login(user, NEW_PASSWORD)).status).toBe(200);
  }, 120_000);

  it('cópia de antes de o sistema anotar as trocas: não abre sozinha, e com a conferência todas as senhas caem', async () => {
    const user = await person();
    const [owner, worker] = [await person({ google: true, password: false }), await person({ google: true, password: false })];
    await setRole(worker, 'operator');
    const stopped = await close();
    await admin.query("UPDATE dz23_private.privacy_erasure_origin SET home = repeat('0', 64), access_since = access_since + interval '1 hour'");
    const first = await replay(stopped);
    expect(first).toMatchObject({ code: 2, answer: { liberado: false, janela: expect.stringContaining('antes de o sistema anotar') } });
    expect(first.answer).not.toHaveProperty('todasAsSenhas');
    const second = await replay(stopped, '--janela-conferida', 'Operadora');
    expect(second, JSON.stringify(second.answer)).toMatchObject({ code: 0, answer: { todasAsSenhas: { encerradas: expect.any(Number), provasDeEmailPedidas: expect.any(Number) } } });
    expect(await login(user)).toMatchObject({ status: 401 });
    // Sem saber quem tinha o aplicativo, todo dono, administrador e administração master prova o e-mail.
    await returnsByEmail(user);
    await returnsByEmail(owner);
    expect((await withGoogle(worker)).status).toBe(200);
  }, 120_000);
});
