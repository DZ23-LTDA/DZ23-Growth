import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { createDdaPartnerResolver, DdaService, postgresDdaBackend } from '../api/src/banking/dda/index.js';
import { DrizzleReconciliationRepository, ReconciliationService, postgresReconciliationDeps } from '../api/src/banking/reconciliation/index.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { postgresLedgerCommissionPayables } from '../api/src/commissions/ledger-commission-payables.adapter.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { RecurrencesService, postgresRecurrencesBackend } from '../api/src/finance/recurrences/recurrences.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ImportService, postgresImportBackend } from '../api/src/imports/index.js';
import { DrizzleWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { createBatchPartnerResolver, PaymentBatchesService, postgresPaymentBatchesBackend } from '../api/src/payments/batches/index.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { DrizzlePixMandatesRepository, PixMandatesService } from '../api/src/payments/mandates/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { DrizzlePaymentWebhookOwners, DrizzlePaymentWebhookRepository, PaymentWebhookService, ledgerSettlementPort } from '../api/src/payments/webhooks/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { buildBoleto, startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { startPixBcbSimulator, type PixBcbSimulator } from '../scripts/simuladores/pix-bcb-simulador.js';
import { businessToday } from '../shared/src/finance.js';
import { awayFromMidnight } from './helpers/away-from-midnight.js';
import { COMPANY_CNPJ, ownerAccess as ddaOwner } from './helpers/dda-fixtures.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ownerAccess } from './helpers/payment-batches-fixtures.js';
import { FakeWebhookProvider, goodHeaders, webhookBody } from './helpers/payment-webhooks-fixtures.js';
import { reconActor } from './helpers/reconciliation-service-contract.js';

import type { DdaContext } from '../api/src/banking/dda/index.js';
import type { CommissionWriteContext } from '../api/src/commissions/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { RecurrenceContext } from '../api/src/finance/recurrences/recurrences.service.js';
import type { ImportContext } from '../api/src/imports/index.js';
import type { BatchesContext } from '../api/src/payments/batches/index.js';
import type { PaymentRouterEnv } from '../api/src/payments/payment-router.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { LedgerFixture } from './helpers/finance-ledger-contract.js';

await awayFromMidnight();

/*
 * FIX-F6-RISCO (R-F6-54, item 1) no Postgres real, como dz23_app: lotes, cobranças, avisos, Pix Automático, DDA, conciliação, importação,
 * recorrências e comissões. Cada caso usa os SERVIÇOS reais dos dois lados e duas conexões. `collide` para a primeira operação logo depois de
 * uma consulta escolhida (em geral a 1ª trava), começa a segunda, espera ela ficar presa numa trava (pg_locks) ou terminar, e solta a primeira:
 * ordem de travas trocada vira impasse (40P01) sempre, sem depender de sorte. Tudo SINTETICO.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const PERSON: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };
const DAY = businessToday(new Date(), 'America/Sao_Paulo');
type Scope = { tenantId: string; companyId: string };
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string };
type Pause = { when: (text: string, values: string) => boolean; hit: () => void; gate: Promise<void>; used: boolean };

const paused = new AsyncLocalStorage<Pause>();
const realQuery = Client.prototype.query;

/** O código que a pessoa veria: o do serviço ou, embrulhado em `cause`, o do banco (40P01 = impasse). */
function codeOf(error: unknown): string {
  let current = error as { code?: unknown; cause?: unknown; message?: string } | undefined;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (typeof current.code === 'string') return current.code;
    current = current.cause as typeof current;
  }
  return String((error as Error).message);
}
const outcome = <T>(promise: Promise<T>): Promise<Outcome<T>> => promise.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, code: codeOf(error) }));
const refusals = (...results: Array<Outcome<unknown>>) => results.flatMap((result) => (result.ok ? [] : [result.code]));

