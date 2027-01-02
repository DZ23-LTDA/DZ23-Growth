import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { confirmPrivacyPurge } from './helpers/purge-confirmation.js';

/*
 * O texto antigo de conversa da equipe com a Sofia segue a guarda do registro excluído: prévia que só conta, 90 dias, processo aberto,
 * confirmação no banco, lotes e prova sem o texto. Tudo numa transação desfeita no fim, como dz23_migrator. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'TENANT_DATABASE_INTEGRATION_URL']);
const TEAM = '20261229000230_seg_conversa_da_equipe_com_a_sofia.sql';
const PENDING = '20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql';
const PROCESS = '20261229000250_seg_apagamento_aguarda_processo.sql';
const down = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/down/${name}`, import.meta.url), 'utf8');
const TEXT = 'SINTETICO texto da conversa';

describeWithDatabase('guarda do texto antigo de conversa da equipe', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const app = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
  let tenant: string;
  let company: string;
  let other: string;
  beforeAll(async () => { await Promise.all([admin.connect(), app.connect()]); });
  afterAll(async () => { await Promise.all([admin.end(), app.end()]); });
  afterEach(async () => { await admin.query('ROLLBACK'); });
  beforeEach(async () => {
    [tenant, company, other] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query('BEGIN');
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'T', 'active')", [tenant, `t-${tenant}`]);
    for (const id of [company, other]) await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'E', 'active')", [id, tenant, `e-${id}`]);
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenant, company]);
  });

  const keep = async (days: number, owner: string | null = company, source = 'sofia_human_queue', inTenant = tenant) => {
    const id = randomUUID();
    await admin.query(`INSERT INTO dz23_private.seg_team_chat_texts (source, source_id, tenant_id, company_id, texts, moved_at)
      VALUES ($1, $2, $3, $4, $5, now() - make_interval(days => $6))`, [source, id, inTenant, owner, { message_text: TEXT }, days]);
    return id;
  };
  const purge = async (mode: string, limit = 100) => {
    const { runId, businessDate, ...counts } = (await admin.query('SELECT dz23_private.privacy_purge_team_chat_texts($1, $2, $3, $4) AS counts', [tenant, company, mode, limit])).rows[0].counts;
    expect([typeof runId, typeof businessDate]).toEqual(['string', 'string']);
    return counts;
  };
  const left = async () => (await admin.query('SELECT source_id FROM dz23_private.seg_team_chat_texts WHERE tenant_id = $1', [tenant])).rows.map((row) => row.source_id as string).sort();
  const hold = async (owner: string) => (await admin.query(`INSERT INTO public.privacy_legal_holds (tenant_id, company_id, source, source_id, reason, created_by, updated_by)
    VALUES ($1, $2, 'fin_statement_import', $3, 'processo_judicial', 'd', 'd') RETURNING id`, [tenant, owner, randomUUID()])).rows[0].id as string;
  const refused = async (run: () => Promise<unknown>, code: string) => {
    await admin.query('SAVEPOINT antes');
    await expect(run()).rejects.toThrow(code);
    await admin.query('ROLLBACK TO SAVEPOINT antes');
  };

  it('a prévia conta só o vencido da empresa e não apaga nada', async () => {
    const ids = [await keep(200), await keep(91, company, 'workspace_records'), await keep(89), await keep(200, other)];
    expect(await purge('simular')).toEqual({ expired: 2, held: 0, eliminated: 0, remaining: 0 });
    expect(await left()).toEqual(ids.sort());
  });

  it('sem a confirmação guardada no banco nada sai', async () => {
    const id = await keep(200);
    await confirmPrivacyPurge(admin, false);
    await refused(() => purge('real'), 'PRIVACY_PURGE_NOT_CONFIRMED');
    expect(await left()).toEqual([id]);
  });

  it('confirmada, elimina em lotes o vencido da empresa e o que ficou sem empresa, com prova sem o texto', async () => {
    await confirmPrivacyPurge(admin, true);
    const gone = [await keep(300), await keep(250, null), await keep(200, randomUUID())];
    const stays = [await keep(10), await keep(300, other)].sort();
    expect(await purge('real', 2)).toEqual({ expired: 3, held: 0, eliminated: 2, remaining: 1 });
    expect(await purge('real', 2)).toEqual({ expired: 1, held: 0, eliminated: 1, remaining: 0 });
    expect(await purge('real', 2)).toEqual({ expired: 0, held: 0, eliminated: 0, remaining: 0 });
    expect(await left()).toEqual(stays);
    const { rows } = await admin.query("SELECT * FROM public.privacy_purge_events WHERE tenant_id = $1 AND source = 'team_chat_text'", [tenant]);
    expect(rows.map((row) => row.source_id).sort()).toEqual(gone.sort());
    expect(JSON.stringify(rows)).not.toContain(TEXT);
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
  });

  it('processo aberto segura; encerrado, sai. O que ficou sem empresa espera o processo de qualquer empresa do inquilino', async () => {
    await confirmPrivacyPurge(admin, true);
    const [own, orphan] = [await keep(200), await keep(200, null)];
    const mine = await hold(company);
    expect(await purge('real')).toEqual({ expired: 0, held: 2, eliminated: 0, remaining: 0 });
    await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'd' WHERE id = $1", [mine]);
    await hold(other);
    expect(await purge('real')).toEqual({ expired: 1, held: 1, eliminated: 1, remaining: 0 });
    expect(await left()).toEqual([orphan]);
    expect(own).not.toBe(orphan);
  });

  it('recusa outra empresa, modo e lote fora do combinado', async () => {
    const call = (...args: unknown[]) => () => admin.query('SELECT dz23_private.privacy_purge_team_chat_texts($1, $2, $3, $4)', args);
    await refused(call(tenant, other, 'real', 10), 'PRIVACY_PURGE_SCOPE_MISMATCH');
    await refused(call(randomUUID(), company, 'real', 10), 'PRIVACY_PURGE_SCOPE_MISMATCH');
    await refused(call(tenant, company, 'apagar', 10), 'PRIVACY_PURGE_MODE_INVALID');
    await refused(call(tenant, company, 'real', 501), 'PRIVACY_PURGE_LIMIT_INVALID');
  });

  it('a aplicação chama a função pela sua empresa, e não lê nem apaga a tabela', async () => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenant, company]);
      const { rows } = await app.query("SELECT dz23_private.privacy_purge_team_chat_texts($1, $2, 'simular', 10) AS counts", [tenant, company]);
      expect(rows[0].counts).toMatchObject({ expired: 0, eliminated: 0 });
      await expect(app.query('DELETE FROM dz23_private.seg_team_chat_texts')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.query('ROLLBACK');
    }
  });

  it('depois da eliminação, a volta que devolve os textos devolve só o que ainda está guardado', async () => {
    await admin.query('DELETE FROM public.privacy_erase_suspensions');
    await admin.query("DELETE FROM public.privacy_legal_hold_links WHERE kind = 'phone'");
    await confirmPrivacyPurge(admin, true);
    const [old, recent] = [randomUUID(), randomUUID()];
    for (const [id, days] of [[old, 200], [recent, 10]] as const) {
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'tasks', '{}')`, [id, tenant, company]);
      await admin.query(`INSERT INTO dz23_private.seg_team_chat_texts (source, source_id, tenant_id, company_id, texts, moved_at)
        VALUES ('workspace_records', $1, $2, $3, $4, now() - make_interval(days => $5))`, [id, tenant, company, { summary: TEXT }, days]);
    }
    expect(await purge('real')).toMatchObject({ eliminated: 1 });
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    await admin.query(down(PROCESS));
    await admin.query(down(PENDING));
    await admin.query(down(TEAM));
    const { rows } = await admin.query("SELECT id, data ->> 'summary' AS summary FROM public.workspace_records WHERE id = ANY ($1::uuid[])", [[old, recent]]);
    expect(Object.fromEntries(rows.map((row) => [row.id, row.summary]))).toEqual({ [old]: null, [recent]: TEXT });
  });
});
