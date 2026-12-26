import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ContractAdjustmentService, postgresAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter as createSalesReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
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
 * FIX-REV-D no Postgres real (pools próprios, como dz23_app), com o gerador rodando DE VERDADE: a tela que leu o contrato antes do
 * reajuste não volta o preço antigo; a comparação usa os microssegundos do banco; editar o percentual e aplicar o reajuste ao mesmo
 * tempo não trava nem perde nada. Dados SINTETICOS.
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

describeWithDatabase('FIX-REV-D: a versão lida do contrato (PostgreSQL)', () => {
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
    await createLedgerTestCompanies(admin, tenantId, [companyA, companyB], 'fix-rev-d');
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Padaria Recorrente SINTETICO', 'dono', 'dono', 'dono')`, [PARTY, tenantId, companyA],
    );
    await admin.query(
      `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Assinatura', $4, 1000.00, 'dono')`,
      [ITEM, tenantId, companyA, `SKU-REVD-${randomUUID()}`],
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

  const run = (date: string) => job(database()).run({ now: at(date) });

  const ctx = { scope: scopeA, actorId: OWNER, audit: async () => undefined, authorize: () => undefined };
  const contracts = (date: string) => {
    const db = database();
    return new ContractsService({ store: postgresContractsStore(db), lookups: postgresContractLookups(db), indexProjection: postgresIndexProjection(db), now: () => at(date) });
  };
  const adjustments = () => new ContractAdjustmentService({ store: postgresContractsStore(database()), locks: postgresAdjustmentLocks });
  const rowOf = async (id: string) => (await admin.query<{ price: string; next: string; status: string }>(
    `SELECT i.unit_price::text AS price, c.next_billing_date::text AS next, c.status FROM public.sales_contracts c
       JOIN public.sales_contract_items i ON i.contract_id = c.id WHERE c.id = $1`, [id])).rows[0]!;
  const yearly = () => contract({ start: '2027-01-10', next: '2028-01-10', generated: 11, adjustment: { percentBp: 1000, month: 1 } });
  const oldItems = { items: [{ itemId: ITEM, description: 'Assinatura mensal', quantity: '1', unitPriceCents: 100_000 }] };
  const changed = { code: 'CONTRACT_CHANGED', statusCode: 409 };
  /** Espera `count` sessões paradas numa trava deste banco. */
  async function untilWaiting(count: number): Promise<void> {
    const waiting = async () => {
      // Dentro da transação o Postgres congela a foto de `pg_stat_activity`: limpar a cada olhada.
      await admin.query('SELECT pg_stat_clear_snapshot()');
      return Number((await admin.query<{ n: string }>(
        `SELECT count(DISTINCT l.pid) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.datname = current_database() AND NOT l.granted`)).rows[0]!.n);
    };
    for (let tries = 0; tries < 100 && await waiting() < count; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(await waiting()).toBe(count);
  }

  it.each([['itens', oldItems], ['desconto', { discount: { type: 'valor' as const, value: 5_000 } }]] as const)(
    'tela aberta antes do reajuste salva %s: 409 com o preço atual; o preço reajustado e a próxima data ficam', async (_field, command) => {
      const id = await yearly();
      await run('2027-12-26');
      const service = contracts('2028-01-10');
      const seen = (await service.get(scopeA, id))!;
      expect((await run('2028-01-10')).companies[0]).toMatchObject({ applied: 1, generated: 1 });
      await expect(service.update(ctx, id, { ...command, version: seen.version })).rejects.toMatchObject({
        ...changed, details: { changedBy: 'cobranca_automatica', current: { amountCents: 110_000, nextBillingDate: '2028-02-10' } },
      });
      await expect(service.update(ctx, id, command)).rejects.toMatchObject({ code: 'CONTRACT_VERSION_REQUIRED', statusCode: 400 });
      expect(await rowOf(id)).toEqual({ price: '1100.00', next: '2028-02-10', status: 'ativo' });
    }, 90_000);

  it('tela aberta antes da cobrança suspende ou encerra: 409, a próxima data não volta', async () => {
    const id = await contract();
    const service = contracts('2027-01-10');
    const { version } = (await service.get(scopeA, id))!;
    await run('2027-01-10');
    await expect(service.suspend(ctx, id, { version })).rejects.toMatchObject(changed);
    await expect(service.end(ctx, id, { date: '2027-12-31', version })).rejects.toMatchObject(changed);
    expect(await rowOf(id)).toMatchObject({ next: '2027-02-10', status: 'ativo' });
  }, 60_000);

  it('reajuste e edição ao mesmo tempo, sem ordem combinada: o preço nunca volta por cima do reajuste', async () => {
    for (let round = 0; round < 6; round += 1) {
      const id = await yearly();
      await run('2027-12-26');
      const service = contracts('2028-01-10');
      const { version } = (await service.get(scopeA, id))!;
      const [edited, report] = await Promise.allSettled([service.update(ctx, id, { items: [{ ...oldItems.items[0]!, unitPriceCents: 200_000 }], version }), run('2028-01-10')]);
      expect(report.status).toBe('fulfilled');
      if (edited.status === 'rejected') expect(edited.reason).toMatchObject(changed);
      // Editou antes: o robô reajusta o preço novo. Editou depois: recusado, fica o antigo reajustado.
      expect((await rowOf(id)).price).toBe(edited.status === 'fulfilled' ? '2200.00' : '1100.00');
    }
  }, 180_000);

  it('duas telas com a mesma versão, as duas esperando a trava: uma grava, a outra recebe 409', async () => {
    const id = await contract();
    const [left, right] = [contracts('2027-01-05'), contracts('2027-01-05')];
    const { version } = (await left.get(scopeA, id))!;
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM public.sales_contracts WHERE id = $1 FOR UPDATE', [id]);
    const pending = Promise.allSettled([left.update(ctx, id, { notes: 'primeira SINTETICO', version }), right.update(ctx, id, { notes: 'segunda SINTETICO', version })]);
    await untilWaiting(2);
    await admin.query('COMMIT');
    const results = await pending;
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: changed });
  }, 60_000);

  it('precisão: duas gravações no mesmo milissegundo têm o mesmo updatedAt e versões diferentes; quem está em dia grava', async () => {
    const id = await contract();
    const service = contracts('2027-01-05');
    await admin.query("UPDATE public.sales_contracts SET updated_at = '2027-01-04 12:00:00.123456+00' WHERE id = $1", [id]);
    const seen = (await service.get(scopeA, id))!;
    expect(seen).toMatchObject({ updatedAt: '2027-01-04T12:00:00.123Z', version: '2027-01-04T12:00:00.123456Z' });
    await admin.query("UPDATE public.sales_contracts SET notes = 'outra SINTETICO', updated_at = '2027-01-04 12:00:00.123457+00' WHERE id = $1", [id]);
    const now = (await service.get(scopeA, id))!;
    expect(now.updatedAt).toBe(seen.updatedAt);
    await expect(service.update(ctx, id, { ...oldItems, version: seen.version })).rejects.toMatchObject(changed);
    expect((await service.list(scopeA, {})).find((row) => row.id === id)?.version).toBe(now.version);
    await expect(service.update(ctx, id, { ...oldItems, version: now.version })).resolves.toMatchObject({ id });
  }, 60_000);

  it('a versão sempre anda para a frente, mesmo com o carimbo do contrato adiantado em relação ao relógio', async () => {
    const id = await contract();
    const service = contracts('2027-01-05');
    await admin.query("UPDATE public.sales_contracts SET updated_at = now() + interval '1 hour' WHERE id = $1", [id]);
    const first = (await service.get(scopeA, id))!;
    const second = await service.update(ctx, id, { notes: 'a SINTETICO', version: first.version });
    const third = await service.update(ctx, id, { notes: 'b SINTETICO', version: second.version });
    expect([first.version < second.version, second.version < third.version]).toEqual([true, true]);
    await expect(service.update(ctx, id, { notes: 'c SINTETICO', version: second.version })).rejects.toMatchObject(changed);
  }, 60_000);

  it('editar o percentual enquanto o robô aplica: sem impasse, e a cobrança sai pelo percentual que ficou gravado', async () => {
    for (let round = 0; round < 6; round += 1) {
      const id = await yearly();
      await run('2027-12-26');
      const service = adjustments();
      const [record] = await service.list(ctx, id);
      const { version } = (await contracts('2028-01-10').get(scopeA, id))!;
      const [edited, report] = await Promise.allSettled([service.edit(ctx, id, record!.id, { percentBp: 500, version, adjustmentVersion: record!.version }), run('2028-01-10')]);
      expect(report).toMatchObject({ status: 'fulfilled', value: { companies: [{ applied: 1, failures: 0 }] } });
      if (edited.status === 'rejected') expect(edited.reason).toMatchObject({ statusCode: 409, code: 'CONTRACT_ADJUSTMENT_NOT_PENDING' });
      expect((await rowOf(id)).price).toBe(edited.status === 'fulfilled' ? '1050.00' : '1100.00');
    }
  }, 180_000);

  it('duas pessoas no mesmo reajuste: a segunda recebe 409 e não apaga o percentual da primeira', async () => {
    const id = await yearly();
    await run('2027-12-26');
    const service = adjustments();
    const [record] = await service.list(ctx, id);
    const { version } = (await contracts('2027-12-28').get(scopeA, id))!;
    const results = await Promise.allSettled([500, 700].map((percentBp) => adjustments().edit(ctx, id, record!.id, { percentBp, version, adjustmentVersion: record!.version })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: changed });
    expect((await service.list(ctx, id))[0]?.accumulatedPercent).toBe(results[0]!.status === 'fulfilled' ? '5.000000' : '7.000000');
  }, 60_000);
});