describeWithDatabase('FIX-F6-RISCO: ordem das travas e contas relidas (PostgreSQL, duas conexões)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let scope: Scope;
  let fx: LedgerFixture;
  let ledger: FinanceLedgerService<DatabaseTransaction>;
  let partner: PartnerSimulator;
  let psp: PixBcbSimulator;
  let batches: PaymentBatchesService<DatabaseTransaction>;
  let charges: ChargesService<DatabaseTransaction>;
  let webhooks: PaymentWebhookService<DatabaseTransaction>;
  let mandates: PixMandatesService<DatabaseTransaction>;
  let dda: DdaService<DatabaseTransaction>;
  let reconciliation: ReconciliationService<DatabaseTransaction>;
  let imports: ImportService<DatabaseTransaction>;
  const provider = new FakeWebhookProvider();
  const customer = randomUUID();
  const nothing = async () => undefined;

  beforeAll(async () => {
    Client.prototype.query = function patched(this: Client, ...args: unknown[]) {
      const run = Reflect.apply(realQuery as (...input: unknown[]) => unknown, this, args);
      const pause = paused.getStore();
      if (!pause || pause.used || !(run instanceof Promise)) return run;
      const config = args[0] as string | { text?: string; values?: unknown[] };
      const text = typeof config === 'string' ? config : config.text ?? '';
      const values = JSON.stringify(Array.isArray(args[1]) ? args[1] : typeof config === 'string' ? [] : config.values ?? []);
      if (!pause.when(text, values)) return run;
      pause.used = true;
      return run.then(async (result: unknown) => {
        pause.hit();
        await pause.gate;
        return result;
      });
    } as typeof Client.prototype.query;

    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    [scope] = (await createTenantWithCompanies(admin, 'f6-risco2', 1)).scopes as [Scope];
    ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: nothing }));
    fx = await ledgerFixture({
      repository: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository(), run: (target, work) => database.withTenantScope(target, work),
      provision: (target) => database.withTenantScope(target, (tx) => provisionFinanceDefaults(tx, target)), freshScope: async () => scope,
    }, scope);
    await rows("UPDATE public.fin_bank_accounts SET opening_date = '2026-01-01' WHERE company_id = $1", [scope.companyId]);
    await rows(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer', 'supplier'], 'Cliente SINTETICO RISCO', 'cpf', '52998224725', 'cliente@cliente.test', 'dono', 'dono', 'dono')`, [customer, scope.tenantId, scope.companyId]);
    await rows(`INSERT INTO public.party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'cobranca', '01001000', 'Rua SINTETICO', '10', 'Centro', 'São Paulo', 'SP', 'dono', 'dono')`, [scope.tenantId, scope.companyId, customer]);

    partner = await startPartnerSimulator();
    psp = await startPixBcbSimulator();
    const transaction = <T>(target: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(target, work);
    const partnerEnv = { PAYMENT_BOLETO_PROVIDER: 'none' as const, PAYMENT_BATCH_PROVIDER: 'simulador' as const, PARTNER_SIMULATOR_URL: partner.url };
    batches = new PaymentBatchesService<DatabaseTransaction>({ backend: postgresPaymentBatchesBackend(database), systemAudit: nothing,
      partner: createBatchPartnerResolver({ env: partnerEnv, connections: NO_PAYMENT_CONNECTIONS }), now: () => new Date('2026-12-03T15:00:00.000Z') });
    dda = new DdaService<DatabaseTransaction>({ backend: postgresDdaBackend(database), partner: createDdaPartnerResolver({ env: partnerEnv, connections: NO_PAYMENT_CONNECTIONS }),
      now: () => new Date('2026-12-03T15:00:00.000Z') });
    const env: PaymentRouterEnv = { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'simulador', PIX_SIMULATOR_URL: psp.url, PAYMENT_BOLETO_PROVIDER: 'simulador',
      PARTNER_SIMULATOR_URL: partner.url, PAYMENT_CARD_PROVIDER: 'none' };
    const router = createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS });
    const chargesRepository = new DrizzleChargesRepository(database);
    charges = new ChargesService<DatabaseTransaction>({ backend: { repository: chargesRepository, publicScope: chargesRepository, transaction }, router,
      publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-SINTETICO-do-risco-com-32-bytes!!' });
    const handle = async () => ({ provider, release: nothing });
    webhooks = new PaymentWebhookService<DatabaseTransaction>({ repository: new DrizzlePaymentWebhookRepository(), owners: new DrizzlePaymentWebhookOwners(database), transaction,
      events: new DrizzleWebhookEventsRepository(database), audit: nothing, simulatorRoute: true, providers: { forCompany: handle, forPlatform: handle },
      ledger: ledgerSettlementPort({ service: ledger, ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository() }) });
    const mandatesRepository = new DrizzlePixMandatesRepository(database);
    mandates = new PixMandatesService<DatabaseTransaction>({ backend: { repository: mandatesRepository, owners: mandatesRepository, transaction }, router, simulated: true, systemAudit: nothing });
    reconciliation = new ReconciliationService(postgresReconciliationDeps({ database, ledger, audit: nothing }));
    imports = new ImportService(postgresImportBackend(database));
  }, 120_000);

  afterAll(async () => {
    Client.prototype.query = realQuery;
    await partner?.close().catch(() => undefined);
    await psp?.close().catch(() => undefined);
    if (scope?.tenantId) {
      await cleanupTenant(admin, scope.tenantId, [scope.companyId], ['fin_reconciliation_undos', 'fin_reconciliation_items', 'fin_reconciliations', 'fin_reconciliation_rules', 'fin_bank_transactions',
        'fin_statement_imports', 'fin_payment_approvals', 'fin_payment_batch_items', 'fin_payment_batches', 'fin_approval_policies', 'fin_dda_boletos', 'fin_refund_notices', 'fin_unapplied_payments', 'fin_charge_payment_rechecks',
        'fin_charges', 'fin_pix_mandates', 'fin_recurrence_runs', 'fin_recurrences', 'data_import_rows', 'data_import_batches', 'commission_payout_lines', 'commission_payouts', 'commission_entries',
        'commission_rules', 'sales_contracts', 'accounting_events', 'fin_ledger_entries', 'fin_settlements', 'fin_renegotiation_items', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations']);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /* ------------------------------------------------ barreira ------------------------------------------------ */

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

  async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query(text, params)).rows as T[];
  }

  async function waitingForLock(): Promise<boolean> {
    const [row] = await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = pg_catalog.current_database()`);
    return row!.n > 0;
  }

  async function untilWaiting<T>(second: () => Promise<T>): Promise<{ result: Promise<Outcome<T>> }> {
    let finished = false;
    const result = outcome(second()).then((value) => { finished = true; return value; });
    const limit = Date.now() + 10_000;
    while (!finished && Date.now() < limit && !(await waitingForLock())) await new Promise((resolve) => { setTimeout(resolve, 20); });
    return { result };
  }

  /** A primeira para depois da 1ª consulta que casa com `when`; a segunda anda até travar ou terminar; a primeira continua. */
  async function collide<A, B>(when: Pause['when'], first: () => Promise<A>, second: () => Promise<B>): Promise<[Outcome<A>, Outcome<B>]> {
    let release!: () => void;
    let hit!: () => void;
    const pause: Pause = { when, used: false, hit: () => hit(), gate: new Promise<void>((resolve) => { release = resolve; }) };
    const reached = new Promise<void>((resolve) => { hit = resolve; });
    const a = paused.run(pause, () => outcome(first()));
    await Promise.race([reached, a]);
    if (!pause.used) throw new Error(`a primeira operação não passou pela consulta escolhida: ${JSON.stringify(await a)}`);
    const { result: b } = await untilWaiting(second);
    release();
    return Promise.all([a, b]);
  }

  /** A primeira faz tudo e fica aberta; a segunda anda até travar ou terminar; a primeira confirma. */
  async function race<A, B>(first: (tx: DatabaseTransaction) => Promise<A>, second: () => Promise<B>): Promise<[Outcome<A>, Outcome<B>]> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let worked!: () => void;
    const ready = new Promise<void>((resolve) => { worked = resolve; });
    const a = outcome(inTx(async (tx) => {
      const value = await first(tx);
      worked();
      await gate;
      return value;
    }));
    await Promise.race([ready, a]);
    const { result: b } = await untilWaiting(second);
    release();
    return Promise.all([a, b]);
  }

  const anyLock = (text: string) => /for update/iu.test(text);
  const lockOf = (table: string, id = '') => (text: string, values: string) => anyLock(text) && text.includes(table) && values.includes(id);

  /* ------------------------------------------------ montagem ------------------------------------------------ */

  async function title(parts: number[], direction: 'receber' | 'pagar' = 'receber'): Promise<{ documentId: string; installments: string[] }> {
    const draft = titleDraft(fx, { direction, parts, partyId: customer, description: 'Título SINTETICO RISCO', competenceDate: DAY, fineBp: 0, interestMonthlyBp: 0,
      allocations: [{ line: 1, categoryId: direction === 'pagar' ? fx.expense : fx.income, costCenterId: null, amountCents: parts.reduce((sum, part) => sum + part, 0) }] as never,
      dueDates: parts.map((_part, index) => `2027-0${index + 1}-10`) });
    await inTx((tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return { documentId: draft.doc.id, installments: draft.installments.map((row) => row.id) };
  }

  const settle = (tx: DatabaseTransaction, installmentId: string, principalCents: number, source: 'manual' | 'cobranca' = 'manual') => ledger.settle(tx, PERSON, scope, { installmentId, paidOn: DAY,
    bankAccountId: fx.accountId, method: 'pix', principalCents, fineCents: 0, interestCents: 0, discountCents: 0, source, ...(source === 'cobranca' ? { sourceRef: `ref-${randomUUID()}` } : {}),
    idempotencyKey: `risco-${randomUUID()}` });
  const cancelInstallments = (installmentIds: string[]) => inTx((tx) => ledger.cancelInstallments(tx, PERSON, scope, { installmentIds, reason: 'Desistiu SINTETICO' }));
  const installment = async (id: string) => (await rows<{ status: string; paid: number }>('SELECT status, paid_cents::int AS paid FROM public.fin_installments WHERE id = $1::uuid', [id]))[0]!;

  /* ------------------------------------------------ lotes ------------------------------------------------ */

  const batchContext = (actorId: string): BatchesContext => ({ scope, actorId, access: ownerAccess, audit: nothing });

  async function approvedBatch(amounts: number[]) {
    const items = [];
    for (const amountCents of amounts) {
      const { installments } = await title([amountCents], 'pagar');
      items.push({ installmentId: installments[0]!, method: 'boleto' as const, target: buildBoleto({ amountCents, dueDate: '2026-12-20', seed: `risco-${randomUUID()}` }).linha });
    }
    const { detail } = await batches.create(batchContext('montador'), { bankAccountId: fx.accountId, scheduledFor: '2026-12-10', items, idempotencyKey: `risco-lote-${randomUUID()}` });
    await batches.submit(batchContext('montador'), detail.batch.id);
    return batches.approve(batchContext('aprovador'), detail.batch.id, { itemsHash: detail.batch.itemsHash });
  }

  it('lote: aviso do parceiro × cancelar pagamento agendado — sem impasse; o aviso baixa e o cancelamento é recusado', async () => {
    const approved = await approvedBatch([10_000]);
    const sent = await batches.send(batchContext('aprovador'), approved.batch.id);
    const item = sent.detail.items[0]!;
    const event: PaymentWebhookEvent = { eventId: `evt-${randomUUID()}`, type: 'payment.executed', providerPaymentId: item.providerPaymentId!, occurredAt: `${DAY}T15:00:00.000Z` };
    const [notice, cancel] = await collide(anyLock, () => inTx((tx) => batches.apply(tx, scope, event)),
      () => batches.cancelScheduledItem(batchContext('aprovador'), approved.batch.id, item.line, { reason: 'Desistiu SINTETICO' }));
    expect(refusals(notice, cancel)).toEqual(['PAYMENT_BATCH_ITEM_NOT_CANCELLABLE']);
    expect(await installment(item.installmentId)).toEqual({ status: 'paga', paid: 10_000 });
  });

  it('lote: baixa à mão da 2ª parcela enquanto a 1ª vai ao parceiro — recusada; as duas seguem para o parceiro', async () => {
    const approved = await approvedBatch([11_000, 12_000]);
    const [sent, paid] = await collide((text) => /UPDATE public\.fin_payment_batch_items/u.test(text), () => batches.send(batchContext('aprovador'), approved.batch.id),
      () => inTx((tx) => settle(tx, approved.items[1]!.installmentId, 12_000)));
    expect(refusals(sent, paid)).toEqual(['INSTALLMENT_IN_SCHEDULED_PAYMENT']);
    expect(sent.ok && sent.value.summary).toMatchObject({ sent: 2, failed: 0 });
  });

  /* ------------------------------------------------ cobranças e avisos ------------------------------------------------ */

  const chargeContext = { actorId: 'pessoa-SINTETICO', audit: nothing, authorize: () => undefined };
  const readsInstallment = (text: string) => /FROM public\.fin_installments AS i\s+JOIN public\.fin_documents/u.test(text);
  const createCharge = (installmentId: string) => charges.create(chargeContext, scope, { installmentId, kind: 'boleto_pix', idempotencyKey: `risco-cobranca-${randomUUID()}` });

  it('cobrança: baixa parcial no meio da criação — a cobrança nasce pelo que falta', async () => {
    const { installments } = await title([10_000]);
    const [created] = await collide(readsInstallment, () => createCharge(installments[0]!), () => inTx((tx) => settle(tx, installments[0]!, 4_000)));
    expect(created).toMatchObject({ ok: true, value: { charge: { status: 'ativa', amountCents: 6_000 } } });
  });

  it('cobrança: baixa total no meio da criação — nada é cobrado do cliente', async () => {
    const { installments } = await title([10_000]);
    const before = partner.requests.length;
    const [created, paid] = await collide(readsInstallment, () => createCharge(installments[0]!), () => inTx((tx) => settle(tx, installments[0]!, 10_000)));
    expect(refusals(created, paid)).toEqual(['INSTALLMENT_NOT_CHARGEABLE']);
    expect(partner.requests.length).toBe(before);
    expect(await rows('SELECT id FROM public.fin_charges WHERE installment_id = $1::uuid', [installments[0]])).toEqual([]);
  });

  it('aviso de estorno junto com o de pagamento — a pendência do estorno leva o que foi PAGO, não o valor da cobrança', async () => {
    const { installments } = await title([10_000]);
    const { charge } = await createCharge(installments[0]!);
    const providerChargeId = charge.providerChargeId!;
    const at = `${DAY}T15:00:00.000Z`;
    provider.remote.set(providerChargeId, { providerChargeId, status: 'paga', paidCents: 10_500, paidAt: at } as never);
    const send = (event: Record<string, unknown>) => webhooks.handle('parceiro', webhookBody([{ eventId: `evt-${randomUUID()}`, providerChargeId, ...event } as never]), goodHeaders);
    const [paid, refunded] = await collide((text) => /UPDATE public\.fin_charges/u.test(text), () => send({ type: 'charge.paid', paidCents: 10_500, paidAt: at }), () => send({ type: 'charge.refunded', occurredAt: at }));
    expect(refusals(paid, refunded)).toEqual([]);
    expect(await rows("SELECT amount_cents::int AS amount FROM public.fin_unapplied_payments WHERE charge_id = $1::uuid AND reason = 'estorno_no_provedor'", [charge.id])).toEqual([{ amount: 10_500 }]);
  });

  /* ------------------------------------------------ Pix Automático ------------------------------------------------ */

  let contractNumber = 7_000;
  async function waitingMandate(): Promise<{ id: string; ref: string }> {
    const contract = randomUUID();
    contractNumber += 1;
    await rows(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, billing_day, owner_id, payment_method, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 10, 'dono', 'pix_automatico', 'dono', 'dono')`, [contract, scope.tenantId, scope.companyId, contractNumber, customer, DAY]);
    await rows("UPDATE public.sales_contracts SET status = 'ativo', activated_at = now() WHERE id = $1", [contract]);
    const { mandate } = await mandates.request(chargeContext, scope, { contractId: contract, maxAmountCents: 40_000, idempotencyKey: `risco-mandato-${randomUUID()}` });
    const [row] = await rows<{ ref: string }>('SELECT provider_mandate_id AS ref FROM public.fin_pix_mandates WHERE id = $1::uuid', [mandate.id]);
    return { id: mandate.id, ref: row!.ref };
  }
  const mandateEvent = (type: 'mandate.authorized' | 'mandate.cancelled', ref: string) => ({ eventId: `evt-${randomUUID()}`, type, providerMandateId: ref, occurredAt: `${DAY}T15:00:00.000Z` }) as PaymentWebhookEvent;
  const mandateStatus = async (id: string) => (await rows<{ status: string }>('SELECT status FROM public.fin_pix_mandates WHERE id = $1::uuid', [id]))[0]!.status;

  it('Pix Automático: cliente autoriza e cancela no banco ao mesmo tempo — fica cancelado', async () => {
    const mandate = await waitingMandate();
    const [authorized, cancelled] = await race((tx) => mandates.apply(tx, scope, mandateEvent('mandate.authorized', mandate.ref)), () => inTx((tx) => mandates.apply(tx, scope, mandateEvent('mandate.cancelled', mandate.ref))));
    expect(refusals(authorized, cancelled)).toEqual([]);
    expect(await mandateStatus(mandate.id)).toBe('cancelada');
  });

  it('Pix Automático: a empresa cancela enquanto a autorização chega — cancelado no PSP e aqui', async () => {
    const mandate = await waitingMandate();
    const [authorized, cancelled] = await race((tx) => mandates.apply(tx, scope, mandateEvent('mandate.authorized', mandate.ref)), () => mandates.cancel(chargeContext, scope, { mandateId: mandate.id, reason: 'Encerrou SINTETICO' }));
    expect(refusals(authorized)).toEqual([]);
    expect(cancelled).toMatchObject({ ok: true, value: { status: 'cancelada' } });
    expect(await mandateStatus(mandate.id)).toBe('cancelada');
  });

  /* ------------------------------------------------ DDA ------------------------------------------------ */

  it('DDA: sincronizar × repetir o lançamento do mesmo boleto já pago — sem impasse', async () => {
    const context: DdaContext = { scope, actorId: 'pessoa-SINTETICO', access: ddaOwner, audit: nothing };
    const [made] = partner.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await dda.sync(context);
    const boleto = (await dda.list(context, { page: 1, pageSize: 200 })).items.find((row) => row.providerBoletoId === made!.providerBoletoId)!;
    const launched = await dda.launch(context, boleto.id, { categoryId: fx.expense });
    await inTx((tx) => settle(tx, launched.installmentId, boleto.amountCents));
    const [synced, again] = await collide((text) => text.includes('fin_installments'), () => dda.sync(context), () => dda.launch(context, boleto.id, { categoryId: fx.expense }));
    expect(refusals(synced, again)).toEqual([]);
    expect(again).toMatchObject({ ok: true, value: { replayed: true, installmentId: launched.installmentId } });
    expect(synced).toMatchObject({ ok: true, value: { paid: 1 } });
  });

  /* ------------------------------------------------ conciliação ------------------------------------------------ */

  async function line(amountCents: number, options: { description?: string; duplicateOf?: string } = {}): Promise<string> {
    const importId = randomUUID();
    const id = randomUUID();
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    await rows(`INSERT INTO public.fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to, total_lines, new_lines, duplicate_lines, created_by)
      VALUES ($1, $2, $3, $4, 'ofx', 'SINTETICO.ofx', $5, $6, $6, 1, 1, 0, 'dono')`, [importId, scope.tenantId, scope.companyId, fx.accountId, hash(importId), DAY]);
    await rows(`INSERT INTO public.fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, duplicate_of, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'dono')`, [id, scope.tenantId, scope.companyId, fx.accountId, importId, DAY, amountCents, options.description ?? 'PIX SINTETICO', `hash:${hash(id)}`, options.duplicateOf ?? null]);
    return id;
  }
  const part = (installmentId: string, principalCents: number) => ({ installmentId, principalCents, fineCents: 0, interestCents: 0, discountCents: 0 });
  const confirm = (tx: DatabaseTransaction, transactionId: string, installments: Array<ReturnType<typeof part>>) => reconciliation.confirm(tx, reconActor, scope, { transactionId, kind: 'baixa_nova', installments, idempotencyKey: `risco-${randomUUID()}` });
  const undo = (tx: DatabaseTransaction, reconciliationId: string) => reconciliation.undo(tx, reconActor, scope, { reconciliationId, reason: 'Engano SINTETICO' });

  it('conciliação: desfazer duas vezes ao mesmo tempo — um desfazer só; o outro diz que já foi desfeita', async () => {
    const { installments } = await title([10_000]);
    const transactionId = await line(10_000);
    const done = await inTx((tx) => confirm(tx, transactionId, [part(installments[0]!, 10_000)]));
    const [first, second] = await race((tx) => undo(tx, done.id), () => inTx((tx) => undo(tx, done.id)));
    expect(refusals(first, second)).toEqual(['RECONCILIATION_ALREADY_UNDONE']);
    expect(await installment(installments[0]!)).toEqual({ status: 'aberta', paid: 0 });
  });

  it('conciliação: desfazer uma baixa de várias parcelas × outra operação nas mesmas parcelas — sem impasse', async () => {
    const { installments } = await title([4_000, 6_000]);
    const amount = new Map([[installments[0]!, 4_000], [installments[1]!, 6_000]]);
    const [low, high] = [...installments].sort() as [string, string];
    const transactionId = await line(10_000);
    const done = await inTx((tx) => confirm(tx, transactionId, [part(high, amount.get(high)!), part(low, amount.get(low)!)]));
    const [undone, cancelled] = await collide(lockOf('fin_installments', high), () => inTx((tx) => undo(tx, done.id)), () => cancelInstallments([low, high]));
    expect(refusals(undone, cancelled)).toEqual([]);
    expect([await installment(low), await installment(high)]).toEqual([{ status: 'cancelada', paid: 0 }, { status: 'cancelada', paid: 0 }]);
  });

  it('conciliação: a linha do arquivo e a irmã do Open Finance ao mesmo tempo — uma concilia, a outra só pode ser ignorada', async () => {
    const { installments } = await title([10_000, 10_000]);
    const file = await line(10_000);
    const twin = await line(10_000, { duplicateOf: file });
    const [low, high] = [file, twin].sort() as [string, string];
    const [first, second] = await collide(lockOf('fin_bank_transactions', high), () => inTx((tx) => confirm(tx, high, [part(installments[0]!, 10_000)])), () => inTx((tx) => confirm(tx, low, [part(installments[1]!, 10_000)])));
    expect(refusals(first, second)).toEqual(['RECONCILIATION_DUPLICATE_RECONCILED']);
  });

  it('conciliação: ligar a baixa que está sendo estornada (nas duas ordens) — só uma das duas entra', async () => {
    for (const reverseFirst of [true, false]) {
      const { installments } = await title([10_000]);
      const settled = await inTx((tx) => settle(tx, installments[0]!, 10_000, 'cobranca'));
      const transactionId = await line(10_000);
      const reverse = (tx: DatabaseTransaction): Promise<unknown> => ledger.reverseSettlement(tx, PERSON, scope, { settlementId: settled.settlement.id, reason: 'Engano SINTETICO', idempotencyKey: `risco-${randomUUID()}` });
      const link = (tx: DatabaseTransaction): Promise<unknown> => reconciliation.confirm(tx, reconActor, scope, { transactionId, kind: 'baixa_existente', settlementIds: [settled.settlement.id], idempotencyKey: `risco-${randomUUID()}` });
      const [first, second] = await race(reverseFirst ? reverse : link, () => inTx(reverseFirst ? link : reverse));
      expect(first.ok).toBe(true);
      expect(refusals(second)).toEqual([reverseFirst ? 'RECONCILIATION_SETTLEMENT_UNAVAILABLE' : 'SETTLEMENT_RECONCILED']);
    }
  });

  it('conciliação automática de várias linhas × outra operação nas mesmas parcelas — sem impasse; as duas linhas conciliam', async () => {
    const { installments } = await title([7_100, 7_200]);
    const amount = new Map([[installments[0]!, 7_100], [installments[1]!, 7_200]]);
    const [low, high] = [...installments].sort() as [string, string];
    const word = `automatico ${randomUUID().slice(0, 8)}`;
    await inTx((tx) => new DrizzleReconciliationRepository().insertRule(tx, scope, { id: randomUUID(), bankAccountId: null, matchText: word, direction: 'receber', amountMinCents: null, amountMaxCents: null,
      partyId: customer, categoryId: fx.income, costCenterId: null, action: 'conciliar_automatico', active: true, createdFromReconciliationId: null, createdBy: 'dono' }));
    await rows("UPDATE public.fin_installments SET due_date = ($2::date + 5) WHERE id = ANY($1::uuid[])", [installments, DAY]);
    const lines = [await line(amount.get(high)!, { description: word }), await line(amount.get(low)!, { description: word })];
    const [auto, cancelled] = await collide(lockOf('fin_installments', high), () => inTx((tx) => reconciliation.autoReconcile(tx, scope, lines)), () => cancelInstallments([low, high]));
    expect(auto).toEqual({ ok: true, value: { reconciled: 2 } });
    expect(refusals(cancelled)).toEqual(['INSTALLMENT_HAS_SETTLEMENTS']);
  });

  /* ------------------------------------------------ importação ------------------------------------------------ */

  const importContext = (): ImportContext<DatabaseTransaction> => ({ scope, actorId: 'pessoa-SINTETICO', access: ownerAccess, audit: nothing });

  async function importedTitles(count: number) {
    const mark = randomUUID().slice(0, 8);
    const content = Buffer.from(`Data de Competência;Data de Vencimento;Data de Pagamento;Valor;Categoria;Descrição;Cliente/Fornecedor;CNPJ/CPF Cliente/Fornecedor;Centro de custo;Observações\r\n${
      Array.from({ length: count }, (_row, index) => `01/11/2026;1${index}/12/2026;;1${index}0,00;Prestação de serviços;Importado ${mark} ${index};Cliente SINTETICO RISCO;;;`).join('\r\n')}\r\n`, 'utf8');
    const preview = await imports.preview(importContext(), { target: 'finance-titles', fileName: `SINTETICO-${mark}.csv`, content });
    expect(preview.sampleErrors).toEqual([]);
    await imports.commit(importContext(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: `risco-${mark}`, canUpdate: () => false });
    const installments = (await rows<{ id: string }>(`SELECT i.id::text AS id FROM public.data_import_rows AS r JOIN public.fin_installments AS i ON i.document_id = r.record_id::uuid
      WHERE r.batch_id = $1::uuid ORDER BY r.row_number`, [preview.batchId])).map((row) => row.id);
    expect(installments).toHaveLength(count);
    return { batchId: preview.batchId, installments };
  }
  const undoImport = (batchId: string) => imports.undo(importContext(), batchId, { canRemove: () => true });

  it('importação: desfazer × outra operação em vários dos mesmos títulos — sem impasse; tudo cancelado', async () => {
    const { batchId, installments } = await importedTitles(6);
    // A primeira linha cuja parcela vem DEPOIS, na ordem do id, da parcela de uma linha seguinte: é onde a ordem das linhas trava ao contrário.
    const at = installments.findIndex((id, index) => installments.slice(index + 1).some((next) => next < id));
    const high = installments[at]!;
    const low = installments.slice(at + 1).find((id) => id < high)!;
    const [undone, cancelled] = await collide(lockOf('fin_installments', high), () => undoImport(batchId), () => cancelInstallments([low, high]));
    expect(refusals(undone)).toEqual([]);
    expect(undone).toMatchObject({ ok: true, value: { removed: 6, kept: 0 } });
    expect(['INSTALLMENT_NOT_OPEN', undefined]).toContain(refusals(cancelled)[0]);
    expect(await rows('SELECT status FROM public.data_import_batches WHERE id = $1::uuid', [batchId])).toEqual([{ status: 'desfeita' }]);
  });

  it('importação: baixa de um título no meio do desfazer — esse título fica, os outros saem e a importação termina desfeita', async () => {
    const { batchId, installments } = await importedTitles(3);
    const [paid, undone] = await race((tx) => settle(tx, installments[1]!, 1_000), () => undoImport(batchId));
    expect(refusals(paid, undone)).toEqual([]);
    expect(undone).toMatchObject({ ok: true, value: { removed: 2, kept: 1 } });
    expect(await installment(installments[1]!)).toEqual({ status: 'parcial', paid: 1_000 });
    expect(await rows('SELECT status FROM public.data_import_batches WHERE id = $1::uuid', [batchId])).toEqual([{ status: 'desfeita' }]);
  });

  async function importedOpening(accounts: readonly string[], from: string, cents: string): Promise<string> {
    const names = new Map((await rows<{ id: string; name: string }>('SELECT id::text AS id, name FROM public.fin_bank_accounts WHERE company_id = $1', [scope.companyId])).map((row) => [row.id, row.name]));
    const content = Buffer.from(`Conta;Data;Saldo\r\n${accounts.map((id) => `${names.get(id)};${from};${cents}`).join('\r\n')}\r\n`, 'utf8');
    const preview = await imports.preview(importContext(), { target: 'bank-opening-balances', fileName: `SINTETICO-${randomUUID()}.csv`, content });
    expect(preview.sampleErrors).toEqual([]);
    return preview.batchId;
  }
  const commitImport = (batchId: string) => imports.commit(importContext(), batchId, { duplicateMode: 'pular', idempotencyKey: `risco-${batchId}`, canUpdate: () => false });

  it('importação de saldo inicial: duas gravações e dois desfazeres com as contas em ordem trocada — sem impasse', async () => {
    const accounts: string[] = [];
    for (const name of ['Um', 'Dois']) {
      const account = await inTx((tx) => new DrizzleFinanceSetupRepository().saveBankAccount(tx, scope, { name: `Conta ${name} SINTETICO`, kind: 'corrente', openingDate: '2026-01-01' }, 'dono'));
      accounts.push(account.id);
    }
    const [low, high] = accounts.sort() as [string, string];
    const locksHigh = lockOf('fin_bank_accounts', high);
    const one = await importedOpening([high, low], '01/02/2026', '100,00');
    const two = await importedOpening([low, high], '01/03/2026', '200,00');
    const committed = await collide(locksHigh, () => commitImport(one), () => commitImport(two));
    expect(committed[0]).toMatchObject({ ok: true, value: { created: 2 } });
    expect(committed[1]).toMatchObject({ ok: true, value: { status: 'falhou', failure: { code: 'IMPORT_PREVIEW_STALE' } } });
    const undone = await collide(locksHigh, () => undoImport(one), () => undoImport(one));
    expect(refusals(...undone)).not.toContain('40P01');
    expect(undone[0]).toMatchObject({ ok: true, value: { removed: 2 } });
  });

  /* ------------------------------------------------ recorrências ------------------------------------------------ */

  it('recorrência: encerrar × gerar (nas duas ordens) — quem chega depois respeita o que foi gravado', async () => {
    const now = new Date('2027-02-28T15:00:00Z');
    const service = new RecurrencesService({ backend: postgresRecurrencesBackend(database), now: () => now });
    const context = { scope, actorId: 'pessoa-SINTETICO', access: ownerAccess, audit: nothing } as RecurrenceContext;
    const locksRule = lockOf('fin_recurrences');
    for (const endFirst of [true, false]) {
      const { recurrence } = await service.create(context, { idempotencyKey: `risco-${randomUUID()}`, direction: 'pagar', description: 'Aluguel SINTETICO', frequency: 'mensal', dayOfMonth: 28, startDate: '2027-02-01',
        end: { mode: 'sem_fim' }, template: { allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), amountCents: 10_000 }], expectedBankAccountId: fx.accountId } } as never);
      const end = (): Promise<unknown> => service.end(context, recurrence.id, { reason: 'Mudou SINTETICO' });
      const generate = (): Promise<unknown> => service.generateDue(scope, { now, audit: nothing });
      const results = await collide(locksRule, endFirst ? end : generate, endFirst ? generate : end);
      expect(refusals(...results)).toEqual([]);
      expect((await rows('SELECT status, generated_count::int AS generated FROM public.fin_recurrences WHERE id = $1::uuid', [recurrence.id]))[0]).toEqual({ status: 'encerrada', generated: endFirst ? 0 : 1 });
    }
  });

  /* ------------------------------------------------ comissões ------------------------------------------------ */

  it('comissão: pagar × cancelar a venda (nas duas ordens) e pagar × estornar o recebimento — nunca paga em dobro nem perde o estorno', async () => {
    const salesperson = randomUUID();
    const item = randomUUID();
    await rows("INSERT INTO public.salespeople (id, tenant_id, company_id, name, user_id, created_by) VALUES ($1, $2, $3, 'Vendedor SINTETICO', 'vendedor-1', 'dono')", [salesperson, scope.tenantId, scope.companyId]);
    await rows("INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, NULL, 'geral', 1000, 'recebimento', 'dono')", [scope.tenantId, scope.companyId]);
    await rows("INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço SINTETICO', $4, 'dono')", [item, scope.tenantId, scope.companyId, `SKU-${item}`]);
    const receipts = new Map<string, string>();
    const service = new CommissionsService<DatabaseTransaction>({ ...drizzleCommissionStore(database), payables: postgresLedgerCommissionPayables() }, { receivables: {
      // O recebimento lido na transação do pagamento, da parcela de verdade (como o adaptador do razão faz).
      statusForSale: async (_target, saleId, tx) => {
        const read = async (inner: DatabaseTransaction) => (await new DrizzleFinanceLedgerRepository().readInstallments(inner, scope, [receipts.get(saleId)!]))[0]!;
        const row = await (tx ? read(tx) : inTx(read));
        return [{ installment: 1, receivableId: row.id, status: row.status === 'paga' ? 'paga' as const : 'aberta' as const, amountCents: row.amountCents, paidCents: row.paidCents, dueDate: row.dueDate }];
      } } });
    const sales = new DrizzleSalesRepository(database);
    let number = 800_000;
    async function sale(month: string, cents = 100_000) {
      number += 1;
      const { installments } = await title([cents]);
      const settled = await inTx((tx) => settle(tx, installments[0]!, cents));
      const draft: SalesDocumentDraft = { kind: 'venda', number, partyId: customer, salespersonId: salesperson, issueDate: `${month}-10`, ownerId: 'dono', discount: { type: 'percentual', value: 0 }, freightCents: 0,
        items: [{ itemId: item, description: 'Serviço SINTETICO', quantity: '1', unitPriceCents: cents }], installments: [{ number: 1, dueDate: `${month}-10`, amountCents: cents, method: 'pix' }] };
      const created = await inTx(async (tx) => {
        const saved = await sales.create(tx, scope, draft, 'dono');
        receipts.set(saved.id, installments[0]!);
        await service.onSaleConfirmed(tx, saved);
        return saved;
      });
      return { id: created.id, settlementId: settled.settlement.id };
    }
    const context: CommissionWriteContext = { scope, actorId: 'dono', audit: nothing, authorize: () => undefined };
    const pay = (month: string) => service.createPayout(context, { salespersonId: salesperson, from: `${month}-01`, to: `${month}-28`, dueDate: '2027-01-10', idempotencyKey: `risco-${randomUUID()}` });
    const netOf = async (saleId: string) => (await rows<{ paid: number; owed: number }>(`SELECT sum((paid * 100)::bigint)::int AS paid, sum(CASE WHEN kind = 'estorno' THEN (amount * 100)::bigint ELSE 0 END)::int AS owed
      FROM public.commission_entries WHERE sale_id = $1::uuid`, [saleId]))[0]!;

    const one = await sale('2026-08');
    const paidFirst = await collide(lockOf('commission_entries'), () => pay('2026-08'), () => inTx((tx) => service.onSaleCancelled(tx, one.id)));
    expect(refusals(...paidFirst)).toEqual([]);
    expect(await netOf(one.id)).toEqual({ paid: 10_000, owed: -10_000 });

    const two = await sale('2026-09');
    const cancelledFirst = await race((tx) => service.onSaleCancelled(tx, two.id), () => pay('2026-09'));
    expect(refusals(...cancelledFirst)).toEqual(['COMMISSION_NOTHING_TO_PAY']);
    expect((await netOf(two.id)).paid).toBe(0);

    // Estorno do recebimento no meio: vale a ordem "pagou, depois estornou"; o que passou volta no próximo pagamento.
    const three = await sale('2026-10', 300_000); // o estorno pendente da primeira venda (100,00) abate deste pagamento
    const reversed = await collide((text) => /UPDATE public\.commission_entries/u.test(text), () => pay('2026-10'), () => inTx((tx) => ledger.reverseSettlement(tx, PERSON, scope, { settlementId: three.settlementId,
      reason: 'Engano SINTETICO', idempotencyKey: `risco-${randomUUID()}` })));
    expect(refusals(...reversed)).toEqual([]);
    const summary = await service.summary(scope, { from: '2026-10-01', to: '2026-10-28', salespersonId: salesperson });
    expect(summary.items.map((row) => row.payableCents)).toEqual([-30_000]);
  });

  it('comissão: cancelar o pagamento × baixar o título dele — ou cancela, ou fica pago; nunca os dois', async () => {
    const entries = await rows<{ id: string; record: string }>("SELECT id::text AS id, payable_record_id::text AS record FROM public.commission_payouts WHERE company_id = $1 AND status = 'aberto' ORDER BY created_at DESC LIMIT 1", [scope.companyId]);
    const service = new CommissionsService<DatabaseTransaction>({ ...drizzleCommissionStore(database), payables: postgresLedgerCommissionPayables() }, { receivables: { statusForSale: async () => [] } });
    const [paid, cancelled] = await race((tx) => settle(tx, entries[0]!.record, 20_000), () => service.cancelPayout({ scope, actorId: 'dono', audit: nothing, authorize: () => undefined }, entries[0]!.id, {}));
    expect(refusals(paid)).toEqual([]);
    expect(cancelled.ok).toBe(false);
    expect(refusals(cancelled)).not.toContain('40P01');
    expect(await installment(entries[0]!.record)).toEqual({ status: 'paga', paid: 20_000 });
    expect(await rows('SELECT status FROM public.commission_payouts WHERE id = $1::uuid', [entries[0]!.id])).toEqual([{ status: 'aberto' }]);
  });
});
