import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ADD_PHRASE } from '../api/src/privacy/retention/erasure-replay.js';
import { FIRST_TIME_PHRASE, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';

import type { ReplayTools } from '../api/src/privacy/retention/erasure-replay.js';
import type { Json, Person } from './helpers/passkey-scenario.js';

/*
 * PEND-345 no Postgres real, pela rota HTTP: depois de restaurar uma cópia, a senha trocada e o vínculo encerrado depois dela continuam sem valer, pelo
 * registro que fica fora do banco. Quem trocou a senha cria outra pelo e-mail; quem não mudou nada entra como antes. "Restaurar" aqui é pôr de volta as
 * linhas da pessoa como estavam, sem os gatilhos. Dados SINTÉTICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ROWS = { 'public.user_credentials': 'user_id', 'public.tenant_memberships': 'user_id', 'public.company_memberships': 'user_id', 'dz23_private.privacy_erasures': 'subject_id' } as const;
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

  it('o registro leva só o identificador e a hora, e a hora de cada pessoa só anda para a frente', async () => {
    const user = await person();
    const { rows: [hash] } = await admin.query('SELECT password_hash AS value FROM public.user_credentials WHERE user_id = $1', [user.id]);
    await change(user, PASSWORD, NEW_PASSWORD);
    await leave(user);
    await admin.query("UPDATE public.user_credentials SET password_hash = password_hash || 'x' WHERE user_id = $1", [user.id]);
    await close();
    const lines = (await readFile(log(), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Json);
    const mine = lines.filter((line) => line.subjectId === user.id);
    expect(mine.map((line) => line.kind)).toEqual(['senha', 'senha']);
    expect(Date.parse(String(mine[1]!.erasedAt))).toBeGreaterThan(Date.parse(String(mine[0]!.erasedAt)));
    expect(lines.filter((line) => line.kind === 'vinculo_fim' && line.tenantId === user.tenants[0]!.id)).toHaveLength(1);
    for (const line of lines) expect(Object.keys(line).sort()).toEqual(['companyId', 'digest', 'erasedAt', 'hash', 'kind', 'subjectId', 'tenantId']);
    const text = await readFile(log(), 'utf8');
    for (const secret of [hash.value as string, 'argon2', user.email, 'Pessoa da Chave']) expect(text).not.toContain(secret);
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
    const stopped = await close();
    await admin.query("UPDATE dz23_private.privacy_erasure_origin SET home = repeat('0', 64), access_since = access_since + interval '1 hour'");
    const first = await replay(stopped);
    expect(first).toMatchObject({ code: 2, answer: { liberado: false, janela: expect.stringContaining('antes de o sistema anotar') } });
    expect(first.answer).not.toHaveProperty('todasAsSenhas');
    const second = await replay(stopped, '--janela-conferida', 'Operadora');
    expect(second, JSON.stringify(second.answer)).toMatchObject({ code: 0, answer: { todasAsSenhas: { encerradas: expect.any(Number) } } });
    expect(await login(user)).toMatchObject({ status: 401 });
  }, 120_000);
});
