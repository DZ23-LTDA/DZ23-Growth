import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { validEnv } from './helpers/env.js';
import { financeLedgerContract, ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FinanceLedgerHarness } from './helpers/finance-ledger-contract.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-B2 no Postgres real (migração 20261203000300_f3_titulos_e_razao.sql), banco descartável dz23_f3_b2,
 * como dz23_app:
 *   - o contrato do FinanceLedgerRepository (o mesmo do repositório em memória);
 *   - o banco recusa sozinho (SQL direto): rateio e parcelas que não somam e categoria do tipo errado no
 *     COMMIT (gatilho adiado); UPDATE/DELETE/TRUNCATE nas tabelas só-inserção (o app pelo privilégio, o
 *     dono pelo gatilho DZ23_FIN_APPEND_ONLY); pago/situação da parcela só pela baixa; segundo estorno;
 *     caixa antes da abertura; categoria em uso que troca de tipo;
 *   - empresa B não lê nem grava nada da A (9 tabelas) e a FK composta não deixa apontar para a A;
 *   - funções: dono dz23_migrator, search_path fixo, sem PUBLIC; só a da baixa é SECURITY DEFINER.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: FinanceScope; b: FinanceScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
};
/** Empresas só para os testes de SQL direto. */
const raw = { a: { tenantId: tenants.a, companyId: randomUUID() }, b: { tenantId: tenants.b, companyId: randomUUID() } };

const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;
const APPEND_ONLY = ['fin_settlements', 'fin_ledger_entries', 'fin_transfers', 'fin_renegotiations', 'fin_renegotiation_items'] as const;

type PgError = { code?: string; message?: string; hint?: string };

