import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * R27 DIN-1 (REQ-F8-140, R-DIN-04) no Postgres real, como dz23_app: o estorno da baixa e da transferência entra no dia em que
 * acontece, ligado ao original; o mês do original não muda. Razão e evento contábil dizem a mesma competência. Dados SINTETICOS.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const auditRequest = { id: 'req-din1', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };

describeWithDatabase('R27 DIN-1: estorno no dia em que acontece', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let scope: FinanceScope;
  let now = new Date('2026-12-20T15:00:00.000Z');

  const inCompany = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const byMonth = async (basis: 'caixa' | 'competencia', where: { column: 'document_id' | 'bank_account_id'; id: string }) => {
    const rows = await admin.query<{ competence: string; cents: string }>(`SELECT competence, sum(amount_cents)::text AS cents FROM fin_ledger_entries
      WHERE tenant_id = $1 AND company_id = $2 AND basis = $3 AND ${where.column} = $4::uuid GROUP BY competence ORDER BY competence`, [scope.tenantId, scope.companyId, basis, where.id]);
    return Object.fromEntries(rows.rows.map((row) => [row.competence, Number(row.cents)]));
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ now: () => now,
      audit: (event, tx, actor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx) }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO DIN-1', 'active')", [tenantId, `tenant-din1-${tenantId}`]);
    scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO DIN-1', 'active')", [scope.companyId, tenantId, `din1-${scope.companyId}`]);
    await inCompany((tx) => provisionFinanceDefaults(tx, scope));
    await admin.query("UPDATE fin_bank_accounts SET opening_date = '2026-01-01' WHERE tenant_id = $1", [tenantId]);
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('baixa de 100000 centavos em 20/12 estornada em 10/01: dezembro fica com 100000 e janeiro recebe -100000, no caixa e no evento', async () => {
    now = new Date('2026-12-20T15:00:00.000Z');
    const title = await inCompany((tx) => ledger.createDocument(tx, ACTOR, scope, { direction: 'receber', description: 'Título SINTETICO', competenceDate: '2026-12-01', origin: 'manual',
      ownerId: 'dono-1', allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 100_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 100_000 }],
      idempotencyKey: `din1-${randomUUID()}` }));
    const settled = await inCompany((tx) => ledger.settle(tx, ACTOR, scope, { installmentId: title.installments[0]!.id, paidOn: '2026-12-20', bankAccountId: defaultBankAccountId(scope),
      method: 'pix', source: 'manual', idempotencyKey: `din1-${randomUUID()}` }));
    now = new Date('2027-01-10T15:00:00.000Z');
    const key = `din1-estorno-${randomUUID()}`;
    const reversed = await inCompany((tx) => ledger.reverseSettlement(tx, ACTOR, scope, { settlementId: settled.settlement.id, reason: 'Pagamento devolvido', idempotencyKey: key }));
    expect(await byMonth('caixa', { column: 'document_id', id: title.document.id })).toEqual({ '2026-12': 100_000, '2027-01': -100_000 });
    expect(reversed.settlement).toMatchObject({ kind: 'estorno', reversalOf: settled.settlement.id, paidOn: '2027-01-10' });
    const event = await admin.query('SELECT competence, occurred_on::text AS occurred_on FROM accounting_events WHERE source_event_id = $1', [reversed.settlement.id]);
    expect(event.rows).toEqual([{ competence: '2027-01', occurred_on: '2027-01-10' }]);

    // Repetir o pedido noutro dia devolve o mesmo estorno, sem linha nova.
    now = new Date('2027-01-15T15:00:00.000Z');
    const again = await inCompany((tx) => ledger.reverseSettlement(tx, ACTOR, scope, { settlementId: settled.settlement.id, reason: 'Pagamento devolvido', idempotencyKey: key }));
    expect(again).toMatchObject({ replayed: true, settlement: { id: reversed.settlement.id, paidOn: '2027-01-10' } });
  });

  it('transferência de 31/12 estornada em 02/01: o saldo de dezembro das duas contas não muda', async () => {
    now = new Date('2026-12-31T15:00:00.000Z');
    const other = randomUUID();
    await admin.query(`INSERT INTO fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, created_by)
      VALUES ($1, $2, $3, 'Conta SINTETICO DIN-1', 'corrente', 0, '2026-01-01', 'teste')`, [other, scope.tenantId, scope.companyId]);
    const transfer = await inCompany((tx) => ledger.transfer(tx, ACTOR, scope, { fromAccountId: other, toAccountId: defaultBankAccountId(scope), amountCents: 12_345,
      transferDate: '2026-12-31', description: 'Transferência SINTETICO', idempotencyKey: `din1-${randomUUID()}` }));
    now = new Date('2027-01-02T15:00:00.000Z');
    const back = await inCompany((tx) => ledger.reverseTransfer(tx, ACTOR, scope, { transferId: transfer.transfer.id, reason: 'Conta errada' }));
    expect(back.transfer.transferDate).toBe('2027-01-02');
    expect(await byMonth('caixa', { column: 'bank_account_id', id: other })).toEqual({ '2026-12': -12_345, '2027-01': 12_345 });
  });
});
