import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { LATE_CHARGES_PAGE, postgresLateChargesReader } from '../api/src/fiscal/readiness/late-charges.reader.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { SALE_ACTOR, API_ACTOR } from './helpers/fiscal-finance-fixture.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27-B6 (D5): a lista de juros e multas recebidos em vendas com CBS e IBS, no PostgreSQL. Só entra título com o imposto separado; o estorno
 * aparece negativo no dia dele; outra empresa não vê nada. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('R27-B6: juros e multas de vendas com CBS e IBS no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const setup = new DrizzleFinanceSetupRepository();
  let database: DatabaseService;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let tenantId: string;
  let A: EstoqueScope;
  let B: EstoqueScope;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'r27d5', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await admin.query("UPDATE public.fin_bank_accounts SET opening_date = '2026-01-01' WHERE tenant_id = $1", [tenantId]);
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ now: () => new Date('2027-02-20T15:00:00.000Z'), audit: async () => undefined }));
  }, 120_000);

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const vender = (comImposto: boolean, documentNumber: string) => database.withTenantScope(A, async (tx) => {
    const vendas = (await setup.categoryBySystemKey(tx, A, 'vendas_produtos')).id;
    const cobrado = (await setup.ensureSystemCategory(tx, A, 'cbs_ibs_cobrados')).id;
    return ledger.createDocument(tx, SALE_ACTOR, A, { direction: 'receber', description: `Venda ${documentNumber} SINTETICO`, documentNumber, competenceDate: '2027-01-04', origin: 'venda', originRef: randomUUID(),
      ownerId: 'pessoa-SINTETICO', allocations: comImposto ? [{ categoryId: vendas, amountCents: 92_072 }, { categoryId: cobrado, amountCents: 7_928 }] : [{ categoryId: vendas, amountCents: 100_000 }],
      installments: [{ dueDate: '2027-01-10', amountCents: 50_000 }, { dueDate: '2027-02-10', amountCents: 50_000 }], idempotencyKey: `venda-SINTETICO-${randomUUID()}` });
  });
  const receber = (installmentId: string, paidOn: string, fineCents: number, interestCents: number) => database.withTenantScope(A, (tx) => ledger.settle(tx, API_ACTOR, A, { installmentId, paidOn,
    bankAccountId: defaultBankAccountId(A), method: 'pix', principalCents: 50_000, fineCents, interestCents, discountCents: 0, source: 'manual', idempotencyKey: `baixa-SINTETICO-${randomUUID()}` }));
  const ler = (from: string, to: string, scope: EstoqueScope = A, offset = 0) => postgresLateChargesReader(database)(scope, { from, to, offset });

  it('soma multa e juros por baixa, sem a venda sem imposto separado; o estorno desconta no dia dele', async () => {
    const venda = await vender(true, '101');
    const semImposto = await vender(false, '102');
    await receber(venda.installments[0]!.id, '2027-01-20', 1_000, 167);
    const segunda = await receber(venda.installments[1]!.id, '2027-02-15', 1_000, 83);
    await receber(semImposto.installments[0]!.id, '2027-01-20', 1_000, 167);
    const linha = (receivedOn: string, amountCents: number) => ({ receivedOn, amountCents, documentId: venda.document.id, documentNumber: '101', description: 'Venda 101 SINTETICO' });
    expect(await ler('2027-01-01', '2027-01-31')).toEqual({ items: [linha('2027-01-20', 1_167)], count: 1, totalCents: 1_167, next: null });
    await database.withTenantScope(A, (tx) => ledger.reverseSettlement(tx, API_ACTOR, A, { settlementId: segunda.settlement.id, reason: 'Estorno SINTETICO', idempotencyKey: `estorno-SINTETICO-${randomUUID()}` }));
    expect(await ler('2027-01-01', '2027-02-28')).toEqual({ items: [linha('2027-01-20', 1_167), linha('2027-02-15', 1_083), linha('2027-02-20', -1_083)], count: 3, totalCents: 1_167, next: null });
    expect(await ler('2027-01-01', '2027-02-28', A, LATE_CHARGES_PAGE)).toEqual({ items: [], count: 3, totalCents: 1_167, next: null });
    expect(await ler('2027-01-01', '2027-02-28', B)).toEqual({ items: [], count: 0, totalCents: 0, next: null });
  });

  it('acréscimo da renegociação entra quando é recebido', async () => {
    const antes = await ler('2027-02-01', '2027-02-28');
    const venda = await vender(true, '103');
    const novo = await database.withTenantScope(A, (tx) => ledger.renegotiate(tx, SALE_ACTOR, A, { installmentIds: venda.installments.map((row) => row.id), adjustmentCents: 4_000, reason: 'Renegociação SINTETICO',
      idempotencyKey: `reneg-SINTETICO-${randomUUID()}`, installments: [{ dueDate: '2027-03-10', amountCents: 104_000 }] }));
    expect((await ler('2027-02-01', '2027-02-28')).totalCents).toBe(antes.totalCents);
    await database.withTenantScope(A, (tx) => ledger.settle(tx, API_ACTOR, A, { installmentId: novo.installments[0]!.id, paidOn: '2027-02-18', bankAccountId: defaultBankAccountId(A), method: 'pix', principalCents: 104_000,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `baixa-SINTETICO-${randomUUID()}` }));
    expect((await ler('2027-02-01', '2027-02-28')).totalCents).toBe(antes.totalCents + 4_000);
  });
});
