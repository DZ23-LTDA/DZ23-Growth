import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter as createSalesReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { PIX_AUTOMATICO_WINDOW_MAX_DAYS, PIX_AUTOMATICO_WINDOW_MIN_DAYS, addDays } from '../api/src/payments/mandates/mandate-charges.job.js';
import { DrizzlePixMandatesRepository } from '../api/src/payments/mandates/mandates.repository.js';
import { postgresBillingMandates, postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { assinaturaEmDia } from './helpers/generation-gate.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { BillingIndexRates, BillingLease } from '../api/src/recurring-contracts/billing.job.js';

/*
 * F3-FIX15 (achado A1 do F3-J2) no Postgres real, como dz23_app (RLS da empresa):
 *   - contrato com mandato Pix Automático 'ativa' e antecedência 0 gera a competência 10 dias antes do
 *     vencimento (mesma competência, vencimento e valor); a parcela nasce DENTRO da janela que o job
 *     `pix-automatico-agendamento` lê (hoje + 2 a hoje + 10, pela consulta real do repositório de mandatos);
 *   - o contrato sem mandato da mesma empresa segue gerando no vencimento; mandato de OUTRA empresa não conta;
 *   - mandato autorizado depois + job rodando duas vezes: uma cobrança, uma venda e um título por competência;
 *   - mandato revogado (cancelado): volta à antecedência configurada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL',
]);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const PARTY_A = randomUUID();
const PARTY_B = randomUUID();
const ITEM_A = randomUUID();
const ITEM_B = randomUUID();
const OWNER = 'user-fix15-dona';

function at(date: string): Date {
  return new Date(`${date}T15:00:00.000Z`);
}

const noIndex: BillingIndexRates = { accumulated12m: async (_index, ending) => ({ missing: [ending] }) };
const alwaysLease: BillingLease = {
  run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }),
};

describeWithDatabase('F3-FIX15: antecedência do título com Pix Automático ativo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let db: DatabaseService;
  let contractNumber = 0;

  function job() {
    const receivables = createSalesReceivablesAdapter(db);
    const sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(db),
      lookups: postgresSalesLookups(db),
      receivables,
      commissions: new CommissionsService(drizzleCommissionStore(db), { receivables }),
      inventory: new NoopInventoryPort<DatabaseTransaction>(),
    });
    return postgresRecurringBillingJob({
      database: db,
      sales,
      audit: async () => undefined,
      indexRates: () => noIndex,
      companies: { list: async () => [scopeA] },
      lease: alwaysLease,
      generation: assinaturaEmDia,
    });
  }

  beforeAll(async () => {
    await admin.connect();
    await cleanup();
    db = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_SCHEDULER_URL: schedulerUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '15000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'fix15');
    for (const [party, company, item] of [[PARTY_A, companyA, ITEM_A], [PARTY_B, companyB, ITEM_B]] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Academia Pix Automático Ltda', 'dono', 'dono', 'dono')`, [party, tenantId, company],
      );
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Mensalidade', $4, 1000.00, 'dono')`,
        [item, tenantId, company, `SKU-FIX15-${randomUUID()}`],
      );
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await db?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.fin_pix_mandates WHERE tenant_id = $1', [tenantId]);
    await admin.query("DELETE FROM public.scheduler_leases WHERE lease_key LIKE $1", [`recurring-billing:${tenantId}:%`]);
    for (const nameOf of ['recurring_billing_runs', 'sales_contract_billings', 'sales_contract_adjustments', 'sales_contract_items', 'sales_contracts', 'commission_entries']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await deleteLedgerDataOfTenant(admin, tenantId);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks'", [tenantId]);
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
  }

  /** Contrato ativo (como o da tela: antecedência 0), mensal no dia 10, R$ 1.000,00, gravado pelo migrador. */
  async function contract(company = companyA): Promise<string> {
    contractNumber += 1;
    const id = randomUUID();
    const [party, item] = company === companyA ? [PARTY_A, ITEM_A] : [PARTY_B, ITEM_B];
    await admin.query(
      `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode,
         payment_method, generate_days_before, billings_generated, next_billing_date, activated_at, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'ativo', 'mensal', 10, '2027-01-10', 'sem_fim', 'pix', 0, 0, '2027-01-10', now(), $6, $6, $6)`,
      [id, tenantId, company, contractNumber, party, OWNER],
    );
    await admin.query(
      `INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
       VALUES ($1, $2, $3, 1, $4, 'Mensalidade', 1, 1000.00)`, [tenantId, company, id, item],
    );
    return id;
  }

  /** Mandato pelo caminho de estados do banco (criando → aguardando → ativa); devolve o id. */
  async function activeMandate(contractId: string, company = companyA): Promise<string> {
    const id = randomUUID();
    const party = company === companyA ? PARTY_A : PARTY_B;
    await admin.query(
      `INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, frequency, start_date, idempotency_key, created_by)
       VALUES ($1, $2, $3, $4, $5, 'pix_bcb', 'mensal', '2027-01-10', $6, 'user-fix15')`, [id, tenantId, company, contractId, party, `fix15-${id}`],
    );
    await admin.query(
      `UPDATE public.fin_pix_mandates SET status = 'aguardando_autorizacao', provider_mandate_id = $2, authorization_payload = 'br-code-de-teste' WHERE id = $1`,
      [id, `RR${id.replaceAll('-', '').slice(0, 20)}`],
    );
    await admin.query("UPDATE public.fin_pix_mandates SET status = 'ativa', authorized_at = now() WHERE id = $1", [id]);
    return id;
  }

  async function revoke(mandateId: string): Promise<void> {
    await admin.query("UPDATE public.fin_pix_mandates SET status = 'cancelada', cancelled_at = now(), cancel_reason = 'revogado pelo cliente', cancelled_by = 'user-fix15' WHERE id = $1", [mandateId]);
  }

  async function billings(contractId: string): Promise<Array<{ competence: string; due: string; amount: string; issue: string }>> {
    const { rows } = await admin.query<{ competence: string; due: string; amount: string; issue: string }>(
      `SELECT b.competence, b.due_date::text AS due, b.amount::text AS amount, d.issue_date::text AS issue
         FROM public.sales_contract_billings b
         JOIN public.sales_documents d ON d.tenant_id = b.tenant_id AND d.company_id = b.company_id AND d.id = b.sales_document_id
        WHERE b.tenant_id = $1 AND b.contract_id = $2 ORDER BY b.competence`, [tenantId, contractId],
    );
    return rows;
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }
  const salesOf = (id: string) => count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND contract_id = $2 AND origin = 'contrato' AND status = 'confirmada'`, [tenantId, id]);
  const receivablesOf = (id: string) => count(
    `SELECT count(*) AS n FROM public.sales_receivable_links l JOIN public.sales_documents d ON d.id = l.sale_id WHERE l.tenant_id = $1 AND d.contract_id = $2`, [tenantId, id],
  );

  /** A parcela na janela do Pix Automático, pela MESMA consulta do job `pix-automatico-agendamento`. */
  async function installmentsInWindow(contractId: string, today: string) {
    const repository = new DrizzlePixMandatesRepository(db);
    return db.withTenantScope(scopeA, (tx) => repository.contractInstallments(tx, scopeA, contractId,
      addDays(today, PIX_AUTOMATICO_WINDOW_MIN_DAYS), addDays(today, PIX_AUTOMATICO_WINDOW_MAX_DAYS)));
  }

  it('mandato ativo: a competência sai 10 dias antes, igual em competência, vencimento e valor, e cai na janela do agendamento; revogado volta ao normal', async () => {
    const withMandate = await contract();
    const without = await contract();
    const otherCompany = await contract(companyB);
    const mandate = await activeMandate(withMandate);
    await activeMandate(otherCompany, companyB);
    // A leitura do gerador, na transação da empresa A: só o contrato da A (a B fica fora por filtro e RLS).
    expect([...await db.withTenantScope(scopeA, (tx) => postgresBillingMandates.contractsWithActiveMandate(tx, scopeA))]).toEqual([withMandate]);

    await job().run({ now: at('2026-12-30') });
    expect(await billings(withMandate)).toEqual([]);

    const run = await job().run({ now: at('2026-12-31') });
    expect(run.companies[0]).toMatchObject({ acquired: true, generated: 1, failures: 0, errors: [] });
    await job().run({ now: at('2026-12-31') });
    expect(await billings(withMandate)).toEqual([{ competence: '2027-01', due: '2027-01-10', amount: '1000.00', issue: '2026-12-31' }]);
    expect(await salesOf(withMandate)).toBe(1);
    expect(await receivablesOf(withMandate)).toBe(1);
    expect(await billings(without)).toEqual([]);
    expect(await installmentsInWindow(withMandate, '2026-12-31')).toEqual([expect.objectContaining({ dueDate: '2027-01-10', amountCents: 100_000, paidCents: 0 })]);

    await job().run({ now: at('2027-01-10') });
    expect(await billings(without)).toEqual([{ competence: '2027-01', due: '2027-01-10', amount: '1000.00', issue: '2027-01-10' }]);
    expect(await billings(withMandate)).toHaveLength(1);

    await revoke(mandate);
    await job().run({ now: at('2027-01-31') });
    expect((await billings(withMandate)).map((row) => row.competence)).toEqual(['2027-01']);
    await job().run({ now: at('2027-02-10') });
    expect(await billings(withMandate)).toEqual([
      { competence: '2027-01', due: '2027-01-10', amount: '1000.00', issue: '2026-12-31' },
      { competence: '2027-02', due: '2027-02-10', amount: '1000.00', issue: '2027-02-10' },
    ]);
  }, 120_000);

  it('mandato autorizado depois e job rodando duas vezes: uma cobrança, uma venda e um título por competência', async () => {
    await admin.query(`UPDATE public.sales_contracts SET status = 'encerrado', next_billing_date = NULL WHERE tenant_id = $1 AND status = 'ativo'`, [tenantId]);
    const id = await contract();
    await job().run({ now: at('2026-12-31') });
    expect(await billings(id)).toEqual([]);

    await activeMandate(id);
    await Promise.all([job().run({ now: at('2027-01-02') }), job().run({ now: at('2027-01-02') })]);
    await job().run({ now: at('2027-01-10') });
    expect(await billings(id)).toEqual([{ competence: '2027-01', due: '2027-01-10', amount: '1000.00', issue: '2027-01-02' }]);
    expect(await salesOf(id)).toBe(1);
    expect(await receivablesOf(id)).toBe(1);
  }, 120_000);
});
