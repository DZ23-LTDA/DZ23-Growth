import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter as createSalesReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { postgresDueCompanies, postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { ContractsService, postgresContractLookups, postgresContractsStore, postgresIndexProjection } from '../api/src/recurring-contracts/contracts.service.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { assinaturaEmDia } from './helpers/generation-gate.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { createLedgerTestCompanies, deleteLedgerDataOfTenant, deleteLedgerTestCompanies } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { BillingIndexRates, BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { ReceivablesPort } from '../api/src/sales/sales.ports.js';

/*
 * FIX-REV-C 1B-2 no Postgres real, com o gerador de cobranças rodando DE VERDADE entre a leitura e a gravação de quem mexe no
 * contrato (dois pools, como dz23_app): nada para de cobrar em silêncio e nada é cobrado em dobro. Dados SINTETICOS.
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
const ITEM = randomUUID();
const OWNER = 'user-dona-SINTETICO';

/** Meio-dia em Brasília do dia informado. */
function at(date: string): Date {
  return new Date(`${date}T15:00:00.000Z`);
}

const noIndex: BillingIndexRates = { accumulated12m: async (_index, ending) => ({ missing: [ending] }) };
const alwaysLease: BillingLease = {
  run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }),
};

describeWithDatabase('FIX-REV-C: contrato recorrente não para nem dobra (PostgreSQL)', () => {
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

  function job(db: DatabaseService, options: { receivables?: ReceivablesPort<DatabaseTransaction>; lease?: BillingLease; index?: BillingIndexRates } = {}) {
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
      generation: assinaturaEmDia,
    });
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await scheduler.connect();
    await cleanup();
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'fix-rev-c');
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Padaria Recorrente SINTETICO', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Assinatura', $4, 1000.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-REVC-${randomUUID()}`],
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
    for (const nameOf of ['recurring_billing_runs', 'sales_contract_billings', 'sales_contract_adjustments', 'sales_contract_items', 'sales_contracts',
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

  const salesOf = (id: string) => count(`SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND contract_id = $2 AND origin = 'contrato' AND kind = 'venda' AND status = 'confirmada'`, [tenantId, id]);
  const receivablesOf = (id: string) => count(
    `SELECT count(*) AS n FROM public.sales_receivable_links l JOIN public.sales_documents d ON d.id = l.sale_id WHERE l.tenant_id = $1 AND d.contract_id = $2`, [tenantId, id],
  );
  const billingsOf = (id: string) => count(`SELECT count(*) AS n FROM public.sales_contract_billings WHERE tenant_id = $1 AND contract_id = $2`, [tenantId, id]);

  const run = (date: string) => job(database()).run({ now: at(date) });
  const stateOf = async (id: string) => (await admin.query('SELECT status, billings_generated, next_billing_date::text AS next, end_date::text AS end_date FROM public.sales_contracts WHERE id = $1', [id])).rows[0];
  const competencesOf = async (id: string) => (await admin.query("SELECT competence::text AS c FROM public.sales_contract_billings WHERE tenant_id = $1 AND contract_id = $2 ORDER BY 1", [tenantId, id])).rows.map((row) => String(row.c).slice(0, 7));
  const noticesOf = (id: string) => count("SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data::text LIKE '%' || $2 || '%' AND data::text LIKE '%acertada%'", [tenantId, id]);
  /** Uma cobrança, uma venda e um título por competência. */
  async function expectOneEach(id: string, competences: string[]): Promise<void> {
    expect(await competencesOf(id)).toEqual(competences);
    expect([await billingsOf(id), await salesOf(id), await receivablesOf(id)]).toEqual([competences.length, competences.length, competences.length]);
  }

  /** Serviço cujo primeiro `listBillings` só devolve depois que o gerador rodou e gravou (a corrida da revisão). */
  function serviceRacing(date: string) {
    const db = database();
    const store = postgresContractsStore(db);
    const original = store.repository.listBillings.bind(store.repository);
    let generated = 0;
    store.repository.listBillings = async (...args: Parameters<typeof original>) => {
      const rows = await original(...args);
      if (generated === 0) generated = (await run(date)).companies[0]!.generated;
      return rows;
    };
    const service = new ContractsService({ store, lookups: postgresContractLookups(db), indexProjection: postgresIndexProjection(db), now: () => at(date) });
    return { service, generated: () => generated };
  }
  const ctx = { scope: scopeA, actorId: OWNER, audit: async () => undefined, authorize: () => undefined };

  it('encerrar com data futura enquanto o gerador cobra: 409, a data continua a do gerador, a nova tentativa vale e os meses seguintes são cobrados', async () => {
    const id = await contract();
    const racing = serviceRacing('2027-01-10');
    await expect(racing.service.end(ctx, id, { date: '2027-12-31' })).rejects.toMatchObject({ code: 'CONTRACT_CHANGED', statusCode: 409 });
    expect(racing.generated()).toBe(1);
    expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2027-02-10', billings_generated: 1 });
    // Recarregou e tentou de novo: agora vale.
    await racing.service.end(ctx, id, { date: '2027-12-31' });
    expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2027-02-10' });
    for (const date of ['2027-01-11', '2027-02-10', '2027-03-10']) await run(date);
    await expectOneEach(id, ['2027-01', '2027-02', '2027-03']);
  }, 90_000);

  it('contrato que já estava parado: a próxima execução acerta a data, avisa uma vez, cobra o que venceu e não dobra o mês cobrado', async () => {
    const id = await contract();
    await run('2027-01-10');
    // O estado que o defeito deixava: ativo, janeiro cobrado e a próxima data ainda em janeiro.
    await admin.query("UPDATE public.sales_contracts SET next_billing_date = '2027-01-10' WHERE id = $1", [id]);
    // É achado pela lista normal do robô: próxima data vencida.
    expect(await postgresDueCompanies(database().getSchedulerClient()).list('2027-03-10', tenantId)).toContainEqual(expect.objectContaining({ companyId: companyA }));
    const report = (await run('2027-03-10')).companies[0]!;
    expect(report).toMatchObject({ generated: 2, failures: 0 });
    expect(report.errors).toContainEqual(expect.objectContaining({ contractId: id, competence: '2027-01', code: 'NEXT_BILLING_DATE_REPAIRED' }));
    await expectOneEach(id, ['2027-01', '2027-02', '2027-03']);
    expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2027-04-10', billings_generated: 3 });
    await run('2027-03-11');
    expect(await noticesOf(id)).toBe(1);
    await expectOneEach(id, ['2027-01', '2027-02', '2027-03']);
  }, 90_000);

  it('FIX-AUD-W8: cobrança do mês cancelada: a data não anda, nada é cobrado, o dono é avisado uma vez; suspender e retomar volta a cobrar', async () => {
    const id = await contract();
    await run('2027-01-10');
    await admin.query("UPDATE public.sales_contract_billings SET status = 'cancelada' WHERE tenant_id = $1 AND contract_id = $2", [tenantId, id]);
    await admin.query("UPDATE public.sales_contracts SET next_billing_date = '2027-01-10' WHERE id = $1", [id]);
    const cancelledNotices = () => count("SELECT count(*) AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data::text LIKE '%' || $2 || '%' AND data::text LIKE '%está cancelada%'", [tenantId, id]);
    for (const date of ['2027-01-11', '2027-03-10']) {
      const report = (await run(date)).companies[0]!;
      expect(report).toMatchObject({ generated: 0, failures: 1 });
      expect(report.errors).toContainEqual(expect.objectContaining({ contractId: id, competence: '2027-01', code: 'BILLING_COMPETENCE_CANCELLED' }));
      expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2027-01-10', billings_generated: 1 });
      await expectOneEach(id, ['2027-01']);
      expect([await cancelledNotices(), await noticesOf(id)]).toEqual([1, 0]);
    }
    const db = database();
    const service = new ContractsService({ store: postgresContractsStore(db), lookups: postgresContractLookups(db), indexProjection: postgresIndexProjection(db), now: () => at('2027-03-11') });
    await service.suspend(ctx, id);
    await service.resume(ctx, id);
    expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2027-04-10' });
    await run('2027-04-10');
    await expectOneEach(id, ['2027-01', '2027-04']);
  }, 90_000);

  it('duas execuções ao mesmo tempo sobre o contrato parado: uma cobrança, uma venda e um título por competência', async () => {
    for (let round = 0; round < 3; round += 1) {
      const id = await contract();
      await run('2027-01-10');
      await admin.query("UPDATE public.sales_contracts SET next_billing_date = '2027-01-10' WHERE id = $1", [id]);
      const reports = await Promise.all([run('2027-03-10'), run('2027-03-10')]);
      expect(reports.reduce((sum, report) => sum + report.companies[0]!.generated, 0)).toBe(2);
      expect(reports.flatMap((report) => report.companies[0]!.errors).filter((error) => error.code === 'BILLING_CONTRACT_BUSY')).toEqual([]);
      await expectOneEach(id, ['2027-01', '2027-02', '2027-03']);
      expect(await stateOf(id)).toMatchObject({ next: '2027-04-10', billings_generated: 3 });
      expect(await noticesOf(id)).toBe(1);
    }
  }, 180_000);

  const priceOf = async (id: string) => (await admin.query<{ price: string }>('SELECT unit_price::text AS price FROM public.sales_contract_items WHERE contract_id = $1', [id])).rows.map((row) => row.price);
  const edits = {
    itens: { items: [{ itemId: ITEM, description: 'Assinatura mensal editada', quantity: '1', unitPriceCents: 100_000 }] },
    desconto: { discount: { type: 'valor' as const, value: 5_000 } },
    observação: { notes: 'Anotação SINTETICO' },
  };

  it.each(Object.entries(edits))('editar %s enquanto o robô aplica o reajuste: 409, o reajuste fica; a nova tentativa vale', async (field, command) => {
    const id = await contract({ start: '2027-01-10', next: '2028-01-10', generated: 11, adjustment: { percentBp: 1000, month: 1 } });
    await run('2027-12-26');
    const db = database();
    const store = postgresContractsStore(db);
    const read = store.repository.get.bind(store.repository);
    const versionNow = async () => (await read(scopeA, id))!.version;
    const version = await versionNow();
    let applied = 0;
    let first = true;
    store.repository.get = async (...args: Parameters<typeof read>) => {
      const seen = await read(...args);
      if (first) { first = false; applied = (await run('2028-01-10')).companies[0]!.applied; }
      return seen;
    };
    const service = new ContractsService({ store, lookups: postgresContractLookups(db), indexProjection: postgresIndexProjection(db), now: () => at('2028-01-10') });
    await expect(service.update(ctx, id, { ...command, version })).rejects.toMatchObject({ code: 'CONTRACT_CHANGED', statusCode: 409 });
    expect(applied).toBe(1);
    expect(await priceOf(id)).toEqual(['1100.00']);
    expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2028-02-10', billings_generated: 12 });
    // Recarregou e salvou de novo: a edição entra sobre o contrato já reajustado.
    await service.update(ctx, id, { ...command, version: await versionNow() });
    expect(await priceOf(id)).toEqual([field === 'itens' ? '1000.00' : '1100.00']);
    await expectOneEach(id, ['2028-01']);
  }, 90_000);

  it('duas pessoas editando ao mesmo tempo: uma grava, a outra recebe 409 (nenhuma mudança some calada)', async () => {
    const id = await contract();
    const [left, right] = [database(), database()].map((db) => new ContractsService({ store: postgresContractsStore(db), lookups: postgresContractLookups(db), indexProjection: postgresIndexProjection(db), now: () => at('2027-01-05') }));
    const { version } = (await postgresContractsStore(database()).repository.get(scopeA, id))!;
    // As duas leem antes de qualquer uma gravar: a linha fica travada até as duas estarem à espera.
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM public.sales_contracts WHERE id = $1 FOR UPDATE', [id]);
    const pending = Promise.allSettled([left!.update(ctx, id, { ...edits.itens, version }), right!.update(ctx, id, { ...edits.desconto, version })]);
    const waiting = async () => count(`SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid())`, []);
    for (let tries = 0; tries < 100 && await waiting() < 2; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(await waiting()).toBe(2);
    await admin.query('COMMIT');
    const results = await pending;
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'CONTRACT_CHANGED', statusCode: 409 } });
  }, 60_000);

  it('encerrar e gerar ao mesmo tempo, sem ordem combinada: o contrato nunca fica parado nem dobra', async () => {
    for (let round = 0; round < 6; round += 1) {
      const id = await contract();
      const db = database();
      const service = new ContractsService({ store: postgresContractsStore(db), lookups: postgresContractLookups(db), indexProjection: postgresIndexProjection(db), now: () => at('2027-01-10') });
      const [ended] = await Promise.allSettled([service.end(ctx, id, { date: '2027-12-31' }), run('2027-01-10')]);
      if (ended.status === 'rejected') expect(ended.reason).toMatchObject({ code: 'CONTRACT_CHANGED' });
      await run('2027-01-11');
      await run('2027-02-10');
      await expectOneEach(id, ['2027-01', '2027-02']);
      expect(await stateOf(id)).toMatchObject({ status: 'ativo', next: '2027-03-10', billings_generated: 2 });
    }
  }, 180_000);
});
