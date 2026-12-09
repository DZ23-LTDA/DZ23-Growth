import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PostgresAccountingEventRepository } from '../api/src/accounting-events/index.js';
import { DrizzleReconciliationRepository } from '../api/src/banking/reconciliation/index.js';
import { DrizzleStatementsRepository } from '../api/src/banking/statements/statements.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { splitPayment } from '../api/src/payments/webhooks/index.js';
import { f3Fix9Contract } from './f3-fix9-contract.js';
import { validEnv } from './helpers/env.js';
import { apiActor, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccountingEventReader } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { F3Fix9Harness } from './f3-fix9-contract.js';

/*
 * F3-FIX9 no Postgres real (banco descartável dz23_f3_fix9, migrações até a 20261203001801), como dz23_app:
 *   - o MESMO contrato da memória (f3-fix9-contract.ts): evento contábil com o fuso da empresa (America/Rio_Branco),
 *     retrato dos encargos por baixa, crédito pela parte da porção, segundo pagamento depois de baixa só de encargos;
 *   - (4b) o candidato da conciliação traz o crédito de encargos lido das baixas;
 *   - (5) o saldo mais recente do provedor é o último gravado, mesmo com duas gravações na mesma transação;
 *   - (12) guarda e expurgo pelo fuso da empresa; (13) 'maior_ligado' sem ligado não vence;
 *   - (15) os downs 001799, 001800 e 001801 recusam rodar fora de transação; o da 001801 recusa com dado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations', 'accounting_events'] as const;
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const readDown = (name: string) => readFileSync(resolve(scripts, 'down', name), 'utf8');
type PgError = { message?: string };

describeWithDatabase('F3-FIX9 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: FinanceLedgerService<DatabaseTransaction>;
  const events = new PostgresAccountingEventRepository();

  const harness = (): F3Fix9Harness => ({
    service,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    events: events as unknown as AccountingEventReader<unknown>,
    run: (scope, work) => database.withTenantScope(scope, work as (tx: DatabaseTransaction) => Promise<never>),
    freshScope: async () => {
      const scope = { tenantId, companyId: randomUUID() };
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-FIX9', 'active')",
        [scope.companyId, scope.tenantId, `company-f3fix9-${scope.companyId}`]);
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      const document = kind === 'pf' ? String(randomInt(10_000_000_000, 99_999_999_999)) : `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`;
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, ARRAY['customer', 'supplier'], $5, $6, $7, 'dono-fix9', 'teste-fix9', 'teste-fix9')`,
        [id, scope.tenantId, scope.companyId, kind, kind === 'pf' ? 'Maria Consumidora' : 'Empresa Cliente Ltda', kind === 'pf' ? 'cpf' : 'cnpj', document],
      );
      return id;
    },
    auditActions: async () => [],
    setTimeZone: async (scope, timeZone) => {
      await admin.query('UPDATE companies SET timezone = $3 WHERE tenant_id = $1 AND id::text = $2', [scope.tenantId, scope.companyId, timeZone]);
    },
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX9', 'active')", [tenantId, `tenant-f3fix9-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono: as só-inserção recusam DELETE até do dono, então o gatilho sai só dentro desta transação. */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM fin_statement_imports WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM privacy_purge_runs WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  f3Fix9Contract(harness);

  it('001801 (1): o banco recusa evento com fuso que não é nome IANA de negócio e aceita America/Rio_Branco', async () => {
    const { rows } = await admin.query<{ def: string }>(`SELECT pg_catalog.pg_get_constraintdef(c.oid) AS def FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = 'public.accounting_events'::regclass AND c.conname = 'accounting_events_timezone_check'`);
    expect(rows[0]!.def).toContain('is_business_time_zone(timezone)');
    const ok = await admin.query<{ zone: boolean; bad: boolean }>(`SELECT dz23_private.is_business_time_zone('America/Rio_Branco') AS zone,
      dz23_private.is_business_time_zone('BRT') AS bad`);
    expect(ok.rows[0]).toEqual({ zone: true, bad: false });
  });

  it('(4b) o candidato da conciliação traz o crédito de encargos das baixas da parcela (multa 1,05 e juros 0,26)', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const view = await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, receivable(fx, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 10_000 }], installments: { count: 1, firstDueDate: '2027-03-10', every: 'mes' } })));
    const installmentId = view.installments[0]!.id;
    const due = await h.run(fx.scope, (tx) => h.service.amountDue(tx, fx.scope, installmentId, '2027-03-25'));
    const split = splitPayment(5000, 10_000, due);
    await h.run(fx.scope, (tx) => h.service.settle(tx, { actorId: 'sistema-cobranca', access: 'system', via: 'cobranca' }, fx.scope, {
      installmentId, paidOn: '2027-03-25', bankAccountId: fx.accountX, method: 'boleto_pix', principalCents: split.principalCents, fineCents: split.fineCents,
      interestCents: split.interestCents, discountCents: 0, source: 'cobranca', sourceRef: `prov-${randomUUID()}`, idempotencyKey: `cobranca:${randomUUID()}` }));
    const candidates = await h.run(fx.scope, (tx) => new DrizzleReconciliationRepository().installmentCandidates(tx, fx.scope, {
      direction: 'receber', maxOpenCents: 1_000_000, dueFrom: '2027-03-01', dueTo: '2027-03-31', around: '2027-04-09', partyDocument: null }));
    expect(candidates.find((row) => row.installmentId === installmentId)).toMatchObject({ openCents: 5250, chargesCredit: { fineCents: 105, interestCents: 26 } });
  });

  it('(5) saldo do provedor: o mais recente é o último gravado, mesmo com duas gravações na mesma transação e ids fora de ordem', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const repository = new DrizzleStatementsRepository();
    const ids = [randomUUID(), randomUUID()].sort();
    const record = (id: string, cents: number) => ({ id, bankAccountId: fx.accountX, source: 'open_finance' as const, fileName: null, fileSha256: null,
      periodFrom: '2027-03-01', periodTo: '2027-03-10', totalLines: 0, newLines: 0, duplicateLines: 0, statementBalanceCents: cents,
      statementBalanceOn: '2027-03-10', createdBy: 'teste-fix9' });
    // O segundo gravado tem o MENOR id: por (created_at, id) o "mais recente" seria o primeiro.
    const latest = await h.run(fx.scope, async (tx) => {
      await repository.insertImport(tx, fx.scope, record(ids[1]!, 111));
      await repository.insertImport(tx, fx.scope, record(ids[0]!, 222));
      return repository.latestProviderBalance(tx, fx.scope, fx.accountX);
    });
    expect(latest).toEqual({ id: ids[0], cents: 222, on: '2027-03-10' });
  });

  it('(12) data de negócio pelo fuso da empresa: 04h30 UTC de 10/03 é dia 09 no Acre e dia 10 em São Paulo; o expurgo usa o dia da empresa', async () => {
    const h = harness();
    const acre = await h.freshScope();
    await h.setTimeZone(acre, 'America/Rio_Branco');
    const sp = await h.freshScope();
    const dateOf = async (scope: FinanceScope) => (await h.run(scope, (tx) => tx.execute(sql`
      SELECT dz23_private.privacy_business_date(${scope.tenantId}, ${scope.companyId}, '2027-03-10T04:30:00Z'::timestamptz)::text AS day`))).rows[0] as { day: string };
    expect(await dateOf(acre)).toEqual({ day: '2027-03-09' });
    expect(await dateOf(sp)).toEqual({ day: '2027-03-10' });
    const run = await h.run(acre, async (tx) => {
      const counts = (await tx.execute(sql`SELECT dz23_private.privacy_purge_expired(${acre.tenantId}, ${acre.companyId}, 'simular', 10) AS counts`)).rows[0] as { counts: { businessDate: string } };
      const today = (await tx.execute(sql`SELECT (pg_catalog.now() AT TIME ZONE 'America/Rio_Branco')::date::text AS day`)).rows[0] as { day: string };
      return { businessDate: counts.counts.businessDate, today: today.day };
    });
    expect(run.businessDate).toBe(run.today);
  });

  it("(13) 'maior_ligado' sem nenhum ligado não vence no banco também", async () => {
    const { rows } = await admin.query<{ alone: string | null; linked: string | null }>(`SELECT
      dz23_private.privacy_retention_until('cadastro', DATE '2026-12-10')::text AS alone,
      dz23_private.privacy_retention_until('cadastro', DATE '2026-12-10', ARRAY[DATE '2031-12-31'])::text AS linked`);
    expect(rows[0]).toEqual({ alone: null, linked: '2031-12-31' });
  });

  it('(15) os downs 001799, 001800 e 001801 recusam rodar fora de uma transação explícita (e nada muda)', async () => {
    for (const [file, code] of [['20261203001799_f3_fuso_empresa.sql', 'DZ23_F3_FUSO_DOWN_NOT_IN_TRANSACTION'],
      ['20261203001800_f3_guarda_por_classe.sql', 'DZ23_F3_GUARDA_DOWN_NOT_IN_TRANSACTION'],
      ['20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql', 'DZ23_F3_FIX9_DOWN_NOT_IN_TRANSACTION']] as const) {
      const refusal = await admin.query(readDown(file)).then(() => null, (error: PgError) => error.message ?? String(error));
      expect(refusal, file).toBe(code);
    }
    const { rows } = await admin.query<{ fn: string | null }>(`SELECT pg_catalog.to_regprocedure('dz23_private.privacy_business_date(text, text, timestamp with time zone)')::text AS fn`);
    expect(rows[0]!.fn).not.toBeNull();
  });

  it('(15) o down da 001801 recusa com evento fora de São Paulo ou baixa com retrato (à prova de RLS) e não muda nada', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    await h.setTimeZone(fx.scope, 'America/Manaus');
    await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, receivable(fx, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 10_000 }], installments: { count: 1, firstDueDate: '2027-03-10', every: 'mes' } })));
    await admin.query('BEGIN');
    try {
      const refusal = await admin.query(readDown('20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql')).then(() => null, (error: PgError) => error.message ?? String(error));
      expect(refusal).toMatch(/^DZ23_F3_FIX9_DOWN_HAS_ROWS:/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    const { rows } = await admin.query<{ forced: boolean }>("SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = 'public.accounting_events'::regclass");
    expect(rows[0]!.forced).toBe(true);
  });
});
