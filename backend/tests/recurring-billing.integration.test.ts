import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { BillingGenerationGate, workerGenerationGate } from '../api/src/billing/index.js';
import { PostgresGenerationPauses } from '../api/src/billing/generation-gate/postgres-generation-gate.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter as createSalesReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { postgresDueCompanies, postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { PostgresSchedulerLeaseStore } from '../api/src/scheduling/scheduler-lease.js';
import { validEnv } from './helpers/env.js';
import { assinaturaEmDia } from './helpers/generation-gate.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { GenerationGate } from '../api/src/billing/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { BillingIndexRates, BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { ReceivablesPort } from '../api/src/sales/sales.ports.js';

/*
 * F2-D4 no Postgres real (migrações até 20261202001500_f2_gerador_de_cobrancas.sql, banco descartável
 * dz23_f2_d4), como dz23_app (e dz23_scheduler para a lista de empresas):
 *   - contrato mensal gera exatamente 1 venda (origem contrato), 1 título a receber e 1 cobrança por
 *     competência; repetir não duplica; a cobrança aponta para a venda (FK composta);
 *   - DUAS EXECUÇÕES SIMULTÂNEAS (dois pools, sem lease, para provar o banco) geram uma cobrança por
 *     competência — nenhuma venda nem título a mais;
 *   - com o lease real (scheduler_leases) tomado por outra instância, a empresa é pulada;
 *   - falha ao criar a venda (porta de recebíveis caindo) desfaz a cobrança: nenhuma competência
 *     fantasma, venda nem título; o aviso vai para a caixa de tarefas uma vez;
 *   - reajuste fixo: proposto 15 dias antes (com aviso na caixa de tarefas) e aplicado na competência;
 *   - recurring_billing_runs: empresa B não lê a execução da A; app só lê e insere; FK recusa venda
 *     inexistente; a função das empresas com cobrança é só do agendador e devolve só ids;
 *   - F2-FIX12: pessoa do contrato anonimizada (LGPD) → nada é gerado (cobrança, venda, título) e a
 *     falha do contrato (PARTY_ANONYMIZED) fica no registro da execução e na caixa de tarefas.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const schedulerUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase([
  'TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL',
]);

// F3-C5: os títulos da cobrança vão para o razão (o adaptador de JSON saiu no corte); o razão exige inquilino e
// empresas de verdade (uuid) com os padrões do financeiro.
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const PARTY = randomUUID();
const ANONYMIZED_PARTY = randomUUID();
const ITEM = randomUUID();
const OWNER = 'user-d4-dona';

type PgError = { code?: string; cause?: { code?: string } };

/** Meio-dia em Brasília do dia informado. */
function at(date: string): Date {
  return new Date(`${date}T15:00:00.000Z`);
}

const noIndex: BillingIndexRates = { accumulated12m: async (_index, ending) => ({ missing: [ending] }) };
const alwaysLease: BillingLease = {
  run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }),
};

