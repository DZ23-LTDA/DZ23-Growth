import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { buildRealPublicApi, companyRows, realIdentities, seedPublicApiCompanies } from './helpers/f7-api-v1-real.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F7-LOTE-IA, parte 1, no Postgres real (dz23_app, RLS forçado) e no Redis real, pelas rotas da tela, da API v1 e da Sofia:
 * quem tem o segredo muda o que a chave pode; conversar com a Sofia tem permissão própria; o tipo de uso é escolhido uma vez e diz o teto do dia.
 * Dados SINTETICOS; banco descartável (as trilhas são só-inserção).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'REDIS_INTEGRATION_URL']);
const MIGRATION = '20270101001801_f7_credenciais_de_uso.sql';
const sqlOf = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8');
const many = 1_000_000;
type Data = Record<string, unknown> & { oneTimeToken: string; apiKey: Record<string, unknown> & { id: string } };

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

describeWithDatabase('F7-LOTE-IA: credenciais no Postgres', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const direct = new Client({ connectionString: appUrl });
  let real: Awaited<ReturnType<typeof buildRealPublicApi>>;
  let identities: ReturnType<typeof realIdentities>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let people: Awaited<ReturnType<typeof seedPublicApiCompanies>>['people'];

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, A, text, ...values);
  const screen = async (userId: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
    const answer = await real.app.inject({ method, url: `/api/developer/api-keys${url}`, headers: { authorization: `Bearer ${await identities.session(userId, A)}` }, ...(payload ? { payload } : {}) });
    const body = answer.json() as { data: Data; error?: { code: string; message: string } };
    return { status: answer.statusCode, data: body.data, error: body.error, text: answer.body };
  };
  const create = async (over: object = {}, userId = people.ana) => {
    const made = await screen(userId, 'POST', '', { name: 'Chave SINTETICA', environment: 'production', permissions: ['contacts:read'], ...over });
    expect(made.status, made.text).toBe(200);
    return { id: made.data.apiKey.id, token: made.data.oneTimeToken, view: made.data.apiKey };
  };
  const v1 = async (token: string, url = 'contacts') => { const answer = await real.app.inject({ method: 'GET', url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` } }); return [answer.statusCode, (answer.json() as { code?: string }).code]; };
  const saved = async (id: string) => (await rows('SELECT created_by, permissions FROM public.developer_api_keys WHERE id = $1', id))[0]!;
  /** A pessoa só com as configurações, como quem administra faria na tela. */
  const withSettings = async (userId: string, work: () => Promise<void>) => {
    const profile = randomUUID();
    await rows('INSERT INTO public.access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', profile, A.tenantId, A.companyId, `Perfil ${profile} SINTETICO`);
    await rows("INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'settings', ARRAY['view', 'edit'])", profile, A.tenantId, A.companyId);
    const set = (value: string | null) => rows('UPDATE public.company_memberships SET access_profile_id = $1 WHERE user_id = $2 AND company_id = $3', value, userId, A.companyId);
    await set(profile);
    try { await work(); } finally { await set(null); }
  };

  beforeAll(async () => {
    await admin.connect();
    await direct.connect();
    ({ A, B, people } = await seedPublicApiCompanies(admin));
    real = await buildRealPublicApi({ database: appUrl!, redis: redisUrl! }, { countReads: true, limits: { perCredential: many, perCompany: many, writesPerCredential: many } });
    identities = realIdentities(real);
  });
  afterAll(async () => {
    await real?.close();
    // Outros testes do mesmo banco conferem voltas de migração, que recusam quando há dado.
    const left = A ? await wipeTenant(admin, [A, B]) : [];
    await Promise.allSettled([admin.end(), direct.end()]);
    expect(left).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------ quem tem o segredo */

  it('outra pessoa não aumenta nem diminui o que a chave pode: a resposta pede um segredo novo, e nada muda', async () => {
    const { id, token } = await create();
    const before = await saved(id);
    await withSettings(people.caio, async () => {
      for (const permissions of [['contacts:read', 'sales:read'], ['products:read']]) {
        const refused = await screen(people.caio, 'PATCH', `/${id}`, { name: 'Não pode ficar', permissions });
        expect([refused.status, refused.error?.code], refused.text).toEqual([409, 'DEVELOPER_API_KEY_ROTATE_REQUIRED']);
        expect(refused.error?.message).toMatch(/segredo novo/u);
      }
      expect(await saved(id)).toEqual(before);
      expect(await v1(token)).toEqual([200, undefined]);
      expect(await rows("SELECT 1 FROM public.audit_trail WHERE action = 'api_key.responsible_changed' AND record_id = $1", id)).toEqual([]);
      // O que não muda o alcance continua livre, inclusive mandar as mesmas permissões.
      expect((await screen(people.caio, 'PATCH', `/${id}`, { name: 'Nome novo SINTETICO', permissions: ['contacts:read'] })).status).toBe(200);
      expect((await saved(id)).created_by).toBe(people.ana);

      // Com o segredo novo na mão, a mudança passa e o segredo antigo já morreu.
      expect((await screen(people.caio, 'POST', `/${id}/rotate`)).status).toBe(200);
      expect((await screen(people.caio, 'PATCH', `/${id}`, { permissions: ['products:read'] })).status).toBe(200);
      expect(await v1(token)).toEqual([401, 'PUBLIC_API_KEY_INVALID']);
    });
    // Quem criou perdeu o segredo na troca: agora é ela quem precisa de um novo.
    expect((await screen(people.ana, 'PATCH', `/${id}`, { permissions: ['contacts:read'] })).error?.code).toBe('DEVELOPER_API_KEY_ROTATE_REQUIRED');
  });

  it('quem tem o segredo muda sozinho', async () => {
    const { id, token } = await create();
    expect((await screen(people.ana, 'PATCH', `/${id}`, { permissions: ['contacts:read', 'products:read'] })).status).toBe(200);
    expect(await v1(token, 'products')).toEqual([200, undefined]);
  });

  it('troca de segredo e de permissões ao mesmo tempo: nunca sobra segredo antigo com alcance novo', async () => {
    await withSettings(people.caio, async () => {
      for (let round = 0; round < 5; round += 1) {
        const { id, token } = await create();
        const [rotated, changed] = await Promise.all([screen(people.caio, 'POST', `/${id}/rotate`), screen(people.caio, 'PATCH', `/${id}`, { permissions: ['products:read'] })]);
        expect(rotated.status).toBe(200);
        expect([200, 409]).toContain(changed.status);
        expect((await saved(id)).permissions).toEqual(changed.status === 200 ? ['products:read'] : ['contacts:read']);
        expect(await v1(token)).toEqual([401, 'PUBLIC_API_KEY_INVALID']);
      }
    });
  });

  /* ------------------------------------------------------------------------------------------------ conversar com a Sofia */

  it('conversar com a Sofia pede a permissão própria; ver os módulos não basta', async () => {
    const say = async (token: string) => { const answer = await real.app.inject({ method: 'POST', url: '/api/sofia/message', headers: { 'x-api-key': token }, payload: { channelKey: 'canal-que-nao-existe', contactId: 'cliente-SINTETICO', type: 'text', text: 'Olá' } }); return [answer.statusCode, (answer.json() as { error?: { code: string } }).error?.code]; };
    expect(await say((await create({ permissions: ['modules:read'] })).token)).toEqual([403, 'DEVELOPER_API_KEY_PERMISSION_DENIED']);
    // Passou da permissão e parou no canal, que não é da empresa.
    expect(await say((await create({ permissions: ['sofia:message'] })).token)).toEqual([403, 'DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED']);
  });

  /* ------------------------------------------------------------------------------------------------ tipo de uso */

  const alreadyRead = async (connectionId: string, total: number) => {
    const changed = await companyRows(direct, A, "UPDATE public.connection_reads SET rows_read = $2 WHERE connection_id = $1::uuid AND source = 'geral' RETURNING 1", connectionId, total);
    expect(changed).toHaveLength(1);
  };

  it('a chave de sistema lê até 200.000 linhas no dia; a de assistente e a que não disse param em 20.000', async () => {
    const kinds: Array<[object, string, number]> = [[{ usageKind: 'sistema' }, 'sistema', 200_000], [{ usageKind: 'ia' }, 'ia', 20_000], [{}, 'ia', 20_000]];
    for (const [over, kind, limit] of kinds) {
      const { id, token, view } = await create(over);
      expect(view.usageKind).toBe(kind);
      expect(await v1(token)).toEqual([200, undefined]);
      await alreadyRead(id, limit - 1);
      expect([kind, ...await v1(token)]).toEqual([kind, 200, undefined]);
      expect([kind, ...await v1(token)]).toEqual([kind, 429, 'PUBLIC_API_DAILY_READS']);
    }
  });

  it('aplicativo autorizado pela pessoa é sempre assistente: 20.000', async () => {
    const token = await identities.appToken(people.ana, A, ['contacts:read']);
    expect(await v1(token)).toEqual([200, undefined]);
    const [grant] = await rows('SELECT id::text AS id FROM public.oauth_grants WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1', A.companyId);
    await alreadyRead(String(grant!.id), 20_000);
    expect(await v1(token)).toEqual([429, 'PUBLIC_API_DAILY_READS']);
  });

  it('depois de criada, o tipo não muda: nem pela tela, nem no banco; a lista mostra', async () => {
    const { id } = await create({ usageKind: 'ia' });
    expect((await screen(people.ana, 'PATCH', `/${id}`, { usageKind: 'sistema' })).status).toBe(400);
    expect((await screen(people.ana, 'POST', '', { name: 'Outra SINTETICA', environment: 'production', permissions: ['contacts:read'], usageKind: 'outro' })).status).toBe(400);
    await expect(companyRows(direct, A, "UPDATE public.developer_api_keys SET usage_kind = 'sistema' WHERE id = $1", id)).rejects.toThrow('DEVELOPER_API_KEY_USAGE_KIND_FIXED');
    // Quem tem o segredo só muda junto com o segredo.
    await expect(companyRows(direct, A, 'UPDATE public.developer_api_keys SET secret_held_by = $2 WHERE id = $1', id, people.caio)).rejects.toThrow('DEVELOPER_API_KEY_SECRET_HOLDER_FIXED');
    expect((await screen(people.ana, 'POST', `/${id}/rotate`)).data.apiKey.usageKind).toBe('ia');
    const listed = (await screen(people.ana, 'GET', '')).data as unknown as Array<Record<string, unknown>>;
    expect(listed.find((item) => item.id === id)).toMatchObject({ usageKind: 'ia' });
    expect(JSON.stringify(listed)).not.toContain(people.ana);
  });

  /* ------------------------------------------------------------------------------------------------ chaves que já existiam */

  it('a volta devolve o estado anterior e a ida acerta as chaves antigas, sem parar nenhuma integração', async () => {
    const setup = `SELECT set_config('dz23.tenant_id', '${A.tenantId}', true), set_config('dz23.company_id', '${A.companyId}', true)`;
    const ids = { talks: randomUUID(), sells: randomUUID(), moved: randomUUID(), rotated: randomUUID() };
    const old = (id: string, createdBy: string, permissions: string[]) => admin.query(`INSERT INTO public.developer_api_keys (id, tenant_id, company_id, name, environment, prefix, masked_token, token_digest, permissions, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'Antiga SINTETICA', 'production', 'dz23_live_', 'dz23_live_x', $4, $5::jsonb, $6, $6, now(), now())`, [id, A.tenantId, A.companyId, id.replaceAll('-', '').repeat(2), JSON.stringify(permissions), createdBy]);
    const event = (id: string, actor: string, action: string, minute: number) => admin.query(`INSERT INTO public.developer_api_key_audit_events (id, tenant_id, company_id, api_key_id, actor_id, action, outcome, request_id, occurred_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'success', 'semente', now() + make_interval(mins => $6))`, [A.tenantId, A.companyId, id, actor, action, minute]);
    const read = async () => Object.fromEntries((await admin.query('SELECT id::text AS id, permissions FROM public.developer_api_keys WHERE id = ANY($1::uuid[])', [Object.values(ids)])).rows.map((row) => [row.id, row.permissions]));
    await admin.query('BEGIN');
    try {
      await admin.query(setup);
      // O tipo escolhido se perderia: com chave de sistema, a volta recusa. Aqui elas saem só dentro desta transação.
      await admin.query('SAVEPOINT com_sistema');
      await expect(admin.query(sqlOf(`down/${MIGRATION}`))).rejects.toThrow('DZ23_F7_CREDENCIAIS_DOWN_COM_DADOS');
      await admin.query('ROLLBACK TO SAVEPOINT com_sistema');
      await admin.query('ALTER TABLE public.developer_api_keys DISABLE TRIGGER trg_developer_api_keys_guard');
      await admin.query("UPDATE public.developer_api_keys SET usage_kind = 'ia' WHERE usage_kind = 'sistema'");
      await admin.query('ALTER TABLE public.developer_api_keys ENABLE TRIGGER trg_developer_api_keys_guard');
      await admin.query(sqlOf(`down/${MIGRATION}`));
      await admin.query(setup);
      await old(ids.talks, people.ana, ['modules:read', 'contacts:read']);
      await old(ids.sells, people.ana, ['contacts:read']);
      // Caio mudou as permissões depois: a chave ficou no nome dele, e o segredo, com Ana.
      await old(ids.moved, people.caio, ['contacts:read']);
      await old(ids.rotated, people.caio, ['contacts:read']);
      for (const id of Object.values(ids)) await event(id, people.ana, 'key.created', 0);
      await event(ids.rotated, people.caio, 'key.rotated', 1);
      const before = await read();
      await admin.query(sqlOf(MIGRATION));
      await admin.query(setup);
      const held = Object.fromEntries((await admin.query('SELECT id::text AS id, secret_held_by, usage_kind FROM public.developer_api_keys WHERE id = ANY($1::uuid[])', [Object.values(ids)])).rows.map((row) => [row.id, [row.secret_held_by, row.usage_kind]]));
      expect(held).toEqual({ [ids.talks]: [people.ana, 'ia'], [ids.sells]: [people.ana, 'ia'], [ids.moved]: [people.ana, 'ia'], [ids.rotated]: [people.caio, 'ia'] });
      expect(await read()).toEqual({ ...before, [ids.talks]: ['modules:read', 'contacts:read', 'sofia:message'] });
      await admin.query(sqlOf(`down/${MIGRATION}`));
      await admin.query(setup);
      expect(await read()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
