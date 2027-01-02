import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { ADD_PHRASE } from '../api/src/privacy/retention/erasure-replay.js';
import { RESTORED_ACCESS } from '../api/src/privacy/retention/restored-access.js';
import { FIRST_TIME_PHRASE, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { PASSWORD, passkeyScenario } from './helpers/passkey-scenario.js';

import type { ReplayTools } from '../api/src/privacy/retention/erasure-replay.js';
import type { Json, Person } from './helpers/passkey-scenario.js';

/*
 * PEND-345 no Postgres real, pela rota HTTP: a cópia restaurada não devolve chave de acesso, sessão, código, chave de API nem convite que saíram depois
 * dela, e ninguém fica sem entrar. "Restaurar" aqui é pôr de volta as linhas da pessoa como estavam. Dados SINTÉTICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ROWS = { user_passkeys: 'user_id', auth_sessions: 'user_id', account_recovery_codes: 'user_id', user_totp: 'user_id', auth_team_invitations: 'user_id', developer_api_keys: 'created_by' } as const;

describeWithDatabase('PEND-345: o acesso depois de restaurar uma cópia', () => {
  const scenario = passkeyScenario();
  const { call, ok, person, asSession, signIn, withPassword, enroll, enter, withPasskey, nextCode, enableTotp, createApiKey, keyHolder } = scenario;
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const env = validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_MIGRATION_URL: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '2' });
  let folder: string;

  beforeAll(async () => { await admin.connect(); await scenario.start(); }, 60_000);
  beforeEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = await mkdtemp(join(tmpdir(), 'dz23-acesso-'));
    await admin.query("UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = NULL, recovery = 'liberado', home = dz23_private.privacy_database_home()");
  });
  afterAll(async () => {
    await admin.query("UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = NULL, recovery = 'liberado', home = dz23_private.privacy_database_home()");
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
  /** O registro da parada, o aviso de que o banco veio de uma cópia e o comando que o libera. */
  async function recover(...extra: string[]) {
    expect(await command('exportar', '--arquivo', log(), '--primeira-vez', FIRST_TIME_PHRASE)).toMatchObject({ code: 0 });
    const closed = await command('exportar', '--arquivo', log(), '--encerrar');
    expect(closed.code, JSON.stringify(closed.answer)).toBe(0);
    expect((await command('restaurado')).code).toBe(0);
    return command('reaplicar', '--arquivo', log(), '--parou-em', String(closed.answer.em), '--acrescentar', ADD_PHRASE, ...extra);
  }
  async function snapshot(user: Person) {
    const copy: Record<string, unknown[]> = {};
    for (const [table, column] of Object.entries(ROWS)) copy[table] = (await admin.query(`SELECT to_jsonb(t) AS row FROM public.${table} AS t WHERE ${column}::text = $1`, [user.id])).rows.map(({ row }) => row);
    return copy;
  }
  async function restore(user: Person, copy: Record<string, unknown[]>) {
    for (const [table, column] of Object.entries(ROWS)) {
      await admin.query(`DELETE FROM public.${table} WHERE ${column}::text = $1`, [user.id]);
      await admin.query(`INSERT INTO public.${table} SELECT * FROM pg_catalog.jsonb_populate_recordset(NULL::public.${table}, $1::jsonb)`, [JSON.stringify(copy[table])]);
    }
  }
  const login = (user: Person) => call('POST', '/api/auth/login', { email: user.email, password: PASSWORD, tenantSlug: user.tenants[0]!.slug });

  it('chave de acesso, sessão, códigos, chave de API e convite de antes da parada não valem; a pessoa entra com a senha e reativa a chave com o aparelho', async () => {
    const { user, session, key, id } = await keyHolder();
    const other = await enroll(asSession((await withPasskey(session, key)).data), {}, 'Outro aparelho');
    const confirmed = asSession((await withPasskey(session, key)).data);
    const { recoveryCodes } = await ok('POST', '/api/auth/recovery-codes', undefined, confirmed) as { recoveryCodes: string[] };
    const { oneTimeToken } = (await createApiKey(confirmed)).data as { oneTimeToken: string };
    await admin.query(`INSERT INTO public.auth_team_invitations (id, token_hash, tenant_id, company_id, user_id, invited_email_hash, invited_by_user_id, role, status, expires_at)
      VALUES ($1, $2, $3, $4, $5, 'x', $5, 'viewer', 'pending', now() + interval '1 day')`, [randomUUID(), randomUUID().replace(/-/gu, '').repeat(2), user.tenants[0]!.id, user.tenants[0]!.companyId, user.id]);
    const copy = await snapshot(user);

    // Depois da cópia a pessoa remove a outra chave, desliga a chave de API e encerra tudo.
    expect((await call('DELETE', `/api/auth/passkeys/${other.id}`, undefined, asSession((await withPasskey(session, key)).data))).status).toBe(200);
    await admin.query("UPDATE public.developer_api_keys SET active = false WHERE created_by = $1", [user.id]);
    await admin.query("UPDATE public.auth_sessions SET status = 'revoked', revoked_at = now() WHERE user_id = $1", [user.id]);
    await restore(user, copy);

    const { code, answer } = await recover();
    expect(code, JSON.stringify(answer)).toBe(0);
    expect(Object.keys(answer.acessoSuspenso as Json)).toEqual(RESTORED_ACCESS.map(({ name }) => name));
    expect(answer.acessoSuspenso).toMatchObject({ chavesDeAcesso: expect.any(Number), convites: expect.any(Number) });

    for (const device of [other.key, key]) expect(await enter(user, device)).toMatchObject({ status: 401, code: 'PASSKEY_AUTHENTICATION_INVALID', cookie: undefined });
    expect(await call('GET', '/api/auth/me', undefined, session)).toMatchObject({ status: 401 });
    expect((await call('GET', '/api/public/v1/contacts', undefined, undefined, { authorization: `Bearer ${oneTimeToken}` })).status).toBe(401);
    expect((await admin.query('SELECT active FROM public.developer_api_keys WHERE created_by = $1', [user.id])).rows).toEqual([{ active: false }]);
    expect((await admin.query('SELECT status FROM public.auth_team_invitations WHERE user_id = $1', [user.id])).rows).toEqual([{ status: 'revoked' }]);

    const again = asSession((await login(user)).data);
    expect(await call('POST', '/api/auth/step-up/code', { code: recoveryCodes[0]! }, again)).not.toMatchObject({ status: 200 });
    const proven = await withPassword(again);
    const url = `/api/auth/passkeys/${id}/reactivation`;
    const response = key.answer(await ok('POST', `${url}/options`, undefined, proven) as never);
    expect(await ok('POST', `${url}/verify`, { response }, proven)).toMatchObject({ id, suspended: false });
    expect((await enter(user, key)).status).toBe(200);
    expect(await enter(user, other.key)).toMatchObject({ status: 401 });
  }, 120_000);

  it('com o segundo fator ligado, a pessoa entra com a senha e o aplicativo; o código de recuperação da cópia não serve', async () => {
    const user = await person();
    const { secret, recoveryCodes } = await enableTotp(await signIn(user));
    expect((await recover()).code).toBe(0);
    const ask = async () => { const asked = await login(user); return (asked.data ?? asked.details).challengeId as string; };
    expect(await call('POST', '/api/auth/login/totp', { challengeId: await ask(), code: recoveryCodes[0]! })).toMatchObject({ code: 'TOTP_CODE_INVALID', cookie: undefined });
    expect((await call('POST', '/api/auth/login/totp', { challengeId: await ask(), code: nextCode(secret) })).status).toBe(200);
  }, 120_000);

  it('o pedido de recuperação do segundo fator que a cópia trouxe aberto é cancelado; o já decidido fica como está, e a pessoa pede de novo', async () => {
    const user = await person();
    const open = () => admin.query("INSERT INTO public.auth_second_factor_requests (id, user_id, origin, status) VALUES ($1, $2, 'login', 'open')", [randomUUID(), user.id]);
    await admin.query("INSERT INTO public.auth_second_factor_requests (id, user_id, origin, status, resolved_at, resolved_by, reason, refusal) VALUES ($1, $2, 'login', 'refused', now(), 'master', 'não confirmou pelo telefone', 'not_confirmed')", [randomUUID(), user.id]);
    await open();
    const { code, answer } = await recover();
    expect(code, JSON.stringify(answer)).toBe(0);
    expect((answer.acessoSuspenso as Record<string, number>).pedidosDeRecuperacao).toBeGreaterThanOrEqual(1);
    expect((await admin.query('SELECT status, resolved_by FROM public.auth_second_factor_requests WHERE user_id = $1 ORDER BY status', [user.id])).rows)
      .toEqual([{ status: 'cancelled', resolved_by: 'sistema:restauracao-de-copia' }, { status: 'refused', resolved_by: 'master' }]);
    await open();
  }, 120_000);

  it('repetir o comando não muda nada; com a frase de que nada voltou de cópia, o acesso fica, e com outra frase nada é gravado', async () => {
    const { user, session, key } = await keyHolder();
    const wrong = await recover('--banco-em-uso', 'acho que sim');
    expect(wrong).toMatchObject({ code: 1, answer: { code: 'PRIVACY_ERASURES_IN_USE_NOT_CONFIRMED' } });
    const stopped = new Date(Date.now() + 1_000).toISOString();
    const replay = (...extra: string[]) => command('reaplicar', '--arquivo', log(), '--parou-em', stopped, '--janela-conferida', 'Operadora', ...extra);
    const kept = await replay('--banco-em-uso', FIRST_TIME_PHRASE);
    expect(kept.code, JSON.stringify(kept.answer)).toBe(0);
    expect(kept.answer).not.toHaveProperty('acessoSuspenso');
    expect((await call('GET', '/api/auth/me', undefined, session)).status).toBe(200);
    expect((await enter(user, key)).status).toBe(200);

    expect((await replay()).code).toBe(0);
    expect(await enter(user, key)).toMatchObject({ status: 401 });
    const repeated = (await replay()).answer.acessoSuspenso as Record<string, number>;
    expect(repeated).toEqual(Object.fromEntries(RESTORED_ACCESS.map(({ name }) => [name, name === 'pedidosDeChave' ? expect.any(Number) : 0])));
  }, 120_000);
});
