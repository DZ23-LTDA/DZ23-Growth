import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ImportService, postgresImportBackend } from '../api/src/imports/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F2-E1 no Postgres real (migração 20261202001400_f2_importacoes.sql), banco descartável dz23_f2_e1,
 * como dz23_app:
 *   - privilégio mínimo (lê e insere; UPDATE só das colunas de estado; o original não muda; sem DELETE);
 *   - empresa B não lê nem grava lote/linha da A (RLS e FK composta);
 *   - prévia + gravação real em parties e catalog_items com import_batch_id, na transação do bloco;
 *     mesma chave não duplica, nem com envios simultâneos;
 *   - "atualizar" soma o papel na pessoa que já existe; desfazer faz a exclusão lógica;
 *   - falha da auditoria desfaz a prévia (nada gravado).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-e1-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));
const allow = { canUpdate: () => true, canRemove: () => true };

type PgError = { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };

describeWithDatabase('F2-E1: importação no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: ImportService<DatabaseTransaction>;
  const audited: AuditEvent[] = [];
  let failAudit = false;

  const context = (scope = scopeA, actorId = 'user-e1-dono'): ImportContext<DatabaseTransaction> => ({
    scope,
    actorId,
    audit: async (event, transaction) => {
      if (failAudit) throw new Error('trilha fora do ar');
      // A trilha grava na MESMA transação: aqui só confere que veio a transação do bloco.
      expect(transaction).toBeDefined();
      audited.push(event);
    },
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '12',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    service = new ImportService(postgresImportBackend(database));
    await cleanup();
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.data_import_rows WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_batches WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.party_addresses WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.party_contacts WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
  }

  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  it('o app roda como dz23_app: lê e insere, UPDATE só das colunas de estado, sem DELETE nem TRUNCATE; RLS forçado', async () => {
    const role = await app.query('SELECT current_user AS name');
    expect(role.rows[0].name).toBe('dz23_app');
    const privileges = await app.query(`
      SELECT
        has_table_privilege('public.data_import_batches', 'SELECT') AS batch_select,
        has_table_privilege('public.data_import_batches', 'INSERT') AS batch_insert,
        has_table_privilege('public.data_import_batches', 'DELETE') AS batch_delete,
        has_table_privilege('public.data_import_batches', 'TRUNCATE') AS batch_truncate,
        has_column_privilege('public.data_import_batches', 'status', 'UPDATE') AS batch_status,
        has_column_privilege('public.data_import_batches', 'file_sha256', 'UPDATE') AS batch_hash,
        has_column_privilege('public.data_import_rows', 'status', 'UPDATE') AS row_status,
        has_column_privilege('public.data_import_rows', 'raw', 'UPDATE') AS row_raw,
        has_table_privilege('public.data_import_rows', 'DELETE') AS row_delete
    `);
    expect(privileges.rows[0]).toEqual({
      batch_select: true, batch_insert: true, batch_delete: false, batch_truncate: false, batch_status: true, batch_hash: false,
      row_status: true, row_raw: false, row_delete: false,
    });
    const rls = await admin.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('data_import_batches', 'data_import_rows') ORDER BY relname`);
    expect(rls.rows.map((row) => [row.relname, row.relrowsecurity, row.relforcerowsecurity])).toEqual([
      ['data_import_batches', true, true], ['data_import_rows', true, true],
    ]);
  });

  it('prévia grava lote e linhas (sem tocar no destino); gravar cria as pessoas com o lote; mesma chave não duplica', async () => {
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    expect(preview.counts).toEqual({ total: 5, valid: 3, invalid: 1, duplicates: 1 });
    expect(preview.sampleErrors[0]).toContain('Linha 4, coluna CPF: CPF inválido');
    expect((await admin.query('SELECT count(*)::int AS n FROM public.parties WHERE tenant_id = $1', [tenantId])).rows[0].n).toBe(0);
    const stored = await admin.query('SELECT status, raw, normalized FROM public.data_import_rows WHERE batch_id = $1 ORDER BY row_number', [preview.batchId]);
    expect(stored.rows.map((row) => row.status)).toEqual(['valida', 'valida', 'invalida', 'valida', 'duplicada']);
    expect(stored.rows[0].raw).toEqual(['João da Silva Sintético', '27182800772', 'joao@exemplo.test', 'São José']);

    const first = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-pg-0001', ...allow });
    expect(first).toMatchObject({ status: 'concluida', created: 3, updated: 0, skipped: 1, replayed: false });
    const again = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-pg-0001', ...allow });
    expect(again).toMatchObject({ created: 3, replayed: true });
    const parties = await admin.query('SELECT name, roles, import_batch_id::text AS batch, owner_id FROM public.parties WHERE tenant_id = $1 AND company_id = $2 ORDER BY name', [tenantId, companyA]);
    expect(parties.rows).toHaveLength(3);
    expect(parties.rows.every((row) => row.batch === preview.batchId && row.owner_id === 'user-e1-dono')).toBe(true);
    const batch = await admin.query('SELECT status, created_count, commit_key FROM public.data_import_batches WHERE id = $1', [preview.batchId]);
    expect(batch.rows[0]).toEqual({ status: 'concluida', created_count: 3, commit_key: 'chave-e1-pg-0001' });
    expect(audited.filter((event) => event.recordId === preview.batchId).map((event) => event.action)).toEqual(['import.preview', 'import.commit']);

    const undo = await service.undo(context(), preview.batchId, allow);
    expect(undo).toMatchObject({ removed: 3, kept: 0 });
    const alive = await admin.query('SELECT count(*)::int AS n FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND deleted_at IS NULL', [tenantId, companyA]);
    expect(alive.rows[0].n).toBe(0);
    expect((await service.get(scopeA, preview.batchId)).status).toBe('desfeita');
  });

  it('envios simultâneos com a mesma chave: um lote só; "atualizar" soma o papel de quem já existe', async () => {
    await admin.query(
      `INSERT INTO public.parties (tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, 'pf', ARRAY['supplier'], 'Ana Antiga', 'cpf', '27182800853', 'outro', 'outro', 'outro')`, [tenantId, companyA],
    );
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    expect(preview.counts).toEqual({ total: 5, valid: 2, invalid: 1, duplicates: 2 });
    const results = await Promise.allSettled([1, 2, 3].map(() => service.commit(context(), preview.batchId, { duplicateMode: 'atualizar', idempotencyKey: 'chave-e1-pg-corrida', ...allow })));
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'IMPORT_IN_PROGRESS' });
    }
    const final = await service.commit(context(), preview.batchId, { duplicateMode: 'atualizar', idempotencyKey: 'chave-e1-pg-corrida', ...allow });
    expect(final).toMatchObject({ created: 2, updated: 1, skipped: 1, replayed: true });
    const ana = await admin.query(`SELECT name, roles, owner_id, email FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND document_value = '27182800853' AND deleted_at IS NULL`, [tenantId, companyA]);
    expect(ana.rows).toEqual([{ name: 'Ana Sintética', roles: ['customer', 'supplier'], owner_id: 'outro', email: 'ana@exemplo.test' }]);
    const created = await admin.query('SELECT count(*)::int AS n FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND import_batch_id = $3', [tenantId, companyA, preview.batchId]);
    expect(created.rows[0].n).toBe(2);
  });

  it('produtos do XLSX entram no catálogo com o lote, preço em numeric(14,2) e NCM só dígitos', async () => {
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.xlsx', content: fixture('produtos-dz23.xlsx') });
    expect(preview.counts).toEqual({ total: 3, valid: 2, invalid: 1, duplicates: 0 });
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-pg-produtos', ...allow });
    const items = await admin.query('SELECT sku, type, sale_price::text AS price, ncm, import_batch_id::text AS batch FROM public.catalog_items WHERE tenant_id = $1 AND company_id = $2 ORDER BY sku', [tenantId, companyA]);
    expect(items.rows).toEqual([
      { sku: 'POM-01', type: 'produto', price: '45.50', ncm: '33059000', batch: preview.batchId },
      { sku: 'SHAMP-300', type: 'produto', price: '39.90', ncm: '33051000', batch: preview.batchId },
    ]);
  });

  it('empresa B não lê nem grava lote/linha da A (RLS e FK composta)', async () => {
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    await expect(service.get(scopeB, preview.batchId)).rejects.toMatchObject({ code: 'IMPORT_BATCH_NOT_FOUND' });
    expect((await service.rows(scopeA, preview.batchId, { page: 1, pageSize: 10 })).total).toBe(5);
    const seen = await asApp(scopeB, async () => (await app.query('SELECT count(*)::int AS n FROM public.data_import_rows WHERE batch_id = $1', [preview.batchId])).rows[0].n);
    expect(seen).toBe(0);
    const updated = await asApp(scopeB, async () => (await app.query("UPDATE public.data_import_batches SET status = 'desfeita' WHERE id = $1", [preview.batchId])).rowCount);
    expect(updated).toBe(0);
    const crossed = await asApp(scopeB, async () => {
      try {
        await app.query(
          `INSERT INTO public.data_import_rows (tenant_id, company_id, batch_id, row_number, status, created_by) VALUES ($1, $2, $3, 99, 'valida', 'x')`,
          [tenantId, companyB, preview.batchId],
        );
        return 'gravou';
      } catch (error) {
        return (error as PgError).code ?? (error as PgError).cause?.code;
      }
    });
    expect(crossed).toBe('23503');
    const wrongScope = await asApp(scopeB, async () => {
      try {
        await app.query(`INSERT INTO public.data_import_batches (tenant_id, company_id, target, source, file_name, file_sha256, created_by)
          VALUES ($1, $2, 'clientes', 'dz23', 'x.csv', repeat('a', 64), 'x')`, [tenantId, companyA]);
        return 'gravou';
      } catch (error) {
        return (error as PgError).code ?? (error as PgError).cause?.code;
      }
    });
    expect(wrongScope).toBe('42501');
  });

  it('CHECKs: estado fora da lista, hash inválido e id de registro em linha que não foi gravada são recusados', async () => {
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const attempt = async (statement: string, values: unknown[]) => asApp(scopeA, async () => {
      try {
        await app.query(statement, values);
        return 'gravou';
      } catch (error) {
        return (error as PgError).constraint ?? (error as PgError).cause?.constraint ?? (error as PgError).code;
      }
    });
    expect(await attempt("UPDATE public.data_import_batches SET status = 'apagada' WHERE id = $1", [preview.batchId])).toBe('data_import_batches_status_check');
    expect(await attempt(`INSERT INTO public.data_import_batches (tenant_id, company_id, target, source, file_name, file_sha256, created_by)
      VALUES ($1, $2, 'clientes', 'dz23', 'x.csv', 'nao-e-hash', 'x')`, [tenantId, companyA])).toBe('data_import_batches_sha256_check');
    expect(await attempt(`UPDATE public.data_import_rows SET record_id = gen_random_uuid() WHERE batch_id = $1 AND row_number = 2`, [preview.batchId])).toBe('data_import_rows_record_check');
    expect(await attempt(`UPDATE public.data_import_rows SET raw = '[]'::jsonb WHERE batch_id = $1`, [preview.batchId])).toBe('42501');
  });

  it('falha da auditoria desfaz a prévia: nenhum lote nem linha gravados', async () => {
    const before = (await admin.query('SELECT count(*)::int AS n FROM public.data_import_batches WHERE tenant_id = $1', [tenantId])).rows[0].n;
    failAudit = true;
    try {
      await expect(service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') })).rejects.toThrow('trilha fora do ar');
    } finally {
      failAudit = false;
    }
    expect((await admin.query('SELECT count(*)::int AS n FROM public.data_import_batches WHERE tenant_id = $1', [tenantId])).rows[0].n).toBe(before);
  });
});
