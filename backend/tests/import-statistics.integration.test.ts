import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  IMPORT_STATISTICS_CHANNEL, IMPORT_STATISTICS_TABLES, IMPORT_TARGETS, ImportService, analyzeImportTables, postgresImportBackend, staleImportTables,
} from '../api/src/imports/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * FECHO-W7 no Postgres real: a API (dz23_app) NÃO pode atualizar a estatística (e continua sem poder: nenhum privilégio novo);
 * o fim da importação avisa pelo canal do banco e a rotina, com o papel dono das tabelas, atualiza só as tabelas tocadas.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-estat-${randomUUID()}`;
const scope = { tenantId, companyId: `empresa-${randomUUID()}` };
const content = readFileSync(new URL('./fixtures/imports/windows-1252.csv', import.meta.url));

describeWithDatabase('FECHO-W7: estatística do banco depois da importação', () => {
  const owner = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;

  const analyzedAt = async (table: string) => {
    await owner.query('SELECT pg_catalog.pg_stat_force_next_flush()');
    const result = await owner.query<{ at: string | null }>("SELECT last_analyze::text AS at FROM pg_catalog.pg_stat_user_tables WHERE schemaname = 'public' AND relname = $1", [table]);
    return result.rows[0]?.at ?? null;
  };

  beforeAll(async () => {
    await owner.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
  });

  afterAll(async () => {
    for (const table of ['data_import_rows', 'data_import_batches', 'party_addresses', 'party_contacts', 'parties']) {
      await owner.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await owner.end();
  });

  it('o papel da API não pode atualizar a estatística: o banco só avisa e pula, e a rotina se recusa a rodar com ele', async () => {
    const allowed = await app.query("SELECT current_user::text AS papel, has_table_privilege('public.parties', 'MAINTAIN') AS pode");
    expect(allowed.rows[0]).toEqual({ papel: 'dz23_app', pode: false });
    const before = await analyzedAt('parties');
    const notices: string[] = [];
    app.on('notice', (notice) => notices.push(notice.message ?? ''));
    await app.query('ANALYZE public.parties');
    expect(notices.join('\n')).toMatch(/permission denied to analyze "parties"/u);
    expect(await analyzedAt('parties')).toBe(before);
    await expect(analyzeImportTables(app, ['parties'])).rejects.toMatchObject({ code: 'IMPORT_STATISTICS_ROLE' });
  });

  it('gravar a importação avisa pelo canal, sem dado de cliente, e a rotina atualiza as tabelas tocadas', async () => {
    const received: Array<{ channel: string; payload: string | undefined }> = [];
    owner.on('notification', (message) => received.push({ channel: message.channel, payload: message.payload }));
    await owner.query(`LISTEN ${IMPORT_STATISTICS_CHANNEL}`);
    const service = new ImportService(postgresImportBackend(database));
    const context: ImportContext<DatabaseTransaction> = { scope, actorId: 'dono-SINTETICO', audit: async () => undefined };
    const preview = await service.preview(context, { target: 'clientes', fileName: 'w.csv', content });
    expect(await service.commit(context, preview.batchId, { duplicateMode: 'pular', idempotencyKey: `estat-${randomUUID()}`, canUpdate: () => true }))
      .toMatchObject({ status: 'concluida', created: 3 });
    await expect.poll(async () => { await owner.query('SELECT 1'); return received; }).toContainEqual({ channel: IMPORT_STATISTICS_CHANNEL, payload: 'clientes' });
    // O canal é do banco inteiro (outra suíte pode importar ao mesmo tempo): todo aviso é só o nome de um destino, nada mais.
    expect(received.filter((message) => !IMPORT_TARGETS.some((target) => target === message.payload))).toEqual([]);
    await owner.query(`UNLISTEN ${IMPORT_STATISTICS_CHANNEL}`);

    const before = await analyzedAt('parties');
    await analyzeImportTables(owner, IMPORT_STATISTICS_TABLES.clientes);
    const after = await analyzedAt('parties');
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it('a varredura acha só tabela de importação com muita linha mexida desde a última estatística', async () => {
    await analyzeImportTables(owner, IMPORT_STATISTICS_TABLES.clientes);
    await owner.query('SELECT pg_catalog.pg_stat_force_next_flush()');
    expect(await staleImportTables(owner, 1)).not.toContain('parties');
    await owner.query(`INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      SELECT $1, $2, 'pf', ARRAY['customer'], 'Cliente SINTETICO ' || n, 'dono', 'dono', 'dono' FROM generate_series(1, 600) AS n`, [scope.tenantId, scope.companyId]);
    await owner.query('SELECT pg_catalog.pg_stat_force_next_flush()');
    await expect.poll(() => staleImportTables(owner, 500)).toContain('parties');
    const known = new Set(Object.values(IMPORT_STATISTICS_TABLES).flat());
    expect((await staleImportTables(owner, 0)).filter((table) => !known.has(table))).toEqual([]);
  });
});
