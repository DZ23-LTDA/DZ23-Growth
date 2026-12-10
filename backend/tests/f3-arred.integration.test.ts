import { randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PostgresAccountingEventRepository } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { f3ArredImputationContract } from './f3-arred-contract.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccountingEventReader } from '../api/src/accounting-events/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { F3ArredHarness } from './f3-arred-contract.js';

/*
 * F3-ARRED no Postgres real (banco descartável dz23_f3_arred, migrações até a 20261203001798), como dz23_app:
 *   - o MESMO contrato da memória (f3-arred-contract.ts): imputação juros → multa → principal, baixa só de
 *     encargos (principal 0, permitida pela 001798), crédito de encargos já pagos, razão × evento × baixa
 *     fechando no centavo (differenceCents = 0) e ruleVersion.money = nbr5891-half-even-v1;
 *   - o banco (001798) aceita principal 0 só com multa ou juros; baixa toda zerada continua recusada; o
 *     gatilho da parcela não muda o pago com principal 0.
 * Juros e multa não são calculados no banco (só conferidos: total = principal + multa + juros − desconto), então
 * não há conta SQL para igualar à do TypeScript.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations', 'accounting_events'] as const;

describeWithDatabase('F3-ARRED: imputação e arredondamento no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: FinanceLedgerService<DatabaseTransaction>;
  const events = new PostgresAccountingEventRepository();

  const harness = (): F3ArredHarness => ({
    service,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    events: events as unknown as AccountingEventReader<unknown>,
    run: (scope, work) => database.withTenantScope(scope, work as (tx: DatabaseTransaction) => Promise<never>),
    freshScope: async () => {
      const scope = { tenantId, companyId: randomUUID() };
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-ARRED', 'active')",
        [scope.companyId, scope.tenantId, `company-f3arred-${scope.companyId}`]);
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      const document = kind === 'pf' ? String(randomInt(10_000_000_000, 99_999_999_999)) : `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`;
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, ARRAY['customer', 'supplier'], $5, $6, $7, 'dono-arred', 'teste-arred', 'teste-arred')`,
        [id, scope.tenantId, scope.companyId, kind, kind === 'pf' ? 'Maria Consumidora' : 'Empresa Cliente Ltda', kind === 'pf' ? 'cpf' : 'cnpj', document],
      );
      return id;
    },
    auditActions: async () => [],
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-ARRED', 'active')", [tenantId, `tenant-f3arred-${tenantId}`]);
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
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  f3ArredImputationContract(harness);

  it('001798: a restrição da baixa aceita principal 0 só com multa ou juros (texto da restrição no catálogo)', async () => {
    const { rows } = await admin.query<{ def: string }>(`SELECT pg_catalog.pg_get_constraintdef(c.oid) AS def FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = 'public.fin_settlements'::regclass AND c.conname = 'fin_settlements_amounts_check'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.def).toMatch(/principal_cents >= 0/u);
    expect(rows[0]!.def).toMatch(/\(\(principal_cents \+ fine_cents\) \+ interest_cents\) >= 1/u);
  });

  it('001798: o banco recusa baixa zerada (principal, multa e juros 0) mesmo passando por fora do serviço', async () => {
    const scope: FinanceScope = await harness().freshScope();
    const { rows: [account] } = await admin.query<{ id: string }>('SELECT id FROM fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2 LIMIT 1', [scope.tenantId, scope.companyId]);
    const failure = await admin.query(`INSERT INTO fin_settlements (id, tenant_id, company_id, installment_id, kind, paid_on, bank_account_id, principal_cents, fine_cents,
        interest_cents, discount_cents, total_cents, method, source, created_by)
      VALUES ($1, $2, $3, $4, 'baixa', '2027-03-25', $5, 0, 0, 0, 0, 0, 'pix', 'manual', 'teste-arred')`,
    [randomUUID(), scope.tenantId, scope.companyId, randomUUID(), account!.id]).then(() => null, (error: { code?: string; constraint?: string }) => error);
    expect(failure).toMatchObject({ code: '23514', constraint: 'fin_settlements_amounts_check' });
  });
});