describeWithDatabase('F3-B2: títulos e razão no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  const companies: FinanceScope[] = [];

  async function addCompany(scope: FinanceScope): Promise<void> {
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B2', 'active')",
      [scope.companyId, scope.tenantId, `company-f3b2-${scope.companyId}`]);
    companies.push(scope);
  }

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => {
      const scope = { tenantId: tenants.a, companyId: randomUUID() };
      await addCompany(scope);
      return scope;
    },
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B2', 'active')", [tenantId, `tenant-f3b2-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, raw.a, raw.b]) await addCompany(scope);
    for (const scope of [raw.a, raw.b]) {
      await admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [scope.tenantId, scope.companyId]);
      await admin.query("UPDATE fin_bank_accounts SET opening_date = '2026-01-01' WHERE company_id = $1", [scope.companyId]);
    }
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  /** Limpa como dono: as tabelas só-inserção recusam DELETE até do dono, então o gatilho sai só dentro desta transação. */
  async function cleanup(): Promise<void> {
    const ids = Object.values(tenants);
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = ANY($1::text[])', [ids]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [ids]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [ids]);
    await admin.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [ids]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do app com o escopo dado; sempre desfeita. */
  async function asApp<T>(scope: FinanceScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  /** Transação do app que tenta COMMIT (para provar a conferência adiada); sem erro, fica gravada (a limpeza do fim apaga). */
  async function commitAsApp(scope: FinanceScope, work: () => Promise<unknown>): Promise<PgError> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      await work();
    } catch (error) {
      await app.query('ROLLBACK');
      return { code: 'BEFORE_COMMIT', message: (error as Error).message };
    }
    return errorOf(app.query('COMMIT'));
  }

  const category = (scope: FinanceScope, key: string) => defaultCategoryId(scope, key);
  const account = (scope: FinanceScope) => defaultBankAccountId(scope);

  async function insertDocument(scope: FinanceScope, values: { id?: string; direction?: string; total?: number; count?: number; partyId?: string | null } = {}): Promise<string> {
    const id = values.id ?? randomUUID();
    await app.query(
      `INSERT INTO fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, total_cents, installments_count, owner_id, created_by)
       VALUES ($1, $2, $3, $4, $5, 'Título SQL', '2026-03-01', $6, $7, 'dono-b2', 'teste-b2')`,
      [id, scope.tenantId, scope.companyId, values.direction ?? 'receber', values.partyId ?? null, values.total ?? 30_000, values.count ?? 1],
    );
    return id;
  }
  const insertAllocation = (scope: FinanceScope, documentId: string, amount: number, categoryId = category(scope, 'servicos'), line = 1) => app.query(
    `INSERT INTO fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'teste-b2')`,
    [scope.tenantId, scope.companyId, documentId, line, categoryId, amount],
  );
  async function insertInstallment(scope: FinanceScope, documentId: string, amount: number, number = 1, extra: { status?: string; paid?: number } = {}): Promise<string> {
    const id = randomUUID();
    await app.query(
      `INSERT INTO fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, status, paid_cents, owner_id, created_by)
       VALUES ($1, $2, $3, $4, $5, '2026-03-10', $6, $7, $8, 'dono-b2', 'teste-b2')`,
      [id, scope.tenantId, scope.companyId, documentId, number, amount, extra.status ?? 'aberta', extra.paid ?? 0],
    );
    return id;
  }
  async function fullTitle(scope: FinanceScope, total = 30_000): Promise<{ documentId: string; installmentId: string }> {
    const documentId = await insertDocument(scope, { total });
    await insertAllocation(scope, documentId, total);
    const installmentId = await insertInstallment(scope, documentId, total);
    return { documentId, installmentId };
  }
  async function insertSettlement(scope: FinanceScope, installmentId: string, principal: number, extra: { kind?: string; reversalOf?: string; reason?: string; paidOn?: string } = {}): Promise<string> {
    const id = randomUUID();
    await app.query(
      `INSERT INTO fin_settlements (id, tenant_id, company_id, installment_id, kind, reversal_of, paid_on, bank_account_id, principal_cents, total_cents, method, source, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, 'pix', 'manual', $10, 'teste-b2')`,
      [id, scope.tenantId, scope.companyId, installmentId, extra.kind ?? 'baixa', extra.reversalOf ?? null, extra.paidOn ?? '2026-03-12', account(scope), principal, extra.reason ?? null],
    );
    return id;
  }
  const installmentState = async (id: string) => (await app.query<{ status: string; paid_cents: string }>('SELECT status, paid_cents FROM fin_installments WHERE id = $1', [id])).rows[0];

  financeLedgerContract(harness, () => scopes);

  it('o app roda como dz23_app; funções: dono dz23_migrator, search_path fixo, sem PUBLIC; só a da baixa é SECURITY DEFINER', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query<{ name: string; definer: boolean; owner: string; config: string[]; pub: boolean; app: boolean; reads_session: boolean }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub, has_function_privilege('dz23_app', p.oid, 'EXECUTE') AS app,
              strpos(p.prosrc, 'current_setting') > 0 AS reads_session
         FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'dz23_private' AND p.proname IN ('fin_reject_mutation', 'fin_document_guard', 'fin_installment_guard', 'fin_settlement_apply',
              'fin_ledger_entry_guard', 'fin_transfer_guard', 'fin_document_balance_check', 'fin_category_in_use_guard')
        ORDER BY p.proname`,
    );
    expect(rows.map((row) => row.name)).toEqual(['fin_category_in_use_guard', 'fin_document_balance_check', 'fin_document_guard', 'fin_installment_guard',
      'fin_ledger_entry_guard', 'fin_reject_mutation', 'fin_settlement_apply', 'fin_transfer_guard']);
    for (const row of rows) {
      expect(row, row.name).toMatchObject({ owner: 'dz23_migrator', config: ['search_path=pg_catalog'], pub: false, app: false, reads_session: false });
      expect(row.definer, row.name).toBe(row.name === 'fin_settlement_apply');
    }
    const deferred = await admin.query<{ name: string; deferrable: boolean; deferred: boolean }>(
      `SELECT tgname AS name, tgdeferrable AS deferrable, tginitdeferred AS deferred FROM pg_trigger WHERE tgname LIKE 'trg_fin_%_balance' ORDER BY tgname`,
    );
    expect(deferred.rows).toEqual([
      { name: 'trg_fin_allocations_balance', deferrable: true, deferred: true },
      { name: 'trg_fin_documents_balance', deferrable: true, deferred: true },
      { name: 'trg_fin_installments_balance', deferrable: true, deferred: true },
    ]);
  });

  it('no COMMIT (gatilho adiado): rateio e parcelas que não somam e categoria de despesa em título a receber são recusados', async () => {
    const allocationSum = await commitAsApp(raw.a, async () => {
      const documentId = await insertDocument(raw.a);
      await insertAllocation(raw.a, documentId, 29_999);
      await insertInstallment(raw.a, documentId, 30_000);
    });
    expect(allocationSum).toMatchObject({ code: '23514', message: 'FINANCE_ALLOCATION_SUM_MISMATCH', hint: 'DZ23_FINANCE_ALLOCATION_SUM_MISMATCH' });
    const installmentSum = await commitAsApp(raw.a, async () => {
      const documentId = await insertDocument(raw.a, { count: 2 });
      await insertAllocation(raw.a, documentId, 30_000);
      await insertInstallment(raw.a, documentId, 15_000, 1);
      await insertInstallment(raw.a, documentId, 14_999, 2);
    });
    expect(installmentSum).toMatchObject({ code: '23514', message: 'FINANCE_INSTALLMENT_SUM_MISMATCH' });
    const missingInstallment = await commitAsApp(raw.a, async () => {
      const documentId = await insertDocument(raw.a, { count: 2 });
      await insertAllocation(raw.a, documentId, 30_000);
      await insertInstallment(raw.a, documentId, 30_000, 1);
    });
    expect(missingInstallment).toMatchObject({ message: 'FINANCE_INSTALLMENT_SUM_MISMATCH' });
    const kind = await commitAsApp(raw.a, async () => {
      const documentId = await insertDocument(raw.a);
      await insertAllocation(raw.a, documentId, 30_000, category(raw.a, 'aluguel'));
      await insertInstallment(raw.a, documentId, 30_000);
    });
    expect(kind).toMatchObject({ code: '23514', message: 'FINANCE_ALLOCATION_KIND_MISMATCH' });
    const nothing = await commitAsApp(raw.a, () => insertDocument(raw.a));
    expect(nothing).toMatchObject({ message: 'FINANCE_ALLOCATION_SUM_MISMATCH' });
    // Antes do COMMIT, a soma pode estar incompleta (o serviço grava em partes); e o título completo passa.
    const ok = await commitAsApp(raw.a, async () => {
      const documentId = await insertDocument(raw.a, { total: 30_000, count: 2 });
      await insertInstallment(raw.a, documentId, 10_000, 1);
      await insertAllocation(raw.a, documentId, 18_000, category(raw.a, 'servicos'), 1);
      await insertInstallment(raw.a, documentId, 20_000, 2);
      await insertAllocation(raw.a, documentId, 12_000, category(raw.a, 'vendas_produtos'), 2);
    });
    expect(ok).toEqual({ code: 'NO_ERROR' });
    const counted = await admin.query<{ total: string }>("SELECT count(*) AS total FROM fin_documents WHERE company_id = $1 AND description = 'Título SQL'", [raw.a.companyId]);
    expect(Number(counted.rows[0]!.total)).toBe(1);
  });

  it('só inserção: o app não muda nem apaga (privilégio) e o dono também não (gatilho DZ23_FIN_APPEND_ONLY), nem TRUNCATE', async () => {
    for (const table of APPEND_ONLY) {
      for (const statement of [`UPDATE ${table} SET created_by = created_by`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
        expect((await errorOf(asApp(raw.a, () => app.query(statement)))).code, `${table}: ${statement}`).toBe('42501');
      }
    }
    // O dono (migrador), com uma linha de verdade em cada tabela, em transação desfeita.
    const second = randomUUID();
    const committed = await commitAsApp(raw.a, async () => {
      const created = await fullTitle(raw.a);
      await insertSettlement(raw.a, created.installmentId, 1_000);
      await app.query(
        `INSERT INTO fin_ledger_entries (tenant_id, company_id, basis, entry_date, amount_cents, category_id, bank_account_id, source_kind, description, created_by)
         VALUES ($1, $2, 'caixa', '2026-03-12', 1000, $3, $4, 'baixa', 'Linha SQL', 'teste-b2')`,
        [raw.a.tenantId, raw.a.companyId, category(raw.a, 'servicos'), account(raw.a)],
      );
      await app.query(
        "INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_date, created_by) VALUES ($1, $2, $3, 'Segunda conta SQL', 'corrente', '2026-01-01', 'teste-b2')",
        [second, raw.a.tenantId, raw.a.companyId],
      );
      await app.query(
        `INSERT INTO fin_transfers (tenant_id, company_id, from_account_id, to_account_id, amount_cents, transfer_date, description, created_by)
         VALUES ($1, $2, $3, $4, 500, '2026-03-12', 'Transferência SQL', 'teste-b2')`,
        [raw.a.tenantId, raw.a.companyId, account(raw.a), second],
      );
      const renegotiation = randomUUID();
      await app.query(
        "INSERT INTO fin_renegotiations (id, tenant_id, company_id, direction, reason, created_by) VALUES ($1, $2, $3, 'receber', 'Mais prazo', 'teste-b2')",
        [renegotiation, raw.a.tenantId, raw.a.companyId],
      );
      const other = await fullTitle(raw.a);
      await app.query(
        "INSERT INTO fin_renegotiation_items (tenant_id, company_id, renegotiation_id, installment_id, open_cents, created_by) VALUES ($1, $2, $3, $4, 30000, 'teste-b2')",
        [raw.a.tenantId, raw.a.companyId, renegotiation, other.installmentId],
      );
    });
    expect(committed).toEqual({ code: 'NO_ERROR' });
    for (const table of APPEND_ONLY) {
      // TRUNCATE … CASCADE: sem CASCADE a FK já recusa antes; com CASCADE é o gatilho que recusa.
      for (const statement of [`UPDATE ${table} SET created_by = created_by`, `DELETE FROM ${table}`, `TRUNCATE ${table} CASCADE`]) {
        await admin.query('BEGIN');
        try {
          expect(await errorOf(admin.query(statement)), `${table}: ${statement}`).toMatchObject({ message: 'DZ23_FIN_APPEND_ONLY' });
        } finally {
          await admin.query('ROLLBACK');
        }
      }
    }
  });

  it('parcela: pago e situação só pela baixa; o app não grava pago, não marca paga, não nasce paga; cancelar com baixa recusado', async () => {
    await asApp(raw.a, async () => {
      const { installmentId } = await fullTitle(raw.a);
      expect((await errorOf(app.query('UPDATE fin_installments SET paid_cents = 30000 WHERE id = $1', [installmentId]))).code).toBe('42501');
    });
    const statusPaid = await errorOf(asApp(raw.a, async () => {
      const { installmentId } = await fullTitle(raw.a);
      await app.query("UPDATE fin_installments SET status = 'paga' WHERE id = $1", [installmentId]);
    }));
    expect(statusPaid).toMatchObject({ message: 'INSTALLMENT_STATUS_INVALID', hint: 'DZ23_INSTALLMENT_STATUS_INVALID' });
    const bornPaid = await errorOf(asApp(raw.a, async () => {
      const documentId = await insertDocument(raw.a);
      await insertInstallment(raw.a, documentId, 30_000, 1, { status: 'paga', paid: 30_000 });
    }));
    expect(bornPaid).toMatchObject({ message: 'INSTALLMENT_STATUS_INVALID' });
    const cancelPaid = await errorOf(asApp(raw.a, async () => {
      const { installmentId } = await fullTitle(raw.a);
      await insertSettlement(raw.a, installmentId, 10_000);
      await app.query("UPDATE fin_installments SET status = 'cancelada', cancelled_at = now(), cancel_reason = 'x' WHERE id = $1", [installmentId]);
    }));
    expect(cancelPaid).toMatchObject({ message: 'INSTALLMENT_HAS_SETTLEMENTS' });
    const keys = await errorOf(asApp(raw.a, async () => {
      const { documentId } = await fullTitle(raw.a);
      await app.query("UPDATE fin_documents SET status = 'cancelado' WHERE id = $1", [documentId]);
      await app.query("UPDATE fin_documents SET status = 'ativo' WHERE id = $1", [documentId]);
    }));
    expect(keys).toMatchObject({ message: 'FINANCE_DOCUMENT_STATUS_INVALID' });
    expect((await errorOf(asApp(raw.a, async () => {
      const { documentId } = await fullTitle(raw.a);
      await app.query('UPDATE fin_documents SET total_cents = 1 WHERE id = $1', [documentId]);
    }))).code).toBe('42501');
  });

  it('baixa de 100 em parcela de 300 → parcial; estorno → aberta; segundo estorno → único; caixa antes da abertura → DZ23_FIN_BEFORE_OPENING', async () => {
    await asApp(raw.a, async () => {
      const { installmentId } = await fullTitle(raw.a);
      const paid = await insertSettlement(raw.a, installmentId, 10_000);
      expect(await installmentState(installmentId)).toEqual({ status: 'parcial', paid_cents: '10000' });
      await insertSettlement(raw.a, installmentId, 10_000, { kind: 'estorno', reversalOf: paid, reason: 'Errado', paidOn: '2026-03-13' });
      expect(await installmentState(installmentId)).toEqual({ status: 'aberta', paid_cents: '0' });
      await insertSettlement(raw.a, installmentId, 30_000);
      expect(await installmentState(installmentId)).toEqual({ status: 'paga', paid_cents: '30000' });
      const second = await errorOf(insertSettlement(raw.a, installmentId, 10_000, { kind: 'estorno', reversalOf: paid, reason: 'De novo' }));
      expect(second).toMatchObject({ code: '23505' });
    });
    const exceeds = await errorOf(asApp(raw.a, async () => {
      const { installmentId } = await fullTitle(raw.a);
      await insertSettlement(raw.a, installmentId, 30_001);
    }));
    expect(exceeds).toMatchObject({ message: 'SETTLEMENT_EXCEEDS_OPEN', hint: 'DZ23_SETTLEMENT_EXCEEDS_OPEN' });
    const before = await errorOf(asApp(raw.a, () => app.query(
      `INSERT INTO fin_ledger_entries (tenant_id, company_id, basis, entry_date, amount_cents, category_id, bank_account_id, source_kind, description, created_by)
       VALUES ($1, $2, 'caixa', '2025-12-31', 1000, $3, $4, 'baixa', 'Antes da abertura', 'teste-b2')`,
      [raw.a.tenantId, raw.a.companyId, category(raw.a, 'servicos'), account(raw.a)],
    )));
    expect(before).toMatchObject({ message: 'DZ23_FIN_BEFORE_OPENING', hint: 'DZ23_FINANCE_BEFORE_OPENING' });
    const competencia = await errorOf(asApp(raw.a, () => app.query(
      `INSERT INTO fin_ledger_entries (tenant_id, company_id, basis, entry_date, amount_cents, category_id, source_kind, description, created_by)
       VALUES ($1, $2, 'competencia', '2025-12-31', 1000, $3, 'documento', 'Competência antiga', 'teste-b2')`,
      [raw.a.tenantId, raw.a.companyId, category(raw.a, 'servicos')],
    )));
    expect(competencia).toEqual({ code: 'NO_ERROR' });
  });

  it('isolamento no banco: B não lê nenhuma das 9 tabelas da A, não grava na A e a FK composta não aponta para a A', async () => {
    const party = randomUUID();
    await admin.query(
      `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente da A', 'dono-b2', 'teste-b2', 'teste-b2')`,
      [party, raw.a.tenantId, raw.a.companyId],
    );
    const ledger = new DrizzleFinanceLedgerRepository();
    const fx = await ledgerFixture(harness(), raw.a);
    const draft = titleDraft(fx, { partyId: party });
    await database.withTenantScope(raw.a, (tx) => ledger.insertDocument(tx, raw.a, draft.doc, draft.allocations, draft.installments));
    const titles = await database.withTenantScope(raw.a, (tx) => ledger.listTitles(tx, raw.a, { documentId: draft.doc.id }, { costCenterIds: 'all', bankAccountIds: 'all' }));
    expect(titles.items[0]).toMatchObject({ partyId: party, partyName: 'Cliente da A' });
    await asApp(raw.b, async () => {
      for (const table of LEDGER_TABLES) {
        const seen = await app.query<{ total: string }>(`SELECT count(*) AS total FROM ${table} WHERE company_id = $1`, [raw.a.companyId]);
        expect(Number(seen.rows[0]!.total), table).toBe(0);
      }
    });
    expect((await errorOf(asApp(raw.b, () => insertDocument(raw.a)))).code).toBe('42501');
    expect((await errorOf(asApp(raw.b, () => insertDocument(raw.b, { partyId: party })))).code).toBe('23503');
    expect((await errorOf(asApp(raw.b, async () => {
      const documentId = await insertDocument(raw.b);
      await insertAllocation(raw.b, documentId, 30_000, category(raw.a, 'servicos'));
    }))).code).toBe('23503');
    expect((await errorOf(asApp(raw.b, () => insertSettlement(raw.b, draft.installments[0]!.id, 100)))).code).toBe('23503');
    const updated = await asApp(raw.b, () => app.query("UPDATE fin_documents SET notes = 'invadido' WHERE company_id = $1", [raw.a.companyId]));
    expect(updated.rowCount).toBe(0);
  });

  it('categoria usada em rateio ou no razão não troca de tipo (receita ↔ despesa)', async () => {
    const used = await errorOf(asApp(raw.a, async () => {
      const created = await app.query<{ id: string }>(
        `INSERT INTO fin_categories (tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, 'Receita nova B2', 'receita', 'outras_receitas', 'teste-b2') RETURNING id`,
        [raw.a.tenantId, raw.a.companyId],
      );
      const documentId = await insertDocument(raw.a);
      await insertAllocation(raw.a, documentId, 30_000, created.rows[0]!.id);
      await app.query("UPDATE fin_categories SET kind = 'despesa', dre_group = 'outras_despesas' WHERE id = $1", [created.rows[0]!.id]);
    }));
    expect(used).toMatchObject({ code: '23514', message: 'FINANCE_CATEGORY_IN_USE', hint: 'DZ23_FINANCE_CATEGORY_IN_USE' });
    const unused = await errorOf(asApp(raw.a, async () => {
      const created = await app.query<{ id: string }>(
        `INSERT INTO fin_categories (tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, 'Receita sem uso B2', 'receita', 'outras_receitas', 'teste-b2') RETURNING id`,
        [raw.a.tenantId, raw.a.companyId],
      );
      await app.query("UPDATE fin_categories SET kind = 'despesa', dre_group = 'outras_despesas' WHERE id = $1", [created.rows[0]!.id]);
    }));
    expect(unused).toEqual({ code: 'NO_ERROR' });
  });
});
