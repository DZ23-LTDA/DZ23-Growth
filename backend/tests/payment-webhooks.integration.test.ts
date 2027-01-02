import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { runChargeCancelRetry } from '../api/src/payments/webhooks/charge-cancel-retry.job.js';
import { DrizzlePaymentWebhookOwners, DrizzlePaymentWebhookRepository, PaymentWebhookService, ledgerSettlementPort } from '../api/src/payments/webhooks/index.js';
import { routerWebhookProviders } from '../api/src/plugins/payment-webhooks.js';
import { startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { ChargeContext } from '../api/src/payments/charges/index.js';
import type { PaymentRouterEnv } from '../api/src/payments/payment-router.js';
import type { FinanceLedgerHarness } from './helpers/finance-ledger-contract.js';

/*
 * F3-E5 no Postgres real (migração 20261203001200_f3_pagamentos_sem_titulo.sql), banco descartável
 * dz23_f3_e5, como dz23_app, com o adaptador do parceiro (Asaas) falando HTTP com o SIMULADOR local:
 *   - pagar no simulador → o aviso (token fixo, tempo constante) passa pela verificação, a reconsulta
 *     confirma, a parcela fica paga, UMA baixa (source cobranca, source_ref = id do parceiro) e o saldo sobe;
 *   - o mesmo aviso 3 vezes → uma baixa; token errado → 400 e nada gravado;
 *   - parcela já paga e cobrança cancelada → pagamento sem título (o gatilho da 000600 recusa 'paga');
 *   - find_charge_owner / find_pix_webhook_owner (SECURITY DEFINER) devolvem só a empresa;
 *   - guardas: pagamento sem título só pendente → resolvido, sem DELETE; PaymentIntent gravado uma vez;
 *     um token ativo por empresa;
 *   - empresa B (e C, do MESMO inquilino da A) não lê nem grava pagamento sem título da A;
 *   - a rotina de retentativa cancela no parceiro a cobrança viva da parcela cancelada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: FinanceScope; b: FinanceScope; c: FinanceScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
  c: { tenantId: tenants.a, companyId: randomUUID() },
};
const NOW = new Date('2026-12-03T15:00:00.000Z');
type PgError = { code?: string; message?: string; hint?: string };

describeWithDatabase('F3-E5: webhooks de pagamento no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let simulator: PartnerSimulator;
  let charges: ChargesService<DatabaseTransaction>;
  let service: PaymentWebhookService<DatabaseTransaction>;
  const audits: AuditEvent[] = [];
  const installments: string[] = [];
  let partyA: string | null = null;
  let fxA: Awaited<ReturnType<typeof ledgerFixture>> | null = null;

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    // A conta padrão nasce aberta HOJE (relógio real); as datas deste teste são fixas: abre antes delas (determinístico).
    provision: async (scope) => {
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      await admin.query("UPDATE fin_bank_accounts SET opening_date = '2026-12-01' WHERE tenant_id = $1 AND company_id = $2", [scope.tenantId, scope.companyId]);
    },
    freshScope: async () => scopes.a,
  });
  const context = (): ChargeContext => ({ actorId: 'user-financeiro', audit: async () => undefined, authorize: () => undefined });
  const ledgerService = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async (event) => {
    audits.push(event);
  } }));

  async function seedTitle(scope: FinanceScope, parts = [40_000, 40_000, 40_000, 40_000], dueDates = ['2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15']): Promise<string[]> {
    const fx = await ledgerFixture(harness(), scope);
    const draft = titleDraft(fx, { partyId: scope === scopes.a ? partyA : null, description: 'Venda nº 888', parts, dueDates });
    await database.withTenantScope(scope, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return draft.installments.map((item) => item.id);
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-E5', 'active')", [tenantId, `tenant-f3e5-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa E5', 'active')", [scope.companyId, scope.tenantId, `company-f3e5-${scope.companyId}`]);
    }
    const partyId = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Sintético Ltda', 'cnpj', '11222333000181', 'cliente@cliente.test', 'usuario-b2', 'teste-e5', 'teste-e5')`,
    [partyId, scopes.a.tenantId, scopes.a.companyId]);
    await admin.query(`INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'cobranca', '01001000', 'Rua A', '10', 'Centro', 'São Paulo', 'SP', 'teste-e5', 'teste-e5')`, [scopes.a.tenantId, scopes.a.companyId, partyId]);
    partyA = partyId;
    const fx = await ledgerFixture(harness(), scopes.a);
    fxA = fx;
    const draft = titleDraft(fx, { partyId, description: 'Venda nº 888', parts: [40_000, 40_000, 40_000, 40_000], dueDates: ['2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15'] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    installments.push(...draft.installments.map((item) => item.id));
    await seedTitle(scopes.b);

    // O parceiro paga no vencimento da 1ª parcela (dia fixo), não no relógio real: sem juros de atraso que dependam da data de hoje.
    simulator = await startPartnerSimulator({ today: () => '2026-12-10' });
    const env: PaymentRouterEnv = { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
      PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url, PAYMENT_CARD_PROVIDER: 'none' };
    const router = createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS });
    const chargesRepository = new DrizzleChargesRepository(database);
    charges = new ChargesService<DatabaseTransaction>({
      backend: { repository: chargesRepository, publicScope: chargesRepository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      router, publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-de-teste-da-e5-com-32-bytes!!', now: () => NOW,
    });
    service = new PaymentWebhookService<DatabaseTransaction>({
      repository: new DrizzlePaymentWebhookRepository(), owners: new DrizzlePaymentWebhookOwners(database), transaction: (scope, work) => database.withTenantScope(scope, work),
      events: new DrizzleWebhookEventsRepository(database),
      ledger: ledgerSettlementPort({ service: ledgerService(), ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository() }),
      providers: routerWebhookProviders(env, router),
      audit: async (event) => {
        audits.push(event);
      },
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    const ids = Object.values(tenants);
    await admin.query('BEGIN');
    try {
      for (const table of ['fin_unapplied_payments', 'fin_pix_webhook_hooks']) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of ['fin_unapplied_payments', 'fin_pix_webhook_hooks']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of ['fin_unapplied_payments', 'fin_pix_webhook_hooks']) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM fin_charge_payment_rechecks WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM fin_charges WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    const tables = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'];
    await admin.query('BEGIN');
    try {
      for (const table of tables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of tables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]).catch(() => undefined);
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

  async function newCharge(installmentId: string, key: string): Promise<{ id: string; providerChargeId: string }> {
    const { charge } = await charges.create(context(), scopes.a, { installmentId, kind: 'boleto_pix', idempotencyKey: key });
    expect(charge.status).toBe('ativa');
    return { id: charge.id, providerChargeId: charge.providerChargeId! };
  }

  const cashOf = async (scope: FinanceScope) => Number((await admin.query(`SELECT COALESCE(sum(amount_cents), 0)::bigint AS total FROM fin_ledger_entries
    WHERE tenant_id = $1 AND company_id = $2 AND basis = 'caixa'`, [scope.tenantId, scope.companyId])).rows[0].total);
  const settlementsOf = async (installmentId: string) => (await admin.query("SELECT source, source_ref, total_cents, kind FROM fin_settlements WHERE installment_id = $1 ORDER BY created_at", [installmentId])).rows;

  let paidChargeRef = '';

  it('pagar no simulador do parceiro → em até 5 s a parcela está paga, há UMA baixa e o saldo subiu; o mesmo aviso 3 vezes → uma baixa', async () => {
    const charge = await newCharge(installments[0]!, 'e5-integracao-0001');
    paidChargeRef = charge.providerChargeId;
    const before = await cashOf(scopes.a);
    const delivery = await simulator.payBoleto(charge.providerChargeId);
    const started = Date.now();
    const outcomes = [];
    for (let round = 0; round < 3; round += 1) outcomes.push((await service.handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(outcomes).toEqual(['processado', 'duplicado', 'duplicado']);
    expect((await admin.query('SELECT status, paid_cents FROM fin_installments WHERE id = $1', [installments[0]])).rows[0]).toEqual({ status: 'paga', paid_cents: '40000' });
    expect(await settlementsOf(installments[0]!)).toEqual([{ source: 'cobranca', source_ref: charge.providerChargeId, total_cents: '40000', kind: 'baixa' }]);
    expect(await cashOf(scopes.a)).toBe(before + 40_000);
    expect((await admin.query('SELECT status, paid_cents FROM fin_charges WHERE id = $1', [charge.id])).rows[0]).toEqual({ status: 'paga', paid_cents: '40000' });
    const event = (await admin.query("SELECT status, tenant_id, company_id FROM provider_webhook_events WHERE provider = 'parceiro_asaas' AND event_id = $1",
      [JSON.parse(delivery.body).id])).rows[0];
    expect(event).toEqual({ status: 'processado', tenant_id: scopes.a.tenantId, company_id: scopes.a.companyId });
    expect(audits.some((audit) => audit.action === 'charge.paid' && audit.actorId === 'sistema:cobranca')).toBe(true);
  });

  it('token errado no cabeçalho → 400 e nada gravado (nem evento, nem baixa)', async () => {
    const charge = await newCharge(installments[1]!, 'e5-integracao-0002');
    const delivery = await simulator.payBoleto(charge.providerChargeId);
    const eventId = JSON.parse(delivery.body).id as string;
    await expect(service.handle('parceiro', Buffer.from(delivery.body), { ...delivery.headers, 'asaas-access-token': 'token-errado-do-teste' }))
      .rejects.toMatchObject({ statusCode: 400, code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID' });
    expect((await admin.query("SELECT count(*)::int AS n FROM provider_webhook_events WHERE provider = 'parceiro_asaas' AND event_id = $1", [eventId])).rows[0].n).toBe(0);
    expect(await settlementsOf(installments[1]!)).toEqual([]);
    // O aviso verdadeiro depois: processa.
    expect((await service.handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status).toBe('processado');
  });

  it('parcela já paga por outro meio → pagamento sem título (titulo_pago), nenhuma baixa nova; cobrança paga', async () => {
    const charge = await newCharge(installments[2]!, 'e5-integracao-0003');
    const account = (await admin.query('SELECT id FROM fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2 AND is_default', [scopes.a.tenantId, scopes.a.companyId])).rows[0].id as string;
    const today = (await admin.query("SELECT to_char((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM-DD') AS d")).rows[0].d as string;
    await database.withTenantScope(scopes.a, (tx) => ledgerService().settle(tx, { actorId: 'usuario-e5', access: 'system', via: 'api' }, scopes.a,
      { installmentId: installments[2]!, paidOn: today, bankAccountId: account, method: 'pix', source: 'manual', idempotencyKey: 'e5-baixa-manual-0003' }));
    const delivery = await simulator.payBoleto(charge.providerChargeId);
    expect((await service.handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status).toBe('processado');
    expect(await settlementsOf(installments[2]!)).toHaveLength(1);
    const pending = (await admin.query('SELECT reason, status, amount_cents, charge_id FROM fin_unapplied_payments WHERE installment_id = $1', [installments[2]])).rows;
    expect(pending).toEqual([{ reason: 'titulo_pago', status: 'pendente', amount_cents: '40000', charge_id: charge.id }]);
    expect((await admin.query('SELECT status FROM fin_charges WHERE id = $1', [charge.id])).rows[0].status).toBe('paga');
  });

  it('REQ-F3-020: aviso parado — dois pedidos ao mesmo tempo dão uma baixa; outra empresa não vê nem manda tentar; a trilha tem quem pediu', async () => {
    const [installmentId] = await seedTitle(scopes.a, [40_000], ['2026-12-10']);
    const charge = await newCharge(installmentId!, 'e5-integracao-parado');
    await simulator.payBoleto(charge.providerChargeId);
    await admin.query(`INSERT INTO fin_charge_payment_rechecks (tenant_id, company_id, charge_id, provider, provider_charge_id, first_notice_at, next_check_at, attempts,
        last_provider_status, resolved_at, resolution, created_by)
      VALUES ($1, $2, $3, 'parceiro_asaas', $4, now() - interval '40 days', now(), 120, 'sem_resposta', now(), 'prazo_esgotado', 'sistema:cobranca')`,
    [scopes.a.tenantId, scopes.a.companyId, charge.id, charge.providerChargeId]);
    const mine = async (scope: FinanceScope) => (await service.listStoppedNotices(scope)).filter((item) => item.chargeId === charge.id);
    expect(await mine(scopes.a)).toMatchObject([{ state: 'parado', reason: 'sem_resposta', amountCents: 40_000, payerName: 'Cliente Sintético Ltda' }]);
    const asked: string[] = [];
    const retry = (scope: FinanceScope) => service.retryStoppedNotice({ actorId: 'user-financeiro', audit: async (event) => { asked.push(`${event.action}:${event.recordId}`); } }, scope, charge.id);
    for (const scope of [scopes.b, scopes.c]) {
      expect(await mine(scope)).toEqual([]);
      await expect(retry(scope)).rejects.toMatchObject({ code: 'PAYMENT_NOTICE_NOT_FOUND' });
    }
    expect(asked).toEqual([]);
    const results = await Promise.all([retry(scopes.a), retry(scopes.a)]);
    expect(results).toEqual([{ state: 'pago', reason: null }, { state: 'pago', reason: null }]);
    expect(await settlementsOf(installmentId!)).toEqual([{ source: 'cobranca', source_ref: charge.providerChargeId, total_cents: '40000', kind: 'baixa' }]);
    expect(asked[0]).toBe(`charge.payment_recheck_retried:${charge.id}`);
    expect(await mine(scopes.a)).toEqual([]);
  });

  it('cobrança cancelada no DZ23 e paga no parceiro: o gatilho recusa "paga" e o dinheiro vira pendência (cobranca_encerrada)', async () => {
    const charge = await newCharge(installments[3]!, 'e5-integracao-0004');
    await database.withTenantScope(scopes.a, (tx) => tx.execute(
      // Cancelada no DZ23 sem ter chegado ao parceiro (cancelamento depois do commit que falhou).
      sql`UPDATE fin_charges SET status = 'cancelada', cancel_reason = 'Teste', cancelled_at = now(), cancelled_by = 'teste' WHERE id = ${charge.id}::uuid`));
    const blocked = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_charges SET status = 'paga', paid_at = now(), paid_cents = 1 WHERE id = $1", [charge.id])));
    expect(blocked.code).toBe('23514');
    const delivery = await simulator.payBoleto(charge.providerChargeId);
    expect((await service.handle('parceiro', Buffer.from(delivery.body), delivery.headers)).status).toBe('processado');
    expect((await admin.query('SELECT status FROM fin_charges WHERE id = $1', [charge.id])).rows[0].status).toBe('cancelada');
    expect((await admin.query('SELECT reason, amount_cents FROM fin_unapplied_payments WHERE charge_id = $1', [charge.id])).rows).toEqual([{ reason: 'cobranca_encerrada', amount_cents: '40000' }]);
    expect(await settlementsOf(installments[3]!)).toEqual([]);
  });

  it('F3-FIX4 (5.3): o down da 001200 RECUSA com pagamento sem título pendente (mensagem clara) e não apaga nada', async () => {
    expect((await admin.query("SELECT count(*)::int AS n FROM fin_unapplied_payments WHERE status = 'pendente'")).rows[0].n).toBeGreaterThan(0);
    const script = readFileSync(fileURLToPath(new URL('../api/src/database/migration/scripts/down/20261203001200_f3_pagamentos_sem_titulo.sql', import.meta.url)), 'utf8');
    await admin.query('BEGIN');
    let failure: { message?: string; hint?: string } | null = null;
    try {
      await admin.query(script);
    } catch (error) {
      failure = error as { message?: string; hint?: string };
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(failure?.message).toMatch(/DZ23_F3_PAGAMENTOS_SEM_TITULO_PENDING/u);
    expect(failure?.hint).toMatch(/Resolva ou exporte os pagamentos sem título pendentes/u);
    expect((await admin.query("SELECT to_regclass('public.fin_unapplied_payments') IS NOT NULL AS ok")).rows[0].ok).toBe(true);
  });

  it('find_charge_owner / _by_id devolvem só a empresa; desconhecido → nada; PaymentIntent também acha', async () => {
    const owners = new DrizzlePaymentWebhookOwners(database);
    expect(await owners.chargeOwner('parceiro_asaas', paidChargeRef)).toEqual(scopes.a);
    expect(await owners.chargeOwner('pix_bcb', paidChargeRef)).toBeNull();
    expect(await owners.chargeOwner('parceiro_asaas', 'pay_inexistente')).toBeNull();
    const id = (await admin.query('SELECT id FROM fin_charges WHERE provider_charge_id = $1', [paidChargeRef])).rows[0].id as string;
    expect(await owners.chargeOwnerById('parceiro_asaas', id)).toEqual(scopes.a);
    expect(await owners.chargeOwnerById('stripe', id)).toBeNull();
    const columns = await asApp({ tenantId: '', companyId: '' }, async () => (await app.query('SELECT * FROM dz23_private.find_charge_owner($1, $2)', ['parceiro_asaas', paidChargeRef])).fields.map((field) => field.name));
    expect(columns).toEqual(['tenant_id', 'company_id']);
    // PaymentIntent gravado uma vez: guarda recusa trocar.
    await asApp(scopes.a, async () => {
      await app.query("UPDATE fin_charges SET provider_payment_ref = 'pi_e5_teste' WHERE id = $1", [id]);
      const found = (await app.query('SELECT tenant_id FROM dz23_private.find_charge_owner($1, $2)', ['parceiro_asaas', 'pi_e5_teste'])).rows;
      expect(found).toEqual([{ tenant_id: scopes.a.tenantId }]);
      const changed = await errorOf(app.query("UPDATE fin_charges SET provider_payment_ref = 'pi_outro' WHERE id = $1", [id]));
      expect(changed.code).toBe('42501');
    });
  });

  it('F3-FIX6: lista de pagamentos sem título — página depois da última vem vazia com o TOTAL certo (não 0)', async () => {
    const repository = new DrizzlePaymentWebhookRepository();
    const expected = (await admin.query('SELECT count(*)::int AS n FROM fin_unapplied_payments WHERE tenant_id = $1 AND company_id = $2', [scopes.a.tenantId, scopes.a.companyId])).rows[0].n;
    expect(expected).toBeGreaterThan(0);
    const first = await database.withTenantScope(scopes.a, (tx) => repository.listUnapplied(tx, scopes.a, { page: 1, pageSize: 1 }));
    expect(first).toMatchObject({ total: expected });
    const beyond = await database.withTenantScope(scopes.a, (tx) => repository.listUnapplied(tx, scopes.a, { page: expected + 5, pageSize: 1 }));
    expect(beyond).toEqual({ items: [], total: expected });
    const pending = await database.withTenantScope(scopes.a, (tx) => repository.listUnapplied(tx, scopes.a, { status: 'resolvido', page: 99, pageSize: 10 }));
    expect(pending.items).toEqual([]);
    expect(pending.total).toBe((await admin.query("SELECT count(*)::int AS n FROM fin_unapplied_payments WHERE tenant_id = $1 AND company_id = $2 AND status = 'resolvido'",
      [scopes.a.tenantId, scopes.a.companyId])).rows[0].n);
  });

  it('pagamento sem título: só pendente → resolvido (uma vez), sem mudar valor, sem DELETE; B e C (mesmo inquilino) não leem nem gravam', async () => {
    const row = (await admin.query("SELECT id, charge_id, installment_id FROM fin_unapplied_payments WHERE tenant_id = $1 AND reason = 'titulo_pago'", [scopes.a.tenantId])).rows[0];
    for (const other of [scopes.b, scopes.c]) {
      const seen = await asApp(other, async () => (await app.query('SELECT count(*)::int AS n FROM fin_unapplied_payments')).rows[0].n);
      expect(seen).toBe(0);
      const foreign = await errorOf(asApp(other, () => app.query(`INSERT INTO fin_unapplied_payments (id, tenant_id, company_id, charge_id, installment_id, provider,
        provider_charge_id, amount_cents, paid_at, paid_on, reason, created_by) VALUES ($1, $2, $3, $4, $5, 'parceiro_asaas', 'pay_x', 1, now(), current_date, 'valor_maior', 'teste')`,
      [randomUUID(), scopes.a.tenantId, scopes.a.companyId, row.charge_id, row.installment_id])));
      expect(foreign.code).toBe('42501');
      const updated = await asApp(other, async () => (await app.query("UPDATE fin_unapplied_payments SET status = 'resolvido', resolution = 'credito_do_cliente', resolved_by = 'b', resolved_at = now() WHERE id = $1", [row.id])).rowCount);
      expect(updated).toBe(0);
    }
    const amount = await errorOf(asApp(scopes.a, () => app.query('UPDATE fin_unapplied_payments SET amount_cents = 1 WHERE id = $1', [row.id])));
    expect(amount.code).toBe('42501');
    const deleted = await errorOf(asApp(scopes.a, () => app.query('DELETE FROM fin_unapplied_payments WHERE id = $1', [row.id])));
    expect(deleted.code).toBe('42501');
    const repository = new DrizzlePaymentWebhookRepository();
    const resolution = { resolution: 'credito_do_cliente' as const, resolutionInstallmentId: null, resolutionSettlementId: null, resolutionNote: 'teste', resolvedBy: 'user-fin', resolvedAt: NOW.toISOString() };
    const first = await database.withTenantScope(scopes.a, (tx) => repository.resolveUnapplied(tx, scopes.a, row.id, resolution));
    expect(first).toMatchObject({ status: 'resolvido', resolution: 'credito_do_cliente' });
    expect(await database.withTenantScope(scopes.a, (tx) => repository.resolveUnapplied(tx, scopes.a, row.id, resolution))).toBeNull();
    const back = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_unapplied_payments SET status = 'resolvido', resolution = 'devolvido_ao_cliente' WHERE id = $1", [row.id])));
    expect(back.code).toBe('42501');
  });

  it('token do webhook do Pix: só o hash; um ativo por empresa; find_pix_webhook_owner acha a empresa e ignora o revogado', async () => {
    const repository = new DrizzlePaymentWebhookRepository();
    const token = 'x'.repeat(43);
    const sha = createHash('sha256').update(token).digest('hex');
    const first = randomUUID();
    await database.withTenantScope(scopes.a, async (tx) => {
      await repository.insertPixHook(tx, scopes.a, { id: first, tokenSha256: sha, createdBy: 'user-dono' });
      await repository.activatePixHook(tx, scopes.a, first, 'user-dono', NOW.toISOString());
    });
    const owners = new DrizzlePaymentWebhookOwners(database);
    expect(await owners.pixHookOwner(sha)).toEqual(scopes.a);
    const second = randomUUID();
    const otherSha = createHash('sha256').update('y'.repeat(43)).digest('hex');
    const duplicateActive = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_pix_webhook_hooks (id, tenant_id, company_id, token_sha256, activated_at, created_by)
      VALUES ($1, $2, $3, $4, now(), 'teste')`, [second, scopes.a.tenantId, scopes.a.companyId, otherSha])));
    expect(duplicateActive.code).toBe('23505');
    await database.withTenantScope(scopes.a, async (tx) => {
      await repository.insertPixHook(tx, scopes.a, { id: second, tokenSha256: otherSha, createdBy: 'user-dono' });
      await repository.activatePixHook(tx, scopes.a, second, 'user-dono', NOW.toISOString());
    });
    expect(await owners.pixHookOwner(sha)).toBeNull();
    expect(await owners.pixHookOwner(otherSha)).toEqual(scopes.a);
    const tokenColumns = (await admin.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'fin_pix_webhook_hooks' AND column_name LIKE 'token%'")).rows;
    expect(tokenColumns).toEqual([{ column_name: 'token_sha256' }]);
  });

  it('F3-FIX4 (5.1): aviso "pago" com o parceiro ainda "ativa" → ignorado + reconsulta gravada; o parceiro confirma → a rotina dá UMA baixa (e só a A vê)', async () => {
    const draft = titleDraft(fxA!, { partyId: partyA!, description: 'Venda nº 889', parts: [40_000], dueDates: ['2026-12-16'] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    const installmentId = draft.installments[0]!.id;
    const charge = await newCharge(installmentId, 'fix4-reconsulta-0001');
    // Aviso antecipado (o parceiro ainda tem a cobrança pendente): o corpo de um aviso de pagamento com o id desta cobrança.
    const template = await simulator.payBoleto(paidChargeRef);
    const early = JSON.parse(template.body) as { id: string; payment: Record<string, unknown> };
    early.id = `evt_fix4_${randomUUID()}`;
    early.payment = { ...early.payment, id: charge.providerChargeId };
    expect((await service.handle('parceiro', Buffer.from(JSON.stringify(early)), template.headers)).status).toBe('ignorado');
    const open = (await admin.query('SELECT charge_id::text AS charge, provider, resolved_at, attempts FROM fin_charge_payment_rechecks WHERE charge_id = $1', [charge.id])).rows;
    expect(open).toEqual([{ charge: charge.id, provider: 'parceiro_asaas', resolved_at: null, attempts: 0 }]);
    expect(await settlementsOf(installmentId)).toEqual([]);

    // Ainda não é a hora → nada; o parceiro confirma e a hora chega → a rotina dá a baixa uma vez.
    expect(await service.recheckPending(scopes.a)).toMatchObject({ checked: 0 });
    await simulator.payBoleto(charge.providerChargeId);
    await admin.query("UPDATE fin_charge_payment_rechecks SET next_check_at = now() - interval '1 minute' WHERE charge_id = $1", [charge.id]);
    expect(await service.recheckPending(scopes.b)).toMatchObject({ checked: 0 });
    expect(await service.recheckPending(scopes.a)).toMatchObject({ checked: 1, settled: 1, failed: 0 });
    expect(await service.recheckPending(scopes.a)).toMatchObject({ checked: 0 });
    expect(await settlementsOf(installmentId)).toEqual([{ source: 'cobranca', source_ref: charge.providerChargeId, total_cents: '40000', kind: 'baixa' }]);
    expect((await admin.query('SELECT status FROM fin_charges WHERE id = $1', [charge.id])).rows[0]).toEqual({ status: 'paga' });
    expect((await admin.query('SELECT resolution FROM fin_charge_payment_rechecks WHERE charge_id = $1', [charge.id])).rows[0]).toEqual({ resolution: 'paga' });

    // RLS e privilégio: B e C não veem; o app não apaga nem troca a cobrança da reconsulta.
    for (const other of [scopes.b, scopes.c]) {
      expect(await asApp(other, async () => (await app.query('SELECT count(*)::int AS n FROM fin_charge_payment_rechecks')).rows[0].n)).toBe(0);
    }
    expect((await errorOf(asApp(scopes.a, () => app.query('DELETE FROM fin_charge_payment_rechecks WHERE charge_id = $1', [charge.id])))).code).toBe('42501');
    expect((await errorOf(asApp(scopes.a, () => app.query('UPDATE fin_charge_payment_rechecks SET charge_id = charge_id WHERE charge_id = $1', [charge.id])))).code).toBe('42501');
  });

  it('rotina de retentativa: parcela cancelada com cobrança viva no parceiro → cancela lá e grava cancelada (sistema:cobranca)', async () => {
    const [installmentId] = await seedTitle(scopes.a, [40_000], ['2026-12-18']);
    const charge = await newCharge(installmentId!, 'e5-integracao-0005');
    await database.withTenantScope(scopes.a, (tx) => ledgerService().cancelInstallments(tx, { actorId: 'usuario-e5', access: 'system', via: 'api' }, scopes.a,
      { installmentIds: [installmentId!], reason: 'Cliente desistiu (teste)' }));
    const repository = new DrizzlePaymentWebhookRepository();
    const pending = await database.withTenantScope(scopes.a, (tx) => repository.listCancelPending(tx, scopes.a, 50));
    expect(pending).toEqual(expect.arrayContaining([{ chargeId: charge.id, installmentId: installmentId!, reason: 'parcela_cancelada' }]));
    const cancelAudits: AuditEvent[] = [];
    const report = await runChargeCancelRetry({
      repository, transaction: (scope, work) => database.withTenantScope(scope, work), charges,
      audit: async (_scope, event) => {
        cancelAudits.push(event as AuditEvent);
      },
    }, scopes.a, async () => undefined);
    expect(report.failed).toBe(0);
    expect(report.processed).toBeGreaterThanOrEqual(1);
    expect((await admin.query('SELECT status, cancelled_by FROM fin_charges WHERE id = $1', [charge.id])).rows[0]).toEqual({ status: 'cancelada', cancelled_by: 'sistema:cobranca' });
    expect(simulator.requests.some((request) => request.method === 'DELETE' && request.path.includes(charge.providerChargeId))).toBe(true);
    expect(cancelAudits.some((event) => event.action === 'charge.cancel' && event.actorKind === 'system')).toBe(true);
    expect(await database.withTenantScope(scopes.a, (tx) => repository.listCancelPending(tx, scopes.a, 50))).not.toContainEqual(expect.objectContaining({ chargeId: charge.id }));
  });
});
