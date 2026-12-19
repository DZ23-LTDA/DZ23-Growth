import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ImportService, postgresImportBackend } from '../api/src/imports/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F2-FIX17 no Postgres real (banco descartável dz23_f2_fix17, como dz23_app com RLS):
 *   item 2  pos_sale_sales_sync — a pendência da empresa A não aponta para venda da B (FK composta, vale
 *           até para o migrador); quem só tem a unidade U1 não lê, não cria e não atualiza pendência
 *           de venda da U2 (mesma regra de pos_sales_scope); quem tem as duas vê as duas.
 *   item 8  pessoa só com título do Financeiro (a receber ou a pagar) está em uso: a lista da API
 *           (isReferenced) e o guarda do banco (exclusão lógica pelo app) recusam. F3-C4: o título é o do
 *           RAZÃO (fin_documents.party_id; migração 001480); o registro antigo do JSON não conta mais.
 *           Desfazer importação confere dentro da transação: o que tem título fica (EM_USO).
 *           Catálogo: isReferenced com a transação trava o item e confere nela.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix17-${randomUUID()}`;
const companyA = `empresa-a-${randomUUID()}`;
const companyB = `empresa-b-${randomUUID()}`;
const scopeA = { tenantId, companyId: companyA };
const U1 = randomUUID();
const U2 = randomUUID();
const SALE_U1 = randomUUID();
const SALE_U2 = randomUUID();
const SALE_B = randomUUID();
const actor = 'user-fix17';

type PgFailure = { code?: string; message?: string; constraint?: string; cause?: PgFailure };

describeWithDatabase('F2-FIX17: pendência do PDV por empresa e unidade; pessoa com título do Financeiro em uso', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  async function failure(work: Promise<unknown>): Promise<PgFailure> {
    try {
      await work;
    } catch (error) {
      let current = error as PgFailure | undefined;
      for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
        current = current.cause;
      }
      return { message: (error as Error).message };
    }
    throw new Error('esperava erro');
  }

  /** Migrador com a sessão da empresa (pos_sales tem RLS forçado, vale até para o dono). */
  async function asMigrator(companyId: string, units: string[], work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await admin.query(`SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)`,
        [tenantId, companyId, units.join(',')]);
      await work();
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  /**
   * F3-C4: título do Financeiro no RAZÃO para a pessoa (a receber ou a pagar): documento, rateio e parcela,
   * gravados pelo migrador (este inquilino de teste não tem linha em companies para os padrões do financeiro).
   */
  async function ledgerTitle(partyId: string, direction: 'receber' | 'pagar', amountCents: number): Promise<void> {
    const category = randomUUID();
    const document = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [category, tenantId, companyA, `Categoria FIX17 ${category.slice(0, 8)}`, direction === 'pagar' ? 'despesa' : 'receita',
          direction === 'pagar' ? 'despesas_operacionais' : 'receita_bruta', actor]);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, $4, $5, 'Título manual', '2027-03-01', 'manual', $6, 1, $7, $7)`, [document, tenantId, companyA, direction, partyId, amountCents, actor]);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, $5, $6)`,
        [tenantId, companyA, document, category, amountCents, actor]);
      await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by)
        VALUES ($1, $2, $3, $4, 1, '2027-03-10', $5, $6, $6)`, [randomUUID(), tenantId, companyA, document, amountCents, actor]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  /**
   * F5-L1 (antigo → novo): o turno entrava sem terminal (o gatilho da D1 o ligava ao "Caixa 1") e o dinheiro em reais; desde o
   * corte, terminal_id é NOT NULL e o dinheiro é gravado em centavos inteiros. A preparação cria um terminal SINTETICO da empresa
   * (sem unidade, como o turno) por venda; a garantia do teste (pendência por empresa e unidade) é a mesma.
   */
  async function sale(companyId: string, id: string, unit: string | null): Promise<void> {
    await asMigrator(companyId, [U1, U2], async () => {
      const register = randomUUID();
      const terminal = randomUUID();
      await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by)
        VALUES ($1, $2, $3, 'Caixa SINTETICO FIX17', $4, $5, $5)`, [terminal, tenantId, companyId, `FIX17-${terminal.slice(0, 8).toUpperCase()}`, actor]);
      await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount_cents, opened_at)
        VALUES ($1, $2, $3, $4, 'Operador FIX17', 'fechado', 0, now())`, [register, tenantId, companyId, terminal]);
      await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, discount_cents, subtotal_cents, total_cents, status, business_unit_id)
        VALUES ($1, $2, $3, $4, 0, 1000, 1000, 'concluida', $5)`, [id, tenantId, companyId, register, unit]);
    });
  }

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.pos_sale_sales_sync WHERE tenant_id = $1', [tenantId]);
    for (const companyId of [companyA, companyB]) {
      await asMigrator(companyId, [U1, U2], async () => {
        await admin.query('DELETE FROM public.pos_sales WHERE tenant_id = $1', [tenantId]);
        await admin.query('DELETE FROM public.pos_cash_registers WHERE tenant_id = $1', [tenantId]);
        await admin.query('DELETE FROM public.pos_terminals WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId]);
      });
    }
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_rows WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.data_import_batches WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.party_addresses WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.party_contacts WHERE tenant_id = $1', [tenantId]);
    // F3-C4: os títulos do razão do teste (só inserção): só a limpeza, como dono, desliga os gatilhos na transação.
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      const tables = ['fin_installments', 'fin_allocations', 'fin_documents', 'fin_categories'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    await cleanup();
    await sale(companyA, SALE_U1, U1);
    await sale(companyA, SALE_U2, U2);
    await sale(companyB, SALE_B, null);
  });

  afterAll(async () => {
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

  const insertSync = (saleId: string, unit: string | null, action = 'espelhar') => sql`
    INSERT INTO public.pos_sale_sales_sync (tenant_id, company_id, business_unit_id, sale_id, action, created_by, updated_by)
    VALUES (${tenantId}, ${companyA}, ${unit}::uuid, ${saleId}::uuid, ${action}, ${actor}, ${actor})`;

  it('item 2: pendência da empresa A não aponta para venda da B — FK composta, nem o migrador passa', async () => {
    const asOwner = await failure(admin.query(`INSERT INTO public.pos_sale_sales_sync (tenant_id, company_id, sale_id, action) VALUES ($1, $2, $3, 'espelhar')`,
      [tenantId, companyA, SALE_B]));
    expect(asOwner).toMatchObject({ code: '23503', constraint: 'pos_sale_sales_sync_sale_fkey' });
    const asApp = await failure(database.withTenantScope({ ...scopeA, businessUnitIds: [U1, U2] }, (tx) => tx.execute(insertSync(SALE_B, null))));
    expect(['23503', '42501']).toContain(asApp.code);
  });

  it('item 2: só com a unidade U1 — não lê, não cria e não atualiza pendência da venda da U2; com as duas vê as duas', async () => {
    await admin.query(`INSERT INTO public.pos_sale_sales_sync (tenant_id, company_id, business_unit_id, sale_id, action) VALUES ($1, $2, $3, $4, 'espelhar'), ($1, $2, $5, $6, 'espelhar')`,
      [tenantId, companyA, U1, SALE_U1, U2, SALE_U2]);
    const onlyU1 = { ...scopeA, businessUnitIds: [U1] };
    const read = await database.withTenantScope(onlyU1, (tx) => tx.execute(sql`SELECT sale_id::text AS sale_id FROM public.pos_sale_sales_sync ORDER BY sale_id`));
    expect(read.rows).toEqual([{ sale_id: SALE_U1 }]);
    // Criar para a venda da U2 — com a unidade certa ou fingindo a U1 — é recusado pelo RLS.
    expect(await failure(database.withTenantScope(onlyU1, (tx) => tx.execute(insertSync(SALE_U2, U2, 'cancelar'))))).toMatchObject({ code: '42501' });
    expect(await failure(database.withTenantScope(onlyU1, (tx) => tx.execute(insertSync(SALE_U2, U1, 'cancelar'))))).toMatchObject({ code: '42501' });
    // Sem unidade na pendência, mas a venda é da U2: também não (a venda precisa estar visível).
    expect(await failure(database.withTenantScope(onlyU1, (tx) => tx.execute(insertSync(SALE_U2, null, 'cancelar'))))).toMatchObject({ code: '42501' });
    // Atualizar a da U2: nenhuma linha.
    const updated = await database.withTenantScope(onlyU1, (tx) => tx.execute(sql`
      UPDATE public.pos_sale_sales_sync SET attempts = attempts + 1 WHERE sale_id = ${SALE_U2}::uuid`));
    expect(updated.rowCount).toBe(0);
    // A própria unidade continua funcionando: cria e atualiza.
    await database.withTenantScope(onlyU1, (tx) => tx.execute(insertSync(SALE_U1, U1, 'cancelar')));
    const own = await database.withTenantScope(onlyU1, (tx) => tx.execute(sql`
      UPDATE public.pos_sale_sales_sync SET attempts = attempts + 1 WHERE sale_id = ${SALE_U1}::uuid`));
    expect(own.rowCount).toBe(2);
    // Mesmo com as duas unidades: pendência da venda da U2 marcada como U1 é recusada (a unidade da venda manda).
    expect(await failure(database.withTenantScope({ ...scopeA, businessUnitIds: [U1, U2] }, (tx) => tx.execute(insertSync(SALE_U2, U1, 'cancelar')))))
      .toMatchObject({ code: '42501' });
    const both = await database.withTenantScope({ ...scopeA, businessUnitIds: [U1, U2] }, (tx) => tx.execute(sql`
      SELECT DISTINCT sale_id::text AS sale_id FROM public.pos_sale_sales_sync ORDER BY sale_id`));
    expect(both.rows.map((row) => (row as { sale_id: string }).sale_id).sort()).toEqual([SALE_U1, SALE_U2].sort());
  });

  it('item 8: pessoa só com título do Financeiro (a pagar) está em uso — API e guarda do banco; F3-C4: o título é o do razão', async () => {
    const parties = new DrizzlePartiesRepository(database);
    const person = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], 'Fornecedor FIX17', $4, $4, $4)`, [person, tenantId, companyA, actor]);
    await ledgerTitle(person, 'pagar', 5_000);

    expect(await parties.isReferenced(scopeA, person)).toBe(true);
    expect(await database.withTenantScope(scopeA, (tx) => parties.isReferenced(scopeA, person, tx))).toBe(true);
    // Empresa B não vê o título da A.
    expect(await parties.isReferenced({ tenantId, companyId: companyB }, person)).toBe(false);
    // Guarda do banco (o app indo direto, sem a conferência da API).
    const direct = await failure(database.withTenantScope(scopeA, (tx) => tx.execute(sql`
      UPDATE public.parties SET deleted_at = now() WHERE tenant_id = ${tenantId} AND company_id = ${companyA} AND id = ${person}::uuid`)));
    expect(direct).toMatchObject({ code: '23503', message: 'PARTY_IN_USE' });
    await expect(database.withTenantScope(scopeA, (tx) => parties.softDelete(tx, scopeA, person, actor))).rejects.toMatchObject({ code: 'PARTY_IN_USE' });

    // F3-C4: o registro ANTIGO do financeiro (JSON) não prende mais a pessoa (o válido foi copiado para o razão).
    const legacyOnly = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], 'Fornecedor só do JSON', $4, $4, $4)`, [legacyOnly, tenantId, companyA, actor]);
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`,
    [randomUUID(), tenantId, companyA, JSON.stringify({ direction: 'pagar', partyId: legacyOnly, amount: 50, description: 'Título antigo' }), actor]);
    expect(await parties.isReferenced(scopeA, legacyOnly)).toBe(false);
    await database.withTenantScope(scopeA, (tx) => parties.softDelete(tx, scopeA, legacyOnly, actor));
    expect((await admin.query('SELECT deleted_at IS NOT NULL AS gone FROM public.parties WHERE id = $1', [legacyOnly])).rows[0]).toEqual({ gone: true });
  });

  it('item 8: desfazer importação confere dentro da transação — a pessoa com título do Financeiro fica (EM_USO)', async () => {
    const service = new ImportService(postgresImportBackend(database));
    const context = (): ImportContext<DatabaseTransaction> => ({ scope: scopeA, actorId: actor, audit: async () => undefined });
    const csv = 'Nome;CPF\nAna Sintética FIX17;111.444.777-35\nBia Sintética FIX17;529.982.247-25\n';
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'fix17.csv', content: Buffer.from(csv) });
    expect(preview.counts.valid).toBe(2);
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: `fix17-${randomUUID()}`, canUpdate: () => true });
    const created = (await service.rows(scopeA, preview.batchId, { status: 'criada', page: 1, pageSize: 50 })).items;
    expect(created).toHaveLength(2);
    const kept = created[1]!.recordId!;
    // F3-C4: título a receber no razão.
    await ledgerTitle(kept, 'receber', 8_000);

    const undo = await service.undo(context(), preview.batchId, { canRemove: () => true });
    expect(undo).toMatchObject({ removed: 1, kept: 1 });
    expect(undo.keptReasons).toEqual([expect.objectContaining({ recordId: kept, reason: 'EM_USO' })]);
    const alive = await admin.query('SELECT id::text AS id FROM public.parties WHERE tenant_id = $1 AND deleted_at IS NULL AND import_batch_id = $2', [tenantId, preview.batchId]);
    expect(alive.rows).toEqual([{ id: kept }]);
  });

  it('item 8: catálogo — isReferenced com a transação trava o item vivo e confere nela', async () => {
    const catalog = new DrizzleCatalogRepository(database);
    const item = await database.withTenantScope(scopeA, (tx) => catalog.create(tx, scopeA, {
      type: 'produto', format: 'simples', name: 'Produto FIX17', sku: `FIX17-${randomUUID().slice(0, 8)}`, unit: 'UN', salePriceCents: 1000, fiscal: {},
    }, actor));
    const locked = await database.withTenantScope(scopeA, async (tx) => {
      const inUse = await catalog.isReferenced(scopeA, item.id, tx);
      const lock = await tx.execute(sql`
        SELECT l.mode FROM pg_catalog.pg_locks l
         WHERE l.pid = pg_catalog.pg_backend_pid() AND l.relation = 'public.catalog_items'::pg_catalog.regclass AND l.mode = 'RowShareLock'`);
      return { inUse, lock: lock.rows.length };
    });
    expect(locked).toEqual({ inUse: false, lock: 1 });
    expect(await database.withTenantScope(scopeA, (tx) => catalog.isReferenced(scopeA, randomUUID(), tx))).toBe(false);
  });
});
