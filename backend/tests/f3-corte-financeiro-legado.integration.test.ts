import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleContractsRepository } from '../api/src/recurring-contracts/contracts.repository.js';
import { ContractError } from '../api/src/recurring-contracts/contracts.types.js';
import { translateContractError } from '../api/src/recurring-contracts/contracts.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ContractInput } from '../api/src/recurring-contracts/contracts.types.js';

/*
 * F3-C5 no Postgres real (migração 20261203001900_f3_corte_financeiro_legado.sql), banco descartável dz23_f3_c5:
 *   - o banco recusa INSERT, UPDATE e DELETE do financeiro antigo como dz23_app (WORKSPACE_RESOURCE_MOVED, 42501),
 *     inclusive trocar o recurso de/para um antigo; o migrador passa (marca __migratedTo); a remoção lógica de
 *     linha de demonstração continua; tarefas não mudam;
 *   - a última sincronização (C3) é idempotente: rodar de novo não traz nada novo nem muda as contagens;
 *   - venda e contrato só aceitam categoria, centro e conta do razão DA MESMA EMPRESA (FK composta, uuid);
 *   - vínculo novo sem parcela do razão é recusado;
 *   - down → dados com referência que não serve (texto qualquer, uuid que não existe, conta de outra empresa) e
 *     vínculo antigo sem parcela → up: a referência fica nula e vai ao relatório (com o valor antigo), a trilha
 *     ganha finance.legacy.cut, a obrigatoriedade do vínculo fica NOT VALID; o down recusa enquanto houver o
 *     relatório; sem relatório, o down devolve as restrições EXATAS e o up reaplica.
 * Tudo que muda o esquema roda numa transação desfeita no fim (o banco fica como estava).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261203001900_f3_corte_financeiro_legado.sql';
const UP = readFileSync(new URL(NAME, scripts), 'utf8');
const DOWN = readFileSync(new URL(`down/${NAME}`, scripts), 'utf8');

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();

type PgError = { code?: string; message?: string; constraint?: string; detail?: string };

describeWithDatabase('F3-C5: corte do financeiro antigo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-C5', 'active')", [tenantId, `tenant-f3c5-${tenantId}`]);
    for (const [company, party] of [[companyA, PARTY_A], [companyB, PARTY_B]] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-C5', 'active')", [company, tenantId, `company-f3c5-${company}`]);
      await admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [tenantId, company]);
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente F3-C5', 'dono', 'dono', 'dono')`, [party, tenantId, company],
      );
    }
  }, 120_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_dunning_policies', 'fin_dre_layouts', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do dz23_app no escopo da empresa, desfeita no fim. */
  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  /** Transação do migrador, desfeita no fim (mudança de esquema inclusive). */
  async function asMigratorRolledBack<T>(work: () => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      return await work();
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
  }

  /** Comando que pode falhar dentro da transação do migrador (volta ao ponto de salvamento). */
  async function attempt(statement: string, params: unknown[] = []): Promise<PgError> {
    await admin.query('SAVEPOINT tentativa');
    const error = await errorOf(admin.query(statement, params));
    await admin.query(error.code === 'NO_ERROR' ? 'RELEASE SAVEPOINT tentativa' : 'ROLLBACK TO SAVEPOINT tentativa');
    return error;
  }

  async function legacyRecord(resource: string, data: Record<string, unknown>, companyId = companyA): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'migrador', 'migrador')`, [id, tenantId, companyId, resource, JSON.stringify(data)],
    );
    return id;
  }

  /** Documento de venda direto na tabela (gatilhos de usuário desligados: só as referências interessam aqui). */
  async function insertSale(refs: { category?: string | null; costCenter?: string | null; bankAccount?: string | null }, companyId = companyA, party = PARTY_A): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id,
                                           finance_category_id, cost_center_id, bank_account_id)
       VALUES ($1, $2, $3, 'venda', $4, 'confirmada', $5, '2026-12-01', 0, 0, 'dono', $6, $7, $8)`,
      [id, tenantId, companyId, Math.floor(Math.random() * 1_000_000_000) + 1, party, refs.category ?? null, refs.costCenter ?? null, refs.bankAccount ?? null],
    );
    return id;
  }

  async function insertContract(refs: { category?: string | null; costCenter?: string | null; bankAccount?: string | null }, companyId = companyA, party = PARTY_A): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id, finance_category_id, cost_center_id, bank_account_id)
       VALUES ($1, $2, $3, $4, $5, '2026-12-01', 'dono', $6, $7, $8)`,
      [id, tenantId, companyId, Math.floor(Math.random() * 1_000_000_000) + 1, party, refs.category ?? null, refs.costCenter ?? null, refs.bankAccount ?? null],
    );
    return id;
  }

  async function withSalesTriggersOff<T>(work: () => Promise<T>): Promise<T> {
    await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.sales_contracts DISABLE TRIGGER USER');
    try {
      return await work();
    } finally {
      await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.sales_contracts ENABLE TRIGGER USER');
    }
  }

  /**
   * O UP sincroniza o legado de TODAS as empresas do banco. No banco de teste compartilhado, outras suítes deixam
   * legado de propósito estranho (ou com o razão já limpo pela limpeza delas); dentro desta transação DESFEITA, o
   * legado das outras empresas sai antes do UP para a prova olhar só este inquilino (nada disso fica gravado).
   */
  async function isolateLegacyToThisTenant(): Promise<void> {
    await admin.query(`DELETE FROM public.workspace_records WHERE resource IN ('finance', 'finance-categories', 'finance-cost-centers') AND tenant_id <> $1`, [tenantId]);
  }

  async function constraintValidated(table: string, name: string): Promise<boolean | null> {
    const { rows } = await admin.query('SELECT convalidated FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2', [table, name]);
    return rows.length === 0 ? null : (rows[0] as { convalidated: boolean }).convalidated;
  }

  it('o banco recusa INSERT, UPDATE e DELETE do financeiro antigo como dz23_app; o migrador passa; demonstração e tarefas seguem', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    for (const resource of ['finance', 'finance-categories', 'finance-cost-centers']) {
      const insert = await errorOf(asApp(companyA, () => app.query(
        `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
         VALUES ($1, $2, $3, $4, '{"name":"x"}'::jsonb, 'app', 'app')`, [randomUUID(), tenantId, companyA, resource],
      )));
      expect(insert, resource).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    }
    // O migrador grava (é ele que marca __migratedTo na sincronização).
    const title = await legacyRecord('finance', { description: 'Título antigo C5', amount: 10, direction: 'receber' });
    const marked = await admin.query(`UPDATE public.workspace_records SET data = data || '{"__migratedTo":"fin_installments"}'::jsonb WHERE id = $1`, [title]);
    expect(marked.rowCount).toBe(1);

    const update = await errorOf(asApp(companyA, () => app.query(`UPDATE public.workspace_records SET data = data || '{"amount":99}'::jsonb WHERE id = $1`, [title])));
    expect(update).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    const remove = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.workspace_records WHERE id = $1', [title])));
    expect(remove).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    // Trocar o recurso de/para um antigo também.
    const task = await asApp(companyA, async () => {
      const id = randomUUID();
      await app.query(
        `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
         VALUES ($1, $2, $3, 'tasks', '{"title":"Tarefa C5"}'::jsonb, 'app', 'app')`, [id, tenantId, companyA],
      );
      const toFinance = await errorOf(app.query("UPDATE public.workspace_records SET resource = 'finance' WHERE id = $1", [id]));
      expect(toFinance).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
      return id;
    });
    expect(task).toMatch(/^[0-9a-f-]{36}$/u);
    const fromFinance = await errorOf(asApp(companyA, () => app.query("UPDATE public.workspace_records SET resource = 'tasks' WHERE id = $1", [title])));
    expect(fromFinance).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });

    // Única exceção do app: remoção lógica (só deleted_at) de linha de demonstração.
    const demo = await legacyRecord('finance', { description: 'Demonstração', __demo: true });
    const demoRemoval = await asApp(companyA, () => app.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [demo]));
    expect(demoRemoval.rowCount).toBe(1);
    const demoEdit = await errorOf(asApp(companyA, () => app.query(`UPDATE public.workspace_records SET data = data || '{"x":1}'::jsonb WHERE id = $1`, [demo])));
    expect(demoEdit).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });

    const stored = await admin.query('SELECT data FROM public.workspace_records WHERE id = $1', [title]);
    expect((stored.rows[0] as { data: Record<string, unknown> }).data).toMatchObject({ amount: 10, __migratedTo: 'fin_installments' });
  });

  it('a última sincronização (C3) é idempotente: de novo, nada novo e as mesmas contagens', async () => {
    await asMigratorRolledBack(async () => {
      await legacyRecord('finance', { description: 'Aluguel antigo C5', amountCents: 150000, direction: 'pagar', dueDate: '2026-12-20', status: 'aberta' });
      const first = (await admin.query('SELECT dz23_private.f3_sync_legacy_finance($1, $2) AS r', [tenantId, companyA])).rows[0] as { r: { counts: Record<string, number> } };
      const second = (await admin.query('SELECT dz23_private.f3_sync_legacy_finance($1, $2) AS r', [tenantId, companyA])).rows[0] as { r: { counts: Record<string, number> } };
      expect(first.r.counts.migratedNow).toBeGreaterThanOrEqual(1);
      expect(second.r.counts.migratedNow).toBe(0);
      // As contagens são o total migrado da empresa (iguais); na segunda, tudo é "sem mudança".
      const { migratedNow: _first, unchanged: firstUnchanged, ...firstCounts } = first.r.counts;
      const { migratedNow: _second, unchanged: secondUnchanged, ...secondCounts } = second.r.counts;
      expect(secondCounts).toEqual(firstCounts);
      expect(firstUnchanged).toBe(0);
      expect(secondUnchanged).toBe(firstCounts.installments);
    });
  });

  it('venda e contrato: referências uuid com FK composta validada para os cadastros do razão da MESMA empresa', async () => {
    for (const table of ['sales_documents', 'sales_contracts']) {
      const { rows } = await admin.query(
        `SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute
          WHERE attrelid = $1::regclass AND attname IN ('finance_category_id', 'cost_center_id', 'bank_account_id') ORDER BY attname`, [table],
      );
      expect(rows, table).toEqual([
        { attname: 'bank_account_id', type: 'uuid' }, { attname: 'cost_center_id', type: 'uuid' }, { attname: 'finance_category_id', type: 'uuid' },
      ]);
      for (const field of ['finance_category', 'cost_center', 'bank_account']) expect(await constraintValidated(table, `${table}_${field}_fkey`), field).toBe(true);
    }
    await asMigratorRolledBack(async () => {
      await withSalesTriggersOff(async () => {
        const own = await attempt(
          `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, finance_category_id, bank_account_id)
           VALUES ($1, $2, $3, 'venda', 987654321, 'confirmada', $4, '2026-12-01', 0, 0, 'dono', $5, $6)`,
          [randomUUID(), tenantId, companyA, PARTY_A, defaultCategoryId(scopeA, 'servicos'), defaultBankAccountId(scopeA)],
        );
        expect(own.code).toBe('NO_ERROR');
        const otherCompany = await attempt(
          `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, bank_account_id)
           VALUES ($1, $2, $3, 'venda', 987654322, 'confirmada', $4, '2026-12-01', 0, 0, 'dono', $5)`,
          [randomUUID(), tenantId, companyA, PARTY_A, defaultBankAccountId(scopeB)],
        );
        expect(otherCompany).toMatchObject({ code: '23503', constraint: 'sales_documents_bank_account_fkey' });
        const notUuid = await attempt(
          `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, cost_center_id)
           VALUES ($1, $2, $3, 'venda', 987654323, 'confirmada', $4, '2026-12-01', 0, 0, 'dono', 'centro-antigo')`,
          [randomUUID(), tenantId, companyA, PARTY_A],
        );
        expect(notUuid.code).toBe('22P02');
        const contract = await attempt(
          `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id, cost_center_id)
           VALUES ($1, $2, $3, 987654324, $4, '2026-12-01', 'dono', $5)`, [randomUUID(), tenantId, companyA, PARTY_A, randomUUID()],
        );
        expect(contract).toMatchObject({ code: '23503', constraint: 'sales_contracts_cost_center_fkey' });
      });
    });
  });

  it('vínculo novo da venda sem parcela do razão é recusado (sales_receivable_links_fin_installment_required)', async () => {
    expect(await constraintValidated('sales_receivable_links', 'sales_receivable_links_fin_installment_required')).toBe(true);
    expect(await constraintValidated('commission_payouts', 'commission_payouts_fin_installment_required')).toBe(true);
    await asMigratorRolledBack(async () => {
      const sale = await withSalesTriggersOff(() => insertSale({}));
      const legacy = await legacyRecord('finance', { direction: 'receber', origin: 'venda', saleId: sale, amountCents: 100 });
      const link = await attempt(
        `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
         VALUES ($1, $2, $3, 1, $4, 'efeito-sem-parcela-c5', 'teste')`, [tenantId, companyA, sale, legacy],
      );
      expect(link).toMatchObject({ code: '23514', constraint: 'sales_receivable_links_fin_installment_required' });
    });
  });

  it('down → referências que não servem e vínculo antigo → up: ficam nulas e vão ao relatório; o down recusa com o relatório', async () => {
    await asMigratorRolledBack(async () => {
      await admin.query(DOWN);
      const types = await admin.query("SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'public.sales_documents'::regclass AND attname = 'bank_account_id'");
      expect(types.rows).toEqual([{ type: 'text' }]);
      const missingCenter = randomUUID();
      const { sale, contract, valid } = await withSalesTriggersOff(async () => ({
        sale: await insertSale({ category: defaultCategoryId(scopeA, 'servicos'), costCenter: missingCenter, bankAccount: 'conta-antiga-do-json' }),
        contract: await insertContract({ bankAccount: defaultBankAccountId(scopeB) }),
        valid: await insertSale({ category: defaultCategoryId(scopeA, 'servicos'), bankAccount: defaultBankAccountId(scopeA).toUpperCase() }),
      }));
      const legacy = await legacyRecord('finance', { direction: 'receber', origin: 'venda', saleId: sale, amount: 'abc' });
      await admin.query(
        `INSERT INTO public.sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by)
         VALUES ($1, $2, $3, 1, $4, 'efeito-antigo-c5', 'teste')`, [tenantId, companyA, sale, legacy],
      );
      const link = (await admin.query('SELECT id::text FROM public.sales_receivable_links WHERE sale_id = $1', [sale])).rows[0] as { id: string };

      // O motor roda cada migração numa transação nova; aqui os INSERTs acima deixaram eventos adiados
      // (estoque e conciliação) que o ALTER TABLE da migração recusaria (55006): disparam agora.
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      await isolateLegacyToThisTenant();
      await admin.query(UP);

      const refs = async (table: string, id: string) => (await admin.query(
        `SELECT finance_category_id::text AS category, cost_center_id::text AS center, bank_account_id::text AS account FROM public.${table} WHERE id = $1`, [id],
      )).rows[0];
      expect(await refs('sales_documents', sale)).toEqual({ category: defaultCategoryId(scopeA, 'servicos'), center: null, account: null });
      expect(await refs('sales_contracts', contract)).toEqual({ category: null, center: null, account: null });
      // uuid válido da própria empresa em maiúsculas: só muda a forma, fica.
      expect(await refs('sales_documents', valid)).toEqual({ category: defaultCategoryId(scopeA, 'servicos'), center: null, account: defaultBankAccountId(scopeA) });

      const report = (await admin.query(
        "SELECT counts, not_migrated, not_migrated_count, warnings FROM public.legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261203001900'",
        [tenantId, companyA],
      )).rows[0] as { counts: Record<string, number>; not_migrated: Array<{ resource: string; id: string; code: string; reason: string }>; not_migrated_count: number; warnings: unknown[] };
      expect(report.counts).toMatchObject({ salesDocumentsCleared: 1, salesContractsCleared: 1, saleLinksWithoutInstallment: 1 });
      const byResource = Object.fromEntries(report.not_migrated.map((item) => [`${item.resource}:${item.id}`, item]));
      expect(byResource[`sales_documents:${sale}`]).toMatchObject({ code: 'aviso' });
      expect(byResource[`sales_documents:${sale}`]!.reason).toContain('conta-antiga-do-json');
      expect(byResource[`sales_documents:${sale}`]!.reason).toContain(missingCenter);
      expect(byResource[`sales_contracts:${contract}`]!.reason).toContain(defaultBankAccountId(scopeB));
      expect(byResource[`sales_receivable_links:${link.id}`]).toMatchObject({ code: 'aviso' });
      expect(byResource[`sales_documents:${valid}`]).toBeUndefined();
      expect(report.not_migrated_count).toBe(report.not_migrated.length);
      const trail = await admin.query("SELECT summary, changes FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'finance.legacy.cut'", [tenantId, companyA]);
      expect(trail.rows).toHaveLength(1);
      expect((trail.rows[0] as { changes: { migration: string } }).changes.migration).toBe('20261203001900');

      // O vínculo antigo continua; a obrigatoriedade vale para os novos e fica sem validar enquanto ele existir.
      expect(await constraintValidated('sales_receivable_links', 'sales_receivable_links_fin_installment_required')).toBe(false);
      for (const field of ['finance_category', 'cost_center', 'bank_account']) {
        expect(await constraintValidated('sales_documents', `sales_documents_${field}_fkey`)).toBe(true);
        expect(await constraintValidated('sales_contracts', `sales_contracts_${field}_fkey`)).toBe(true);
      }

      // O down recusa: apagaria o único registro do valor antigo.
      const refused = await attempt(DOWN);
      expect(refused.message).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_HAS_ROWS:legacy_migration_reports');
      expect(await constraintValidated('sales_documents', 'sales_documents_bank_account_fkey')).toBe(true);
    });
  });

  it('down sem relatório: tira gatilho e FKs, volta texto com as restrições de antes; o up reaplica', async () => {
    await asMigratorRolledBack(async () => {
      await admin.query("DELETE FROM public.legacy_migration_reports WHERE migration = '20261203001900'");
      await admin.query(DOWN);
      const trigger = await admin.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trg_workspace_records_cut_legacy_finance'");
      expect(trigger.rows).toEqual([]);
      for (const name of ['sales_documents_bank_account_fkey', 'sales_receivable_links_fin_installment_required']) {
        expect(await admin.query('SELECT 1 FROM pg_constraint WHERE conname = $1', [name]).then((result) => result.rows)).toEqual([]);
      }
      const check = await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'sales_documents_reference_check'");
      expect((check.rows[0] as { def: string }).def).toContain('char_length(bank_account_id)');
      // Sem o gatilho, o migrador volta a ser o único caminho testável aqui; o app voltaria a gravar.
      await isolateLegacyToThisTenant();
      await admin.query(UP);
      expect((await admin.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trg_workspace_records_cut_legacy_finance'")).rows).toHaveLength(1);
      expect(await constraintValidated('sales_documents', 'sales_documents_bank_account_fkey')).toBe(true);
    });
  });

  it('contrato pela API: referência do financeiro de outra empresa, inexistente ou fora do formato → 422 CONTRACT_FINANCE_REF_NOT_FOUND; a do razão da empresa passa', async () => {
    const database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    const repository = new DrizzleContractsRepository(database);
    const input = (number: number, overrides: Partial<ContractInput>): ContractInput => ({
      number, partyId: PARTY_A, items: [], discount: { type: 'valor', value: 0 },
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'n_vezes', count: 12 }, paymentMethod: 'pix', generateDaysBefore: 5, installmentsPerBilling: 1 },
      adjustment: null, ownerId: 'dono', ...overrides,
    } as ContractInput);
    const codeOf = async (work: Promise<unknown>) => {
      try {
        await work;
        return 'NO_ERROR';
      } catch (error) {
        const translated = translateContractError(error) as { code?: string; statusCode?: number };
        return `${translated.statusCode ?? '?'} ${translated.code ?? (error as Error).message}`;
      }
    };
    const createdIds: string[] = [];
    try {
      const create = (number: number, overrides: Partial<ContractInput>) => database.withTenantScope(scopeA, async (tx) => {
        const contract = await repository.create(tx, scopeA, input(number, overrides), 'dono');
        createdIds.push(contract.id);
        return contract;
      });
      expect(await codeOf(create(880001, { bankAccountId: defaultBankAccountId(scopeB) }))).toBe('422 CONTRACT_FINANCE_REF_NOT_FOUND');
      expect(await codeOf(create(880002, { costCenterId: randomUUID() }))).toBe('422 CONTRACT_FINANCE_REF_NOT_FOUND');
      expect(await codeOf(create(880003, { financeCategoryId: 'categoria-antiga' }))).toBe('422 CONTRACT_FINANCE_REF_NOT_FOUND');
      expect(new ContractError('CONTRACT_FINANCE_REF_NOT_FOUND').message).toMatch(/não existe no Financeiro desta empresa/u);
      const ok = await create(880004, { bankAccountId: defaultBankAccountId(scopeA), financeCategoryId: defaultCategoryId(scopeA, 'servicos') });
      expect(ok).toMatchObject({ bankAccountId: defaultBankAccountId(scopeA), financeCategoryId: defaultCategoryId(scopeA, 'servicos') });
    } finally {
      if (createdIds.length > 0) {
        await admin.query('ALTER TABLE public.sales_contracts DISABLE TRIGGER USER');
        await admin.query('DELETE FROM public.sales_contract_items WHERE contract_id = ANY($1::uuid[])', [createdIds]).catch(() => undefined);
        await admin.query('DELETE FROM public.sales_contracts WHERE id = ANY($1::uuid[])', [createdIds]);
        await admin.query('ALTER TABLE public.sales_contracts ENABLE TRIGGER USER');
      }
      await database.shutdown().catch(() => undefined);
    }
  });

  it('fora de transação o down recusa e nada muda', async () => {
    const error = await errorOf(admin.query(DOWN));
    expect(error.message).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_NOT_IN_TRANSACTION');
    expect((await admin.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trg_workspace_records_cut_legacy_finance'")).rows).toHaveLength(1);
  });
});
