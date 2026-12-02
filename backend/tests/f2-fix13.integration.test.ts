import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

/*
 * F2-FIX13 no Postgres real (dz23_f2_fix13), como dz23_app:
 *   - item 4: apagar de vez (DELETE) a cópia antiga dos recursos movidos (contacts, deals, pos-quotes…)
 *     é recusado (WORKSPACE_RESOURCE_MOVED, 42501); recurso que não mudou (tarefas) continua apagável;
 *     o migrador (manutenção, limpeza do teste) passa. A limpeza da LGPD (UPDATE pela função do dono)
 *     segue em privacy-legacy-records.integration.test.ts;
 *   - item 5: toda função SECURITY DEFINER dos esquemas do app tem dono dz23_migrator;
 *   - item 1: documento de venda travado só aceita trocar as observações fiscais com a chave local da
 *     anonimização E pessoa já anonimizada (o resto do guarda continua).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix13-${randomUUID()}`;
const companyA = `empresa-fix13-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const MOVED = ['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'];
const PARTY = randomUUID();
const ITEM = randomUUID();
const SALE = randomUUID();

describeWithDatabase('F2-FIX13: legado sem DELETE, donos das funções e observação fiscal na anonimização (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await cleanup();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente Fix13', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço', $4, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-FIX13-${randomUUID()}`]);
    // Venda confirmada (travada): cabeçalho, linha e parcela na mesma transação (o gatilho adiado confere).
    await admin.query('BEGIN');
    await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, fiscal_notes, owner_id)
      VALUES ($1, $2, $3, 'venda', 1, 'confirmada', $4, '2026-11-01', 100, 100, 'CPF da Cliente Fix13', 'dono')`, [SALE, tenantId, companyA, PARTY]);
    await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total)
      VALUES ($1, $2, $3, 1, $4, 'Serviço', 1, 100, 100)`, [tenantId, companyA, SALE, ITEM]);
    await admin.query('COMMIT');
  });

  afterAll(async () => {
    // F2-FIX17: falha da limpeza aparece (a suíte falha); a conexão fecha de qualquer jeito.
    try {
      await cleanup();
    } finally {
      try {
        await database?.shutdown();
      } finally {
        await admin.end();
      }
    }
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    // F2-FIX17: a venda confirmada é travada (SALE_LOCKED até para o dono); a limpeza engolia esse erro e
    // deixava a venda no banco. Agora usa o ajudante comum (desliga os gatilhos só na própria transação).
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const table of ['catalog_items', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    }
  }

  async function failure(work: Promise<unknown>): Promise<string> {
    try {
      await work;
      return 'ok';
    } catch (error) {
      const parts: string[] = [];
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const { code, message } = current as { code?: unknown; message?: unknown };
        if (typeof code === 'string') parts.push(code);
        if (typeof message === 'string') parts.push(message);
        current = (current as { cause?: unknown }).cause;
      }
      return parts.join(' | ');
    }
  }

  it('item 4: o app não apaga de vez a cópia antiga dos recursos movidos (42501 WORKSPACE_RESOURCE_MOVED); tarefa continua apagável; o migrador passa', async () => {
    const ids: Record<string, string> = {};
    for (const resource of [...MOVED, 'tasks']) {
      ids[resource] = randomUUID();
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, '{"name":"Legado"}'::jsonb, 'dono', 'dono')`,
        [ids[resource], tenantId, companyA, resource]);
    }
    for (const resource of MOVED) {
      const outcome = await failure(database.withTenantScope(scopeA, (tx) => tx.execute(sql`DELETE FROM public.workspace_records WHERE id = ${ids[resource]}::uuid`)));
      expect(outcome, resource).toMatch(/42501/u);
      expect(outcome, resource).toMatch(/WORKSPACE_RESOURCE_MOVED/u);
    }
    expect((await admin.query('SELECT count(*)::int AS n FROM public.workspace_records WHERE id = ANY ($1::uuid[])', [MOVED.map((resource) => ids[resource])])).rows[0]).toEqual({ n: MOVED.length });
    // Recurso que não saiu (tarefas): o app apaga como antes.
    expect(await failure(database.withTenantScope(scopeA, (tx) => tx.execute(sql`DELETE FROM public.workspace_records WHERE id = ${ids.tasks}::uuid`)))).toBe('ok');
    // O migrador (manutenção/reversão) apaga.
    await admin.query('DELETE FROM public.workspace_records WHERE id = $1', [ids.contacts]);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.workspace_records WHERE id = $1', [ids.contacts])).rows[0]).toEqual({ n: 0 });
  });

  it('item 5: toda função SECURITY DEFINER dos esquemas do app tem dono dz23_migrator', async () => {
    const { rows } = await admin.query<{ fn: string; owner: string }>(`
      SELECT n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')' AS fn,
             pg_catalog.pg_get_userbyid(p.proowner) AS owner
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
       ORDER BY 1`);
    expect(rows.length).toBeGreaterThan(15);
    expect(rows.filter((row) => row.owner !== 'dz23_migrator')).toEqual([]);
  });

  it('item 1: venda travada — observação fiscal só muda com a chave da anonimização E pessoa anonimizada; o resto do guarda continua', async () => {
    const update = (withKey: boolean, set: ReturnType<typeof sql>) => failure(database.withTenantScope(scopeA, async (tx) => {
      if (withKey) await tx.execute(sql`SELECT pg_catalog.set_config('dz23.privacy_sales_redaction', 'on', true)`);
      await tx.execute(sql`UPDATE public.sales_documents SET ${set} WHERE id = ${SALE}::uuid`);
    }));
    // Pessoa NÃO anonimizada: nem com a chave.
    expect(await update(false, sql`fiscal_notes = 'trocado'`)).toMatch(/SALE_LOCKED/u);
    expect(await update(true, sql`fiscal_notes = 'trocado'`)).toMatch(/SALE_LOCKED/u);
    await admin.query('UPDATE public.parties SET anonymized_at = now() WHERE id = $1', [PARTY]);
    // Anonimizada, sem a chave: recusa; com a chave: passa.
    expect(await update(false, sql`fiscal_notes = 'trocado'`)).toMatch(/SALE_LOCKED/u);
    expect(await update(true, sql`fiscal_notes = 'CPF documento guardado no registro de guarda'`)).toBe('ok');
    expect((await admin.query('SELECT fiscal_notes FROM public.sales_documents WHERE id = $1', [SALE])).rows[0]).toEqual({ fiscal_notes: 'CPF documento guardado no registro de guarda' });
    // Com a chave, outra coluna travada continua recusada (natureza da operação, data).
    expect(await update(true, sql`fiscal_operation_nature = 'outra'`)).toMatch(/SALE_LOCKED/u);
    expect(await update(true, sql`fiscal_notes = 'x', issue_date = '2026-11-02'`)).toMatch(/SALE_LOCKED/u);
  });
});
