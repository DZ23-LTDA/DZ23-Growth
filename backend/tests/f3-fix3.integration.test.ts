import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/index.js';
import { transactionalFinanceAuditWriter } from '../api/src/finance/pos-finance-ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createBatchPartnerResolver, DrizzlePaymentBatchesRepository, PaymentBatchesService, postgresPaymentBatchesBackend } from '../api/src/payments/batches/index.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { DrizzlePaymentWebhookRepository } from '../api/src/payments/webhooks/index.js';
import { startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ownerAccess } from './helpers/payment-batches-fixtures.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { BatchesContext } from '../api/src/payments/batches/index.js';
import type { ChargeContext, NewCharge } from '../api/src/payments/charges/index.js';
import type { PartnerEnv } from '../api/src/payments/partner/index.js';
import type { PaymentRouterEnv } from '../api/src/payments/payment-router.js';
import type { FinanceLedgerHarness, LedgerFixture } from './helpers/finance-ledger-contract.js';

/*
 * F3-FIX3 no Postgres real (banco descartável dz23_f3_fix3, migrações até a 001400; nenhuma migração nova),
 * como dz23_app, com o adaptador do parceiro (Asaas) falando HTTP com o SIMULADOR local:
 *   - item 1: a rotina de retentativa lista a tentativa INCERTA da parcela cancelada e a resolve no parceiro;
 *   - item 7: reprogramação para data ANTERIOR (trilha finance.installment.reschedule) vira cancelamento pendente;
 *   - item 5: a liberação da marca "em envio" é compare-and-set no banco (marca de outro processo fica);
 *   - item 3: desativar a conta do caixa do PDV é recusado (409) e nada muda; corrida com quem grava as
 *     configurações não deixa a conta configurada desativada;
 *   - item 6: item de lote agendado, executado no parceiro SEM aviso, é achado pela reconsulta (GET por id) e
 *     dá UMA baixa; nenhum POST novo no parceiro;
 *   - empresa C do MESMO inquilino não enxerga nada da A em nenhuma das leituras novas.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scopes: { a: FinanceScope; c: FinanceScope } = { a: { tenantId, companyId: randomUUID() }, c: { tenantId, companyId: randomUUID() } };
const NOW = new Date('2026-12-03T15:00:00.000Z');
const actor = { actorId: 'usuario-fix3', access: 'system' as const, via: 'api' as const };

describeWithDatabase('F3-FIX3: pendências das ondas 4 e 5 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let simulator: PartnerSimulator;
  let charges: ChargesService<DatabaseTransaction>;
  let router: ReturnType<typeof createPaymentProviderRouter>;
  let fx: LedgerFixture;
  const writer = transactionalFinanceAuditWriter();

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => scopes.a,
  });
  // A trilha vai de verdade para audit_trail (a retentativa lê a reprogramação de lá).
  const ledger = () => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: (event, tx, who) => writer(event, tx, who), now: () => NOW }));
  const chargeContext: ChargeContext = { actorId: 'usuario-fix3', audit: async () => undefined, authorize: () => undefined };

  async function receivable(parts: number[], dueDates: string[]): Promise<string[]> {
    const draft = titleDraft(fx, { description: 'Venda nº 4501', parts, dueDates });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    return draft.installments.map((item) => item.id);
  }

  /** Grava a cobrança como a E1 (tentativa 'criando') e leva ao estado pedido pelo repositório (o caminho do app). */
  async function charge(installmentId: string, dueDate: string, target: { status: 'ativa'; providerChargeId: string } | { status: 'falhou'; uncertain: true }): Promise<string> {
    const id = randomUUID();
    const repository = new DrizzleChargesRepository(database);
    const row: NewCharge = { id, installmentId, kind: 'boleto_pix', provider: 'parceiro_asaas', simulated: true, amountCents: 40_000, dueDate, expiresAt: null,
      description: 'Venda nº 4501 — parcela', terms: { fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null, graceDays: 0 }, maxInstallments: null,
      payer: { name: 'Cliente Sintético', document: { kind: 'cnpj', value: '11222333000181' }, email: null, phone: null,
        address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' } },
      publicTokenHash: randomUUID().replace(/-/gu, '').padEnd(64, '0').slice(0, 64), replacesChargeId: null, idempotencyKey: `fix3-${id}`, createdBy: 'usuario-fix3' };
    await database.withTenantScope(scopes.a, async (tx) => {
      expect(await repository.insert(tx, scopes.a, row)).toBe('inserted');
      const patch = target.status === 'ativa'
        ? { status: 'ativa' as const, providerChargeId: target.providerChargeId, updatedBy: 'usuario-fix3' }
        : { status: 'falhou' as const, failureCode: 'PAYMENT_PROVIDER_TIMEOUT', failureMessage: 'sem resposta', outcomeUncertain: true, updatedBy: 'usuario-fix3' };
      expect(await repository.update(tx, scopes.a, id, 'criando', patch)).not.toBeNull();
    });
    return id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-FIX3', 'active')", [tenantId, `tenant-f3fix3-${tenantId}`]);
    for (const scope of [scopes.a, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX3', 'active')", [scope.companyId, scope.tenantId, `company-f3fix3-${scope.companyId}`]);
    }
    fx = await ledgerFixture(harness(), scopes.a);
    await ledgerFixture(harness(), scopes.c);
    simulator = await startPartnerSimulator();
    const env: PaymentRouterEnv = { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
      PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url, PAYMENT_CARD_PROVIDER: 'none' };
    const repository = new DrizzleChargesRepository(database);
    router = createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS });
    charges = new ChargesService<DatabaseTransaction>({
      backend: { repository, publicScope: repository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      router, publicBaseUrl: 'https://app.dz23.test',
      tokenSecret: 'segredo-de-teste-da-fix3-com-32-bytes!!', now: () => NOW,
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    // O simulador numera as cobranças a partir do zero em cada execução: sem limpar, a próxima execução no mesmo banco
    // bateria no único (provider, provider_charge_id). O resto fica (banco descartável; trilha e razão são só inserção).
    await admin.query('DELETE FROM outside_sends WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM fin_charges WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('itens 1 e 7: a retentativa lista a INCERTA da parcela cancelada e a ativa da parcela reprogramada para ANTES; a C não vê nada', async () => {
    const [cancelada, antecipada, adiada, intacta] = await receivable([40_000, 40_000, 40_000, 40_000], ['2026-12-18', '2026-12-18', '2026-12-18', '2026-12-18']);
    const incerta = await charge(cancelada!, '2026-12-18', { status: 'falhou', uncertain: true });
    const ativaAntes = await charge(antecipada!, '2026-12-18', { status: 'ativa', providerChargeId: `pay_fix3_antes_${randomUUID()}` });
    const ativaDepois = await charge(adiada!, '2026-12-18', { status: 'ativa', providerChargeId: `pay_fix3_depois_${randomUUID()}` });
    await charge(intacta!, '2026-12-18', { status: 'ativa', providerChargeId: `pay_fix3_intacta_${randomUUID()}` });
    await database.withTenantScope(scopes.a, async (tx) => {
      await ledger().cancelInstallments(tx, actor, scopes.a, { installmentIds: [cancelada!], reason: 'Cliente desistiu (teste FIX3)' });
      await ledger().reschedule(tx, actor, scopes.a, { installmentId: antecipada!, dueDate: '2026-12-11', reason: 'Antecipado (teste FIX3)' });
      await ledger().reschedule(tx, actor, scopes.a, { installmentId: adiada!, dueDate: '2026-12-28', reason: 'Adiado (teste FIX3)' });
    });
    const repository = new DrizzlePaymentWebhookRepository();
    const pending = await database.withTenantScope(scopes.a, (tx) => repository.listCancelPending(tx, scopes.a, 50));
    expect(pending).toEqual(expect.arrayContaining([
      { chargeId: incerta, installmentId: cancelada, reason: 'parcela_cancelada' },
      { chargeId: ativaAntes, installmentId: antecipada, reason: 'parcela_reprogramada' },
      { chargeId: ativaDepois, installmentId: adiada, reason: 'parcela_reprogramada' },
    ]));
    expect(pending.map((item) => item.installmentId)).not.toContain(intacta);
    expect(await database.withTenantScope(scopes.c, (tx) => repository.listCancelPending(tx, scopes.c, 50))).toEqual([]);

    // Enquanto o parceiro não mostra a cobrança, a dúvida fica e nada é criado lá.
    const cancel = () => charges.cancelForInstallment(chargeContext, scopes.a, { installmentId: cancelada!, reason: 'Parcela cancelada (teste FIX3)' });
    await expect(cancel()).rejects.toMatchObject({ code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED' });
    expect(simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/payments')).toEqual([]);

    // O pedido chegou ao parceiro: a incerta é achada e cancelada lá.
    const { provider } = await router.resolveByKey(scopes.a, 'parceiro_asaas', { chargePublicUrl: 'https://app.dz23.test/x' });
    await provider.createCharge({ chargeId: incerta, kind: 'boleto_pix', amountCents: 40_000, dueDate: '2026-12-18', description: 'Venda nº 4501 — parcela',
      payer: { name: 'Cliente Sintético', document: { kind: 'cnpj', value: '11222333000181' }, email: null, phone: null,
        address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' } },
      terms: { fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null, graceDays: 0 } });
    const resolved = await cancel();
    expect(resolved).toMatchObject({ id: incerta, status: 'falhou', outcomeUncertain: false, providerChargeId: expect.any(String) });
    expect(simulator.requests.some((request) => request.method === 'DELETE' && request.path === `/v3/payments/${resolved!.providerChargeId}`)).toBe(true);
    expect((await admin.query('SELECT outcome_uncertain, sending_at FROM fin_charges WHERE id = $1', [incerta])).rows[0]).toEqual({ outcome_uncertain: false, sending_at: null });
    const after = await database.withTenantScope(scopes.a, (tx) => repository.listCancelPending(tx, scopes.a, 50));
    expect(after.map((item) => item.chargeId)).not.toContain(incerta);
  });

  it('item 5: a liberação só apaga a marca "em envio" se ainda for a gravada (compare-and-set no banco)', async () => {
    const [parcela] = await receivable([40_000], ['2026-12-21']);
    const id = await charge(parcela!, '2026-12-21', { status: 'falhou', uncertain: true });
    const repository = new DrizzleChargesRepository(database);
    const markA = '2026-12-03T15:00:00.123Z';
    const markB = '2026-12-03T15:03:00.456Z';
    await database.withTenantScope(scopes.a, async (tx) => {
      expect(await repository.claimUncertain(tx, scopes.a, id, { at: markA, staleBefore: '2026-12-03T14:58:00.000Z', updatedBy: 'processo-a' })).not.toBeNull();
      expect(await repository.claimUncertain(tx, scopes.a, id, { at: markB, staleBefore: '2026-12-03T15:01:00.000Z', updatedBy: 'processo-b' })).not.toBeNull();
      // A tenta liberar com a marca DELA: não acha (a marca agora é de B) e nada muda.
      expect(await repository.update(tx, scopes.a, id, 'falhou', { sendingAt: null, updatedBy: 'processo-a' }, { sendingAt: markA })).toBeNull();
    });
    expect((await admin.query('SELECT sending_at FROM fin_charges WHERE id = $1', [id])).rows[0].sending_at.toISOString()).toBe(markB);
    await database.withTenantScope(scopes.a, async (tx) => {
      expect(await repository.update(tx, scopes.a, id, 'falhou', { sendingAt: null, updatedBy: 'processo-b' }, { sendingAt: markB })).toMatchObject({ sendingAt: null });
    });
  });

  it('item 3: a conta do caixa do PDV não é desativada (409, nada muda); na corrida com quem grava a configuração, a conta não fica desativada e configurada', async () => {
    const setup = new DrizzleFinanceSetupRepository();
    const caixa = await database.withTenantScope(scopes.a, (tx) => setup.saveBankAccount(tx, scopes.a, { name: 'Caixa da loja FIX3', kind: 'caixa', openingDate: '2026-12-01' }, 'dono'));
    await database.withTenantScope(scopes.a, (tx) => setup.saveSettings(tx, scopes.a, { posCashAccountId: caixa.id }, 'dono'));
    const refused = await database.withTenantScope(scopes.a, (tx) => setup.saveBankAccount(tx, scopes.a, { id: caixa.id, active: false }, 'dono'))
      .then(() => null, (error: unknown) => error as { code: string; statusCode: number; message: string });
    expect(refused).toMatchObject({ code: 'FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS', statusCode: 409 });
    expect(refused!.message).toMatch(/dinheiro do PDV/u);
    expect((await admin.query('SELECT active FROM fin_bank_accounts WHERE id = $1', [caixa.id])).rows[0]).toEqual({ active: true });

    // Corrida: a configuração (que trava as contas ativas com FOR SHARE) ainda aberta; a desativação espera e, depois do
    // commit, vê a conta configurada e desiste. Nunca termina com a conta desativada e configurada.
    const cartao = await database.withTenantScope(scopes.a, (tx) => setup.saveBankAccount(tx, scopes.a, { name: 'Maquininha FIX3', kind: 'corrente', openingDate: '2026-12-01' }, 'dono'));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let saved!: () => void;
    const settingsSaved = new Promise<void>((resolve) => { saved = resolve; });
    const configure = database.withTenantScope(scopes.a, async (tx) => {
      await setup.saveSettings(tx, scopes.a, { posCardAccountId: cartao.id }, 'dono');
      saved();
      await hold;
    });
    await settingsSaved;
    const deactivate = database.withTenantScope(scopes.a, (tx) => setup.saveBankAccount(tx, scopes.a, { id: cartao.id, active: false }, 'dono'))
      .then(() => 'desativou', (error: unknown) => String((error as { code?: string }).code));
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await configure;
    expect(await deactivate).toBe('FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS');
    const final = (await admin.query('SELECT a.active, s.pos_card_account_id FROM fin_bank_accounts a JOIN fin_settings s ON s.tenant_id = a.tenant_id AND s.company_id = a.company_id WHERE a.id = $1',
      [cartao.id])).rows[0];
    expect(final).toEqual({ active: true, pos_card_account_id: cartao.id });
  });

  it('item 6: item de lote executado no parceiro sem aviso → a reconsulta (GET por id) acha pago e dá UMA baixa; nada novo é criado no parceiro', async () => {
    const env: PartnerEnv = { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url };
    const serviceAt = (at: string) => new PaymentBatchesService<DatabaseTransaction>({
      backend: postgresPaymentBatchesBackend(database),
      partner: createBatchPartnerResolver({ env, connections: NO_PAYMENT_CONNECTIONS }),
      systemAudit: async (event, transaction) => {
        if (transaction) await writer(event, transaction, { actorId: event.actorId ?? 'sistema:lote', access: 'system', via: 'lote' });
      },
      now: () => new Date(at),
    });
    const context = (actorId: string): BatchesContext => ({ scope: scopes.a, actorId, access: ownerAccess,
      audit: async (event, transaction) => { if (transaction) await writer({ ...event, scope: scopes.a }, transaction, { actorId, access: 'system', via: 'lote' }); } });
    const draft = titleDraft(fx, { direction: 'pagar', parts: [120_000], description: 'Fornecedor FIX3', dueDates: ['2026-12-20'] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    const before = serviceAt('2026-12-03T15:00:00.000Z');
    const created = await before.create(context('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', idempotencyKey: 'fix3-lote-integracao',
      items: [{ installmentId: draft.installments[0]!.id, method: 'pix_chave', target: 'fornecedor-fix3@exemplo.test' }] });
    await before.submit(context('montador'), created.detail.batch.id);
    await before.approve(context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    const sent = await before.send(context('aprovador1'), created.detail.batch.id);
    const item = sent.detail.items[0]!;
    expect(item.status).toBe('agendado');
    // O parceiro executa e o aviso se perde (aqui: nunca é entregue).
    await simulator.executePayment(item.providerPaymentId!.slice('transfer:'.length));
    expect(await before.recheckScheduled(scopes.a)).toEqual({ checked: 0, paid: 0, failed: 0, errors: [] }); // antes do dia: nada
    const posts = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/transfers').length;
    const onDay = serviceAt('2026-12-10T18:00:00.000Z');
    expect(await onDay.recheckScheduled(scopes.a)).toEqual({ checked: 1, paid: 1, failed: 0, errors: [] });
    expect(await onDay.recheckScheduled(scopes.a)).toEqual({ checked: 0, paid: 0, failed: 0, errors: [] });
    expect(simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/transfers').length).toBe(posts);
    expect(simulator.requests.some((request) => request.method === 'GET' && request.path === `/v3/transfers/${item.providerPaymentId!.slice('transfer:'.length)}`)).toBe(true);
    const settlements = (await admin.query("SELECT source, source_ref, principal_cents::int AS principal FROM fin_settlements WHERE installment_id = $1 AND reversal_of IS NULL",
      [draft.installments[0]!.id])).rows;
    expect(settlements).toEqual([{ source: 'lote', source_ref: item.providerPaymentId, principal: 120_000 }]);
    expect((await admin.query('SELECT status FROM fin_payment_batch_items WHERE id = $1', [item.id])).rows[0]).toEqual({ status: 'pago' });
    expect(await database.withTenantScope(scopes.c, (tx) => new DrizzlePaymentBatchesRepository().listScheduledItems(tx, scopes.c, { dueBy: '2026-12-31', limit: 50 }))).toEqual([]);
  });
});
