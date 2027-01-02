import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ReconciliationService, postgresReconciliationDeps } from '../api/src/banking/reconciliation/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { CashFlowService } from '../api/src/finance/cash-flow/index.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { DrizzlePaymentWebhookOwners, DrizzlePaymentWebhookRepository, PaymentWebhookService, ledgerSettlementPort } from '../api/src/payments/webhooks/index.js';
import { ledgerProviderFeeReader } from '../api/src/payments/webhooks/provider-fee.js';
import { chargePublicToken } from '../api/src/payments/charges/public-charge.js';
import { postgresReconciliationApiBackend } from '../api/src/plugins/banking-reconciliation.js';
import { routerWebhookProviders } from '../api/src/plugins/payment-webhooks.js';
import { startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { ChargeContext } from '../api/src/payments/charges/index.js';
import type { PaymentRouterEnv } from '../api/src/payments/payment-router.js';
import type { SettlementPort } from '../api/src/payments/webhooks/index.js';
import type { FinanceLedgerHarness } from './helpers/finance-ledger-contract.js';

/*
 * F3-TARIFA no Postgres real (migração 20261203001802_f3_tarifa_do_provedor.sql), banco descartável dz23_f3_tarifa, como
 * dz23_app, com o adaptador do parceiro (Asaas) falando HTTP com o SIMULADOR local, que informa o líquido (netValue):
 *   - pagar com tarifa → UMA baixa pelo bruto + UM título "cobranca" (tarifa) baixado na mesma conta + UM evento
 *     payment.provider_fee.recorded com o fuso da empresa; o mesmo aviso 3× não duplica; o caixa cai a tarifa;
 *   - resumo extrato − razão da conta (D5): differenceCents = 0 com as duas linhas do extrato (bruto e tarifa); a
 *     conciliação sugere só "baixa que já existe" para cada uma;
 *   - provedor sem tarifa (líquido = bruto) → nada muda;
 *   - a tarifa está na transação da baixa: falhou a tarifa, nada fica (nem a baixa, nem a cobrança paga);
 *   - banco: único por (empresa, provedor + id do pagamento) e referência obrigatória; empresa C do mesmo inquilino não
 *     vê a tarifa da A (RLS);
 *   - down da 001802 recusa com título de origem "cobranca" (nada muda).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scopes: { a: FinanceScope; c: FinanceScope } = { a: { tenantId, companyId: randomUUID() }, c: { tenantId, companyId: randomUUID() } };
const NOW = new Date('2026-12-03T15:00:00.000Z');
const DUE_DATES = ['2027-06-10', '2027-06-11', '2027-06-14', '2027-06-15', '2027-06-16'];
type PgError = { code?: string; message?: string };

describeWithDatabase('F3-TARIFA: tarifa do provedor no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: PartnerSimulator;
  let charges: ChargesService<DatabaseTransaction>;
  let env: PaymentRouterEnv;
  let router: ReturnType<typeof createPaymentProviderRouter>;
  const installments: string[] = [];

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => scopes.a,
  });
  const context = (): ChargeContext => ({ actorId: 'user-financeiro', audit: async () => undefined, authorize: () => undefined });
  const ledgerService = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const port = (): SettlementPort<DatabaseTransaction> => ledgerSettlementPort({ service: ledgerService(), ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository() });
  const webhookService = (ledger: SettlementPort<DatabaseTransaction> = port()) => new PaymentWebhookService<DatabaseTransaction>({
    repository: new DrizzlePaymentWebhookRepository(), owners: new DrizzlePaymentWebhookOwners(database), transaction: (scope, work) => database.withTenantScope(scope, work),
    events: new DrizzleWebhookEventsRepository(database), ledger, providers: routerWebhookProviders(env, router), audit: async () => undefined,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-TARIFA', 'active')", [tenantId, `tenant-f3tarifa-${tenantId}`]);
    for (const scope of [scopes.a, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa TARIFA', 'active')",
        [scope.companyId, scope.tenantId, `company-f3tarifa-${scope.companyId}`]);
    }
    // Fuso da empresa fora de São Paulo: o evento da tarifa leva o da empresa.
    await admin.query("UPDATE companies SET timezone = 'America/Rio_Branco' WHERE id = $1", [scopes.a.companyId]);
    const partyId = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Sintético Ltda', 'cnpj', '11222333000181', 'cliente@cliente.test', 'usuario-tarifa', 'teste-tarifa', 'teste-tarifa')`,
    [partyId, scopes.a.tenantId, scopes.a.companyId]);
    await admin.query(`INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'cobranca', '01001000', 'Rua A', '10', 'Centro', 'São Paulo', 'SP', 'teste-tarifa', 'teste-tarifa')`, [scopes.a.tenantId, scopes.a.companyId, partyId]);
    const fx = await ledgerFixture(harness(), scopes.a);
    await ledgerFixture(harness(), scopes.c);
    const draft = titleDraft(fx, { partyId, description: 'Venda nº 901', parts: DUE_DATES.map(() => 40_000), dueDates: DUE_DATES });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    installments.push(...draft.installments.map((item) => item.id));

    simulator = await startPartnerSimulator({});
    env = { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
      PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url, PAYMENT_CARD_PROVIDER: 'none' };
    router = createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS });
    const chargesRepository = new DrizzleChargesRepository(database);
    charges = new ChargesService<DatabaseTransaction>({
      backend: { repository: chargesRepository, publicScope: chargesRepository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      router, publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-de-teste-da-tarifa-com-32-bytes!', now: () => NOW,
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    const ids = [tenantId];
    // O aviso de estorno aponta para a cobrança e só sai com a trava desligada.
    for (const command of ['ALTER TABLE fin_refund_notices DISABLE TRIGGER USER', `DELETE FROM fin_refund_notices WHERE tenant_id = '${tenantId}'`, 'ALTER TABLE fin_refund_notices ENABLE TRIGGER USER']) await admin.query(command);
    await admin.query('DELETE FROM fin_charge_payment_rechecks WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM fin_charges WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    const tables = ['accounting_events', 'fin_reconciliation_items', 'fin_reconciliations', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items',
      'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations', 'fin_unapplied_payments'];
    await admin.query('BEGIN');
    try {
      for (const table of tables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of tables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    for (const table of ['fin_bank_transactions', 'fin_statement_imports', 'provider_webhook_events', 'party_addresses', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]).catch(() => undefined);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [ids]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [ids]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(scope: FinanceScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  async function newCharge(installmentId: string): Promise<{ id: string; providerChargeId: string }> {
    const { charge } = await charges.create(context(), scopes.a, { installmentId, kind: 'boleto_pix', idempotencyKey: `tarifa-${randomUUID()}` });
    expect(charge.status).toBe('ativa');
    return { id: charge.id, providerChargeId: charge.providerChargeId! };
  }

  const cashOf = async (scope: FinanceScope) => Number((await admin.query(`SELECT COALESCE(sum(amount_cents), 0)::bigint AS total FROM fin_ledger_entries
    WHERE tenant_id = $1 AND company_id = $2 AND basis = 'caixa'`, [scope.tenantId, scope.companyId])).rows[0].total);
  const feeDocsOf = async (providerChargeId: string) => (await admin.query(`SELECT d.id::text AS id, d.direction, d.origin, d.origin_ref, d.total_cents,
      (SELECT a.category_id::text FROM fin_allocations AS a WHERE a.document_id = d.id) AS category_id
    FROM fin_documents AS d WHERE d.tenant_id = $1 AND d.origin = 'cobranca' AND d.origin_ref = $2`, [tenantId, `parceiro_asaas:${providerChargeId}`])).rows;
  const settlementsOfDocument = async (documentId: string) => (await admin.query(`SELECT s.id::text AS id, s.kind, s.source, s.total_cents, s.bank_account_id::text AS bank_account_id,
      s.paid_on::text AS paid_on FROM fin_settlements AS s JOIN fin_installments AS i ON i.id = s.installment_id WHERE i.document_id = $1`, [documentId])).rows;
  const chargeSettlements = async (installmentId: string) => (await admin.query(`SELECT id::text AS id, source, source_ref, total_cents, bank_account_id::text AS bank_account_id,
      paid_on::text AS paid_on FROM fin_settlements WHERE installment_id = $1`, [installmentId])).rows;

  const paid: { charge?: { id: string; providerChargeId: string }; feeSettlementId?: string; chargeSettlementId?: string; accountId?: string; paidOn?: string } = {};

  it('pagar no simulador com tarifa (aviso 3×) → UMA baixa pelo bruto, UMA tarifa "cobranca" na mesma conta, UM evento com o fuso da empresa; caixa = bruto − tarifa', async () => {
    const charge = await newCharge(installments[0]!);
    paid.charge = charge;
    const before = await cashOf(scopes.a);
    const delivery = await simulator.payBoleto(charge.providerChargeId, { feeCents: 349 });
    const service = webhookService();
    const outcomes = [];
    for (let round = 0; round < 3; round += 1) outcomes.push((await service.handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status);
    expect(outcomes).toEqual(['processado', 'duplicado', 'duplicado']);

    const [baixa, ...others] = await chargeSettlements(installments[0]!);
    expect(others).toEqual([]);
    expect(baixa).toMatchObject({ source: 'cobranca', source_ref: charge.providerChargeId, total_cents: '40000' });
    const fees = await feeDocsOf(charge.providerChargeId);
    expect(fees).toHaveLength(1);
    const category = (await admin.query("SELECT id::text AS id FROM fin_categories WHERE tenant_id = $1 AND company_id = $2 AND system_key = 'tarifas'",
      [scopes.a.tenantId, scopes.a.companyId])).rows[0].id as string;
    expect(fees[0]).toMatchObject({ direction: 'pagar', origin: 'cobranca', total_cents: '349', category_id: category });
    const [feeSettlement, ...more] = await settlementsOfDocument(fees[0].id as string);
    expect(more).toEqual([]);
    expect(feeSettlement).toMatchObject({ kind: 'baixa', source: 'cobranca', total_cents: '349', bank_account_id: baixa.bank_account_id, paid_on: baixa.paid_on });
    Object.assign(paid, { feeSettlementId: feeSettlement.id, chargeSettlementId: baixa.id, accountId: baixa.bank_account_id, paidOn: baixa.paid_on });
    expect(await cashOf(scopes.a)).toBe(before + 40_000 - 349);

    const events = (await admin.query(`SELECT event_type, timezone, total_cents, occurred_on::text AS occurred_on, direction, payload->'refs' AS refs
      FROM accounting_events WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'payment.provider_fee.recorded'`, [scopes.a.tenantId, scopes.a.companyId])).rows;
    expect(events).toEqual([{ event_type: 'payment.provider_fee.recorded', timezone: 'America/Rio_Branco', total_cents: '-349', occurred_on: baixa.paid_on, direction: 'pagar',
      refs: expect.objectContaining({ chargeId: charge.id, documentId: fees[0].id, settlementId: feeSettlement.id, settlementIds: [baixa.id], reason: 'tarifa_registrada' }) }]);
  });

  /* F3-FIX11 item 3: a vista da cobrança paga traz a tarifa e o líquido (lidos do razão, na mesma transação). */
  it('F3-FIX11: cobrança paga → providerFeeCents 349 e netCents 39.651 no detalhe e na lista; não paga → null', async () => {
    const chargesRepository = new DrizzleChargesRepository(database);
    const withFees = new ChargesService<DatabaseTransaction>({
      backend: { repository: chargesRepository, publicScope: chargesRepository, transaction: (scope, work) => database.withTenantScope(scope, work),
        providerFees: ledgerProviderFeeReader(new DrizzleFinanceLedgerRepository()) },
      router, publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-de-teste-da-tarifa-com-32-bytes!', now: () => NOW,
    });
    const charge = paid.charge!;
    expect(await withFees.get(context(), scopes.a, charge.id)).toMatchObject({ status: 'paga', paidCents: 40_000, providerFeeCents: 349, netCents: 39_651 });
    const list = await withFees.list(scopes.a, { page: 1, pageSize: 50 }, { costCenterIds: 'all', bankAccountIds: 'all' } as never);
    expect(list.items.find((item) => item.id === charge.id)).toMatchObject({ providerFeeCents: 349, netCents: 39_651 });
    const open = await newCharge(installments[4]!);
    expect(await withFees.get(context(), scopes.a, open.id)).toMatchObject({ status: 'ativa', providerFeeCents: null, netCents: null });
  });

  /* F3-FIX11 item 3: primeira abertura da página pública — uma vez, sem mexer em updated_at; o banco recusa trocar. */
  it('F3-FIX11: viewed_at gravado uma vez pela página pública (dz23_app, RLS); updated_at fica; trocar depois → 42501; nascer vista → 23514', async () => {
    const charge = await newCharge(installments[3]!);
    const before = (await admin.query('SELECT viewed_at, updated_at, updated_by FROM fin_charges WHERE id = $1', [charge.id])).rows[0];
    expect(before.viewed_at).toBeNull();
    const token = chargePublicToken('segredo-de-teste-da-tarifa-com-32-bytes!', charge.id);
    expect(await charges.publicView(token)).not.toBeNull();
    expect((await admin.query('SELECT viewed_at FROM fin_charges WHERE id = $1', [charge.id])).rows[0].viewed_at).toBeNull();
    expect(await charges.publicView(token, { markViewed: true })).not.toBeNull();
    const after = (await admin.query('SELECT viewed_at, updated_at, updated_by FROM fin_charges WHERE id = $1', [charge.id])).rows[0];
    expect(after.viewed_at).toBeInstanceOf(Date);
    expect(after.updated_at.toISOString()).toBe(before.updated_at.toISOString());
    expect(after.updated_by).toBe(before.updated_by);
    expect((await charges.get(context(), scopes.a, charge.id)).viewedAt).toBe(after.viewed_at.toISOString());
    // De novo: não muda.
    await charges.publicView(token, { markViewed: true });
    expect((await admin.query('SELECT viewed_at FROM fin_charges WHERE id = $1', [charge.id])).rows[0].viewed_at.toISOString()).toBe(after.viewed_at.toISOString());
    // O banco garante: o app não troca a hora gravada; nem o migrador.
    const changed = await asApp(scopes.a, () => errorOf(app.query("UPDATE fin_charges SET viewed_at = now() + interval '1 day' WHERE id = $1", [charge.id])));
    expect(changed.code).toBe('42501');
    expect(changed.message).toContain('CHARGE_VIEWED_AT_IMMUTABLE');
    // Nascer "vista" → 23514 (a guarda da 001805).
    const born = await asApp(scopes.a, () => errorOf(app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by, viewed_at) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}'::jsonb, '{"name":"x"}'::jsonb, $5, $6, 'user-financeiro', now())`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, installments[3], createHash('sha256').update(randomUUID()).digest('hex'), `vista-${randomUUID()}`])));
    expect(born.code).toBe('23514');
    expect(born.message).toContain('CHARGE_VIEWED_AT_INVALID');
    // Outra empresa do mesmo inquilino não marca (RLS): nada acontece.
    await asApp(scopes.c, async () => {
      const result = await app.query('UPDATE fin_charges SET viewed_at = now() WHERE id = $1 AND viewed_at IS NULL', [charge.id]);
      expect(result.rowCount).toBe(0);
    });
  });

  it('resumo extrato − razão (D5) da conta do provedor: differenceCents = 0; a conciliação sugere só a baixa que já existe (bruto e tarifa)', async () => {
    const accountId = paid.accountId!;
    const on = paid.paidOn!;
    const opening = Number((await admin.query('SELECT opening_balance_cents FROM fin_bank_accounts WHERE id = $1', [accountId])).rows[0].opening_balance_cents);
    const importId = randomUUID();
    const statement = opening + 40_000 - 349;
    await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to,
        total_lines, new_lines, duplicate_lines, statement_balance_cents, statement_balance_on, created_by)
        VALUES ($1, $2, $3, $4, 'ofx', 'provedor.ofx', $5, $6, $6, 2, 2, 0, $7, $6, 'teste-tarifa')`,
    [importId, scopes.a.tenantId, scopes.a.companyId, accountId, createHash('sha256').update(importId).digest('hex'), on, statement]);
    const line = async (amountCents: number, description: string) => {
      const id = randomUUID();
      await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'teste-tarifa')`,
      [id, scopes.a.tenantId, scopes.a.companyId, accountId, importId, on, amountCents, description, `hash:${createHash('sha256').update(id).digest('hex')}`]);
      return id;
    };
    const grossLine = await line(40_000, 'COBRANCA RECEBIDA');
    const feeLine = await line(-349, 'TAXA BOLETO');

    const backend = postgresReconciliationApiBackend(database);
    const summary = await database.withTenantScope(scopes.a, async (tx) => {
      const latest = await backend.reader.latestStatementBalance(tx, scopes.a, accountId);
      const balances = await new CashFlowService<DatabaseTransaction>({ repository: backend.cashFlow, now: () => NOW })
        .balances(tx, scopes.a, { bankAccountIds: [accountId], costCenterIds: 'all', directions: { receber: {}, pagar: {} } }, { date: latest!.on });
      const ledgerBalanceCents = balances.accounts.find((row) => row.bankAccountId.toLowerCase() === accountId)!.balanceCents;
      return { statementBalanceCents: latest!.cents, ledgerBalanceCents, differenceCents: latest!.cents - ledgerBalanceCents };
    });
    expect(summary).toEqual({ statementBalanceCents: statement, ledgerBalanceCents: statement, differenceCents: 0 });

    const reconciliation = new ReconciliationService(postgresReconciliationDeps({ database, ledger: ledgerService(), audit: async () => undefined, now: () => NOW }));
    const suggestions = await database.withTenantScope(scopes.a, (tx) => reconciliation.suggestions(tx, scopes.a, 'all', [grossLine, feeLine]));
    expect(suggestions.get(feeLine)!.map((item) => [item.kind, item.settlementIds])).toEqual([['baixa_existente', [paid.feeSettlementId]]]);
    expect(suggestions.get(grossLine)!.map((item) => [item.kind, item.settlementIds])).toEqual([['baixa_existente', [paid.chargeSettlementId]]]);
  });

  it('provedor sem tarifa (líquido = bruto) → só a baixa, nenhuma tarifa', async () => {
    const charge = await newCharge(installments[1]!);
    const delivery = await simulator.payBoleto(charge.providerChargeId);
    expect((await webhookService().handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status).toBe('processado');
    expect(await chargeSettlements(installments[1]!)).toHaveLength(1);
    expect(await feeDocsOf(charge.providerChargeId)).toEqual([]);
  });

  it('a tarifa está na transação da baixa: se ela falhar, nada fica (nem a baixa, nem a cobrança paga, nem o evento)', async () => {
    const charge = await newCharge(installments[2]!);
    const delivery = await simulator.payBoleto(charge.providerChargeId, { feeCents: 120 });
    const real = port();
    const failing: SettlementPort<DatabaseTransaction> = {
      ...real,
      recordProviderFee: async () => {
        throw Object.assign(new Error('falha simulada na tarifa'), { code: 'TARIFA_SIMULADA' });
      },
    } as SettlementPort<DatabaseTransaction>;
    await expect(webhookService(failing).handle('parceiro', Buffer.from(delivery.body), delivery.headers)).rejects.toMatchObject({ code: 'TARIFA_SIMULADA' });
    expect(await chargeSettlements(installments[2]!)).toEqual([]);
    expect((await admin.query('SELECT status FROM fin_charges WHERE id = $1', [charge.id])).rows[0].status).toBe('ativa');
    expect(await feeDocsOf(charge.providerChargeId)).toEqual([]);
    // O provedor repete o aviso: agora passa, com a tarifa.
    expect((await webhookService().handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status).toBe('processado');
    expect(await chargeSettlements(installments[2]!)).toHaveLength(1);
    expect((await feeDocsOf(charge.providerChargeId)).map((row) => row.total_cents)).toEqual(['120']);
  });

  it('banco: tarifa repetida para o mesmo (provedor, pagamento) → 23505; origem "cobranca" sem referência → 23514; empresa C do mesmo inquilino não vê', async () => {
    const ref = `parceiro_asaas:${paid.charge!.providerChargeId}`;
    const insert = (originRef: string | null) => asApp(scopes.a, () => app.query(`INSERT INTO fin_documents (id, tenant_id, company_id, direction, description, competence_date,
        origin, origin_ref, total_cents, installments_count, fine_bp, interest_monthly_bp, owner_id, created_by)
        VALUES ($1, $2, $3, 'pagar', 'Tarifa', '2026-12-03', 'cobranca', $4, 349, 1, 0, 0, 'teste', 'teste')`, [randomUUID(), scopes.a.tenantId, scopes.a.companyId, originRef]));
    expect((await errorOf(insert(ref))).code).toBe('23505');
    expect((await errorOf(insert(null))).code).toBe('23514');
    const seenByC = await asApp(scopes.c, async () => (await app.query("SELECT count(*)::int AS n FROM fin_documents WHERE origin = 'cobranca'")).rows[0].n);
    expect(seenByC).toBe(0);
    const seenByA = await asApp(scopes.a, async () => (await app.query("SELECT count(*)::int AS n FROM fin_documents WHERE origin = 'cobranca'")).rows[0].n);
    expect(seenByA).toBe(2);
  });

  it('down da 001802 com título de origem "cobranca" → recusa (DZ23_F3_TARIFA_DOWN_HAS_ROWS) e nada muda', async () => {
    const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261203001802_f3_tarifa_do_provedor.sql', import.meta.url), 'utf8');
    await admin.query('BEGIN');
    let error: PgError = { code: 'NO_ERROR' };
    try {
      await admin.query(down);
    } catch (caught) {
      error = caught as PgError;
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(error.message).toContain('DZ23_F3_TARIFA_DOWN_HAS_ROWS');
    const check = (await admin.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'fin_documents_origin_check'")).rows[0].def as string;
    expect(check).toContain("'cobranca'::text");
    expect((await admin.query("SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'fin_documents_provider_fee_key'")).rows[0].n).toBe(1);
  });
});