describeWithDatabase('F2-D4: gerador de cobranças recorrentes no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  const scheduler = new Client({ connectionString: schedulerUrl });
  const databases: DatabaseService[] = [];
  const events: Array<{ event: AuditEvent; inTransaction: boolean }> = [];
  let contractNumber = 0;

  function database(): DatabaseService {
    const created = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_SCHEDULER_URL: schedulerUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '15000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    databases.push(created);
    return created;
  }

  function job(db: DatabaseService, options: { receivables?: ReceivablesPort<DatabaseTransaction>; lease?: BillingLease; index?: BillingIndexRates; generation?: GenerationGate } = {}) {
    const receivables = options.receivables ?? createSalesReceivablesAdapter(db);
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
      audit: async (event, transaction) => { events.push({ event, inTransaction: transaction !== undefined }); },
      indexRates: () => options.index ?? noIndex,
      companies: { list: async () => [scopeA] },
      lease: options.lease ?? alwaysLease,
      generation: options.generation ?? assinaturaEmDia,
    });
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await scheduler.connect();
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'd4');
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Padaria Recorrente Ltda', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Assinatura', $4, 1000.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-D4-${randomUUID()}`],
    );
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    for (const db of databases) await db.shutdown().catch(() => undefined);
    await scheduler.end();
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query("DELETE FROM public.scheduler_leases WHERE lease_key LIKE $1", [`recurring-billing:${tenantId}:%`]);
    for (const nameOf of ['billing_generation_pauses', 'recurring_billing_runs', 'sales_contract_billings', 'sales_contract_adjustments', 'sales_contract_items', 'sales_contracts',
      'commission_entries']) {
      await admin.query(`DELETE FROM public.${nameOf} WHERE tenant_id = $1`, [tenantId]);
    }
    await deleteLedgerDataOfTenant(admin, tenantId);
    await admin.query("DELETE FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks'", [tenantId]);
    // F2-FIX3 (item 7): documentos de venda pelo helper (LOCK NOWAIT e nova tentativa), sem impasse com as outras suítes.
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await deleteLedgerTestCompanies(admin, tenantId);
  }

  /** Contrato ativo gravado pelo migrador (sem RLS): mensal no dia 10, R$ 1.000,00. */
  async function contract(options: { start?: string; next?: string; generated?: number; endCount?: number; adjustment?: { percentBp: number; month: number }; partyId?: string } = {}): Promise<string> {
    // Cada teste olha só o próprio contrato: os dos testes anteriores saem da fila (ativo → encerrado).
    await admin.query(`UPDATE public.sales_contracts SET status = 'encerrado', next_billing_date = NULL WHERE tenant_id = $1 AND status = 'ativo'`, [tenantId]);
    contractNumber += 1;
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode, end_count,
         payment_method, generate_days_before, adjustment_mode, adjustment_percent_bp, adjustment_month, billings_generated, next_billing_date, activated_at, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'ativo', 'mensal', 10, $6, $7, $8, 'pix', 0, $9, $10, $11, $12, $13, now(), $14, $14, $14)`,
      [id, tenantId, companyA, contractNumber, options.partyId ?? PARTY, options.start ?? '2027-01-10', options.endCount ? 'n_vezes' : 'sem_fim', options.endCount ?? null,
        options.adjustment ? 'percentual_fixo' : null, options.adjustment?.percentBp ?? null, options.adjustment?.month ?? null,
        options.generated ?? 0, options.next ?? options.start ?? '2027-01-10', OWNER],
    );
    await admin.query(
      `INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
       VALUES ($1, $2, $3, 1, $4, 'Assinatura mensal', 1, 1000.00)`, [tenantId, companyA, id, ITEM],
    );
    return id;
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n ?? 0);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }
  const pgCode = (error: PgError) => error.code ?? error.cause?.code;

  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work();
      await app.query('COMMIT');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const salesOf = (id: string) => count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND contract_id = $2 AND origin = 'contrato' AND kind = 'venda' AND status = 'confirmada'`, [tenantId, id]);
  const receivablesOf = (id: string) => count(
    `SELECT count(*) AS n FROM public.sales_receivable_links l JOIN public.sales_documents d ON d.id = l.sale_id WHERE l.tenant_id = $1 AND d.contract_id = $2`, [tenantId, id],
  );
  const billingsOf = (id: string) => count(`SELECT count(*) AS n FROM public.sales_contract_billings WHERE tenant_id = $1 AND contract_id = $2`, [tenantId, id]);

  it('mensal: 1 venda, 1 título e 1 cobrança por competência; repetir não duplica; a cobrança aponta para a venda', async () => {
    const id = await contract();
    const db = database();
    const first = await job(db).run({ now: at('2027-01-10') });
    expect(first.companies[0]).toMatchObject({ acquired: true, generated: 1, failures: 0 });
    await job(db).run({ now: at('2027-01-10') });
    expect(await salesOf(id)).toBe(1);
    expect(await receivablesOf(id)).toBe(1);
    expect(await billingsOf(id)).toBe(1);
    const { rows: [billing] } = await admin.query<{ competence: string; amount: string; sales_document_id: string; total: string }>(
      `SELECT b.competence, b.amount::text, b.sales_document_id::text, d.total::text FROM public.sales_contract_billings b
         JOIN public.sales_documents d ON d.tenant_id = b.tenant_id AND d.company_id = b.company_id AND d.id = b.sales_document_id
        WHERE b.tenant_id = $1 AND b.contract_id = $2`, [tenantId, id],
    );
    expect(billing).toMatchObject({ competence: '2027-01', amount: '1000.00', total: '1000.00' });
    const { rows: [state] } = await admin.query<{ status: string; billings_generated: number; next: string }>(
      `SELECT status, billings_generated, next_billing_date::text AS next FROM public.sales_contracts WHERE id = $1`, [id],
    );
    expect(state).toMatchObject({ status: 'ativo', billings_generated: 1, next: '2027-02-10' });
    expect(await count(`SELECT count(*) AS n FROM public.recurring_billing_runs WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA])).toBeGreaterThanOrEqual(2);
    expect(events.filter((entry) => entry.event.action === 'contract.billing.generate').every((entry) => entry.inTransaction)).toBe(true);
  }, 60_000);

  it('DUAS EXECUÇÕES SIMULTÂNEAS (duas conexões, sem lease) geram uma cobrança por competência', async () => {
    const id = await contract({ start: '2027-01-10' });
    const [left, right] = [database(), database()];
    const results = await Promise.all([job(left).run({ now: at('2027-05-10') }), job(right).run({ now: at('2027-05-10') })]);
    expect(results.flatMap((result) => result.companies.map((company) => company.failures))).toEqual([0, 0]);
    expect(results.reduce((total, result) => total + result.companies[0]!.generated, 0)).toBe(5);
    expect(await billingsOf(id)).toBe(5);
    expect(await salesOf(id)).toBe(5);
    expect(await receivablesOf(id)).toBe(5);
    const { rows } = await admin.query<{ competence: string; n: string }>(
      `SELECT competence, count(*)::text AS n FROM public.sales_contract_billings WHERE tenant_id = $1 AND contract_id = $2 GROUP BY competence ORDER BY competence`, [tenantId, id],
    );
    expect(rows.map((row) => [row.competence, row.n])).toEqual([['2027-01', '1'], ['2027-02', '1'], ['2027-03', '1'], ['2027-04', '1'], ['2027-05', '1']]);
    const { rows: [state] } = await admin.query<{ billings_generated: number; next: string }>(
      `SELECT billings_generated, next_billing_date::text AS next FROM public.sales_contracts WHERE id = $1`, [id],
    );
    expect(state).toMatchObject({ billings_generated: 5, next: '2027-06-10' });
  }, 120_000);

  it('sem assinatura não gera venda; na volta mostra o contrato e só gera com a confirmação', async () => {
    const id = await contract({ start: '2027-01-10' });
    const db = database();
    // A leitura de verdade do worker: esta empresa não tem assinatura nenhuma.
    const semAssinatura = workerGenerationGate(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl })), db);
    for (const day of ['2027-01-10', '2027-02-10']) {
      expect((await job(db, { generation: semAssinatura }).run({ now: at(day) })).companies[0]).toMatchObject({ generated: 0, failures: 0 });
    }
    expect([await salesOf(id), await billingsOf(id), await receivablesOf(id)]).toEqual([0, 0, 0]);

    const pauses = new PostgresGenerationPauses(db);
    const voltou = new BillingGenerationGate({ licenses: { generationAccess: async () => ({ allowed: true }) }, pauses });
    expect((await job(db, { generation: voltou }).run({ now: at('2027-02-11') })).companies[0]).toMatchObject({ generated: 0, failures: 0 });
    expect(await voltou.list(scopeA, '2027-02-11')).toMatchObject({ paused: false, items: [{ kind: 'contrato', id, dueDate: '2027-01-10' }] });
    expect((await voltou.list({ tenantId, companyId: companyB }, '2027-02-11')).items).toEqual([]);
    const { rows: avisos } = await admin.query<{ kind: string }>(`SELECT data ->> 'kind' AS kind FROM public.workspace_records WHERE tenant_id = $1 AND data ->> 'type' = 'assinatura_aviso' ORDER BY 1`, [tenantId]);
    expect(avisos.map((row) => row.kind)).toEqual(['parou', 'voltou']);

    expect((await voltou.confirm(scopeA, { now: at('2027-02-11'), today: '2027-02-11', actorId: OWNER, items: [{ kind: 'contrato', id }] }))?.items).toEqual([]);
    expect((await job(db, { generation: voltou }).run({ now: at('2027-02-11') })).companies[0]).toMatchObject({ generated: 2, failures: 0 });
    expect([await salesOf(id), await billingsOf(id)]).toEqual([2, 2]);
  }, 60_000);

  it('lease real tomado por outra instância → a empresa é pulada (nada gerado)', async () => {
    const id = await contract({ start: '2027-01-10' });
    const db = database();
    const store = new PostgresSchedulerLeaseStore(db);
    const other = await store.claim(`recurring-billing:${tenantId}:${companyA}`, 'outra-instancia', 60_000);
    expect(other).toBeDefined();
    try {
      const result = await postgresRecurringBillingJob({
        database: db,
        sales: new SalesService<DatabaseTransaction>({
          store: postgresSalesStore(db), lookups: postgresSalesLookups(db), receivables: createSalesReceivablesAdapter(db),
          commissions: new CommissionsService(drizzleCommissionStore(db), { receivables: createSalesReceivablesAdapter(db) }), inventory: new NoopInventoryPort<DatabaseTransaction>(),
        }),
        audit: async () => undefined,
        indexRates: () => noIndex,
        companies: { list: async () => [scopeA] },
        generation: assinaturaEmDia,
      }).run({ now: at('2027-01-10') });
      expect(result.companies).toEqual([expect.objectContaining({ ...scopeA, acquired: false })]);
      expect(await billingsOf(id)).toBe(0);
    } finally {
      await store.release(other!);
    }
  }, 60_000);

  it('falha ao criar a venda desfaz a cobrança (nenhuma competência fantasma) e avisa uma vez', async () => {
    const id = await contract({ start: '2027-01-10' });
    const db = database();
    const real = createSalesReceivablesAdapter(db);
    const failing: ReceivablesPort<DatabaseTransaction> = {
      createForSale: async () => { throw new Error('financeiro fora do ar'); },
      cancelForSale: (tx, input) => real.cancelForSale(tx, input),
      statusForSale: (scope, saleId, tx) => real.statusForSale(scope, saleId, tx),
      openAmountForParty: (scope, partyId) => real.openAmountForParty(scope, partyId),
      transferOwner: (tx, input) => real.transferOwner(tx, input),
    };
    const failed = await job(db, { receivables: failing }).run({ now: at('2027-01-10') });
    const own = failed.companies[0]!.errors.filter((error) => error.contractId === id);
    expect(own).toEqual([{ contractId: id, competence: '2027-01', code: 'BILLING_FAILED' }]);
    expect(await billingsOf(id)).toBe(0);
    expect(await salesOf(id)).toBe(0);
    const { rows: [state] } = await admin.query<{ billings_generated: number; next: string }>(
      `SELECT billings_generated, next_billing_date::text AS next FROM public.sales_contracts WHERE id = $1`, [id],
    );
    expect(state).toMatchObject({ billings_generated: 0, next: '2027-01-10' });
    await job(db, { receivables: failing }).run({ now: at('2027-01-10') });
    expect(await count(`SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data ->> 'contractId' = $2 AND data ->> 'kind' = 'cobranca_falhou'`, [tenantId, id])).toBe(1);
    const { rows: [run] } = await admin.query<{ status: string; failures: number }>(
      `SELECT status, failures FROM public.recurring_billing_runs WHERE tenant_id = $1 AND company_id = $2 ORDER BY started_at DESC, created_at DESC LIMIT 1`, [tenantId, companyA],
    );
    expect(run?.failures).toBeGreaterThanOrEqual(1);
    // Sem a falha, a próxima execução gera normalmente.
    await job(db).run({ now: at('2027-01-10') });
    expect(await billingsOf(id)).toBe(1);
    expect(await salesOf(id)).toBe(1);
  }, 60_000);

  it('F2-FIX12: pessoa do contrato anonimizada → não gera cobrança, venda nem título; a falha do contrato fica registrada e avisada uma vez', async () => {
    // Estado que a anonimização recusa (contrato ativo bloqueia): gravado direto, para provar a defesa do gerador.
    // A pessoa continua "cliente ativo" aqui de propósito: só a defesa nova impede a cobrança.
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, anonymized_at)
       VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Titular anonimizado LGPD-2027-000001', 'dono', 'dono', 'dono', now())
       ON CONFLICT DO NOTHING`, [ANONYMIZED_PARTY, tenantId, companyA],
    );
    const id = await contract({ start: '2027-01-10', partyId: ANONYMIZED_PARTY });
    const db = database();
    const result = await job(db).run({ now: at('2027-01-10') });
    expect(result.companies[0]!.errors.filter((error) => error.contractId === id)).toEqual([{ contractId: id, competence: '2027-01', code: 'PARTY_ANONYMIZED' }]);
    expect(await billingsOf(id)).toBe(0);
    expect(await salesOf(id)).toBe(0);
    expect(await receivablesOf(id)).toBe(0);
    const { rows: [state] } = await admin.query<{ status: string; billings_generated: number; next: string }>(
      `SELECT status, billings_generated, next_billing_date::text AS next FROM public.sales_contracts WHERE id = $1`, [id],
    );
    expect(state).toMatchObject({ status: 'ativo', billings_generated: 0, next: '2027-01-10' });
    await job(db).run({ now: at('2027-01-11') });
    expect(await billingsOf(id)).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data ->> 'contractId' = $2 AND data ->> 'kind' = 'cobranca_falhou'`, [tenantId, id])).toBe(1);
    const { rows: [run] } = await admin.query<{ errors: unknown }>(
      `SELECT errors FROM public.recurring_billing_runs WHERE tenant_id = $1 AND company_id = $2 ORDER BY started_at DESC, created_at DESC LIMIT 1`, [tenantId, companyA],
    );
    expect(run?.errors).toEqual(expect.arrayContaining([{ contractId: id, competence: '2027-01', code: 'PARTY_ANONYMIZED' }]));
  }, 60_000);

  it('reajuste fixo: proposto 15 dias antes (aviso na caixa de tarefas) e aplicado na competência', async () => {
    const id = await contract({ start: '2027-01-10', next: '2028-01-10', generated: 11, adjustment: { percentBp: 1000, month: 1 } });
    const db = database();
    await job(db).run({ now: at('2027-12-26') });
    const { rows: [proposed] } = await admin.query<{ status: string; accumulated: string; before: string; after: string }>(
      `SELECT status, accumulated_percent::text AS accumulated, before_amount::text AS before, after_amount::text AS after FROM public.sales_contract_adjustments WHERE contract_id = $1`, [id],
    );
    expect(proposed).toMatchObject({ status: 'proposto', accumulated: '10.000000', before: '1000.00', after: '1100.00' });
    expect(await count(`SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data ->> 'contractId' = $2 AND data ->> 'kind' = 'reajuste_proposto' AND data ->> 'ownerId' = $3`, [tenantId, id, OWNER])).toBe(1);

    await job(db).run({ now: at('2028-01-10') });
    const { rows: [applied] } = await admin.query<{ status: string }>(`SELECT status FROM public.sales_contract_adjustments WHERE contract_id = $1`, [id]);
    expect(applied?.status).toBe('aplicado');
    const { rows: [sale] } = await admin.query<{ total: string }>(
      `SELECT d.total::text FROM public.sales_contract_billings b JOIN public.sales_documents d ON d.id = b.sales_document_id WHERE b.contract_id = $1 AND b.competence = '2028-01'`, [id],
    );
    expect(sale?.total).toBe('1100.00');
    const { rows: [item] } = await admin.query<{ price: string }>(`SELECT unit_price::text AS price FROM public.sales_contract_items WHERE contract_id = $1`, [id]);
    expect(item?.price).toBe('1100.00');
  }, 60_000);

  it('RLS e privilégio: B não lê execução da A; app só lê e insere; FK recusa venda inexistente; função só do agendador', async () => {
    const id = await contract({ start: '2027-01-10' });
    await job(database()).run({ now: at('2027-01-10') });
    expect(await asApp(companyA, async () => (await app.query('SELECT id FROM public.recurring_billing_runs')).rows.length)).toBeGreaterThan(0);
    expect(await asApp(companyB, async () => (await app.query('SELECT id FROM public.recurring_billing_runs')).rows.length)).toBe(0);
    const update = await errorOf(asApp(companyA, () => app.query("UPDATE public.recurring_billing_runs SET status = 'falhou'")));
    expect(pgCode(update)).toBe('42501');
    const remove = await errorOf(asApp(companyA, () => app.query('DELETE FROM public.recurring_billing_runs')));
    expect(pgCode(remove)).toBe('42501');
    const foreignRun = await errorOf(asApp(companyB, () => app.query(
      `INSERT INTO public.recurring_billing_runs (tenant_id, company_id, run_date, started_at, finished_at, status, holder_id, fencing_token)
       VALUES ($1, $2, '2027-01-10', now(), now(), 'concluida', 'h', 1)`, [tenantId, companyA],
    )));
    expect(pgCode(foreignRun)).toBe('42501');

    const fake = await errorOf(asApp(companyA, () => app.query(
      'UPDATE public.sales_contract_billings SET sales_document_id = $1 WHERE contract_id = $2', [randomUUID(), id],
    )));
    expect(pgCode(fake)).toBe('23503');

    const appCall = await errorOf(app.query("SELECT * FROM dz23_private.recurring_billing_due_companies('2027-12-31')"));
    expect(pgCode(appCall)).toBe('42501');
    const { rows } = await scheduler.query<Record<string, string>>("SELECT * FROM dz23_private.recurring_billing_due_companies('2030-12-31')");
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0]!).sort()).toEqual(['company_id', 'tenant_id']);
    expect(rows).toContainEqual({ tenant_id: tenantId, company_id: companyA });
    const listed = await postgresDueCompanies(database().getSchedulerClient()).list('2030-12-31', tenantId);
    expect(listed).toEqual([scopeA]);
  }, 60_000);
});
