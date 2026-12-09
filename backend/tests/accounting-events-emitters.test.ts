import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AutoAccountingEventSink, InMemoryAccountingEventStore, accountingEventId } from '../api/src/accounting-events/index.js';
import { InMemoryReconciliationRepository, ReconciliationService, inMemoryReconciliationDeps } from '../api/src/banking/reconciliation/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { FinanceSetupService, inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { RecurrencesService, inMemoryRecurrencesBackend } from '../api/src/finance/recurrences/recurrences.service.js';
import { startPartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { COMPANY_CNPJ, ddaWorld } from './helpers/dda-fixtures.js';
import { reconActor } from './helpers/reconciliation-service-contract.js';
import { batchWorld } from './helpers/payment-batches-fixtures.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { AccountingEvent, AccountingEventSink } from '../api/src/accounting-events/index.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';

/*
 * F3-AE: os fatos de fora do razão também emitem evento, na transação do fato, sem duplicar na repetição:
 *   - conciliação confirmada (título novo, baixa existente, transferência) e desfeita (ligada à confirmada);
 *     ignorar não é fato contábil;
 *   - cobrança liquidada por webhook (repetido 3×: uma baixa, um evento), excedente → pagamento sem título,
 *     estorno no provedor, pendência resolvida;
 *   - lote pago (aviso repetido: um evento), DDA lançado, recorrência gerada e saldo inicial da conta.
 * Tarifa do provedor (`payment.provider_fee.recorded`): emitida desde a F3-TARIFA (ADR-0001 L-10) — provas em f3-tarifa.test.ts
 * e f3-tarifa.integration.test.ts.
 */
const memoryOf = (sink: AccountingEventSink<unknown>): InMemoryAccountingEventStore => {
  if (sink instanceof AutoAccountingEventSink) return sink.memory;
  if (sink instanceof InMemoryAccountingEventStore) return sink;
  throw new Error('log de eventos inesperado');
};
const types = (events: AccountingEvent[]) => events.map((event) => event.type);

describe('F3-AE: conciliação → banking.reconciliation.confirmed / undone', () => {
  async function world() {
    const now = () => new Date('2027-04-20T15:00:00Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const events = new InMemoryAccountingEventStore(now);
    const ledgerService = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), now, events, audit: async () => undefined }));
    const store = new InMemoryReconciliationRepository({ ledger, now });
    const service = new ReconciliationService(inMemoryReconciliationDeps({ store, ledgerRepository: ledger, ledger: ledgerService, audit: async () => undefined, now }));
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await setup.provisionDefaults(scope);
    const account = await setup.saveBankAccount(null, scope, { name: 'Banco', kind: 'corrente', openingDate: '2027-01-01' }, 'u');
    const other = await setup.saveBankAccount(null, scope, { name: 'Outro', kind: 'corrente', openingDate: '2027-01-01' }, 'u');
    const line = (bankAccountId: string, amountCents: number, postedOn = '2027-04-05') => store.putTransaction(scope, { id: randomUUID(), bankAccountId, postedOn,
      amountCents, description: 'TARIFA DOC', counterpartyName: null, counterpartyDocument: null, duplicateOf: null });
    return { scope, setup, ledger, ledgerService, events, store, service, account: account.id, other: other.id, line };
  }

  it('título novo conciliado: título + baixa + conciliação confirmada; desfazer → undone ligado, estorno da baixa e parcela cancelada', async () => {
    const w = await world();
    const tarifas = (await w.setup.listCategories(null, w.scope, { kind: 'despesa' })).find((category) => category.name === 'Tarifas bancárias')!;
    const lineId = w.line(w.account, -990);
    const record = await w.service.createTitleAndReconcile('tx', reconActor, w.scope, { transactionId: lineId, categoryId: tarifas.id, description: 'Tarifa', idempotencyKey: `k-${randomUUID()}` });
    expect(types(w.events.all(w.scope))).toEqual(['finance.document.created', 'finance.settlement.created', 'banking.reconciliation.confirmed']);
    const confirmed = w.events.all(w.scope).at(-1)!;
    expect(confirmed).toMatchObject({ direction: 'pagar', occurredOn: '2027-04-05', competence: '2027-04', totalCents: -990,
      source: { domain: 'banking', entity: 'fin_reconciliations', eventId: record.id }, refs: { reconciliationId: record.id, bankTransactionIds: [lineId], origin: 'manual' } });
    expect(confirmed.lines).toEqual([expect.objectContaining({ role: 'principal', basis: null, amountCents: -990, bankAccountId: w.account })]);

    await w.service.undo('tx', reconActor, w.scope, { reconciliationId: record.id, reason: 'Conciliei errado' });
    const after = w.events.all(w.scope);
    expect(types(after).slice(3)).toEqual(['finance.settlement.reversed', 'finance.installment.cancelled', 'banking.reconciliation.undone']);
    expect(after.at(-1)).toMatchObject({ reversalOf: confirmed.id, totalCents: 990, source: { eventId: `${record.id}:undo` } });
    expect(after[2]).toEqual(confirmed); // a confirmada não muda
  });

  it('transferência conciliada: transfer.created + confirmed com as duas linhas; ignorar não gera evento; baixa existente conciliada', async () => {
    const w = await world();
    const out = w.line(w.account, -5_000);
    const into = w.line(w.other, 5_000);
    await w.service.reconcileTransfer('tx', reconActor, w.scope, { transactionId: out, counterpartTransactionId: into, idempotencyKey: `t-${randomUUID()}` });
    const confirmed = w.events.all(w.scope).find((event) => event.type === 'banking.reconciliation.confirmed')!;
    expect(types(w.events.all(w.scope))).toEqual(['finance.transfer.created', 'banking.reconciliation.confirmed']);
    expect(confirmed).toMatchObject({ direction: null, totalCents: 0, refs: { bankTransactionIds: [out, into] } });
    expect(confirmed.lines.map((line) => line.role)).toEqual(['transferencia_saida', 'transferencia_entrada']);

    const ignored = w.line(w.account, -12);
    await w.service.ignore('tx', reconActor, w.scope, { transactionId: ignored, reason: 'Linha de teste do banco' });
    expect(w.events.all(w.scope)).toHaveLength(2);

    const system = { actorId: 'u', access: 'system' as const, via: 'api' as const };
    const doc = await w.ledgerService.createDocument('tx', system, w.scope, { direction: 'pagar', description: 'Fornecedor', competenceDate: '2027-04-01', origin: 'manual',
      ownerId: 'u', allocations: [{ categoryId: defaultCategoryId(w.scope, 'aluguel'), amountCents: 7_000 }], installments: [{ dueDate: '2027-04-05', amountCents: 7_000 }],
      idempotencyKey: `d-${randomUUID()}` });
    const settled = await w.ledgerService.settle('tx', system, w.scope, { installmentId: doc.installments[0]!.id, paidOn: '2027-04-05', bankAccountId: w.account, method: 'pix',
      source: 'manual', idempotencyKey: `s-${randomUUID()}` });
    const existing = w.line(w.account, -7_000);
    await w.service.confirm('tx', reconActor, w.scope, { transactionId: existing, kind: 'baixa_existente', settlementIds: [settled.settlement.id], idempotencyKey: `c-${randomUUID()}` });
    expect(w.events.all(w.scope).at(-1)).toMatchObject({ type: 'banking.reconciliation.confirmed', direction: 'pagar', totalCents: -7_000,
      refs: { settlementIds: [settled.settlement.id], bankTransactionIds: [existing] } });
  });
});

describe('F3-AE: cobrança por webhook, pagamento sem título e estorno no provedor', () => {
  const paid = (providerChargeId: string, eventId: string): PaymentWebhookEvent => ({ eventId, type: 'charge.paid', providerChargeId, paidCents: 40_000,
    paidAt: '2026-12-03T14:00:00.000Z' });

  it('cobrança liquidada: aviso repetido 3× → uma baixa e UM settlement.created (origem cobranca, autor provider)', async () => {
    const h = await buildWebhookHarness();
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 45_000, paidAt: '2026-12-03T14:00:00.000Z' });
    const body = webhookBody([paid(charge.providerChargeId, 'evt_repetido')], { payment: { id: charge.providerChargeId } });
    for (let round = 0; round < 3; round += 1) await h.service.handle('parceiro', body, goodHeaders);
    const events = memoryOf(h.ledger.accountingEvents).all(h.scopes.a);
    expect(types(events)).toEqual(['finance.document.created', 'finance.settlement.created', 'payment.unapplied.received']);
    expect(events[1]).toMatchObject({ refs: { origin: 'cobranca' }, audit: { actorKind: 'provider', actorId: 'sistema:cobranca' } });
    expect(events[2]).toMatchObject({ direction: 'receber', totalCents: 5_000, refs: { chargeId: charge.id, reason: 'valor_maior' }, lines: [expect.objectContaining({ role: 'recebido_sem_titulo' })] });
    expect(memoryOf(h.ledger.accountingEvents).all(h.scopes.b)).toEqual([]);

    const [row] = h.repository.allUnapplied();
    await h.service.resolveUnapplied({ actorId: 'usuario-financeiro', access: { isOwner: true } as unknown as EffectiveAccess, audit: async () => undefined }, h.scopes.a, row!.id,
      { resolution: 'devolvido_ao_cliente' });
    const resolved = memoryOf(h.ledger.accountingEvents).all(h.scopes.a).at(-1)!;
    expect(resolved).toMatchObject({ type: 'payment.unapplied.resolved', totalCents: -5_000, refs: { unappliedPaymentId: row!.id, reason: 'devolvido_ao_cliente' },
      audit: { actorKind: 'user' } });
  });

  it('estorno no provedor → payment.provider_refund.recorded (aviso repetido não duplica)', async () => {
    const h = await buildWebhookHarness();
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    const refund = webhookBody([{ eventId: 'evt_estorno', type: 'charge.refunded', providerChargeId: charge.providerChargeId, occurredAt: WEBHOOK_NOW.toISOString() }],
      { payment: { id: charge.providerChargeId } });
    await h.service.handle('parceiro', refund, goodHeaders);
    await h.service.handle('parceiro', refund, goodHeaders);
    const refunds = memoryOf(h.ledger.accountingEvents).all(h.scopes.a).filter((event) => event.type === 'payment.provider_refund.recorded');
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ totalCents: -40_000, lines: [expect.objectContaining({ role: 'estorno_provedor' })], refs: { reason: 'estorno_no_provedor' } });
  });
});

describe('F3-AE: lote pago, DDA lançado, recorrência gerada e saldo inicial', () => {
  let simulator: PartnerSimulator;
  beforeAll(async () => {
    simulator = await startPartnerSimulator();
  });
  afterAll(async () => {
    await simulator.close();
  });

  it('lote: payment.executed repetido → uma baixa (origem lote) e UM payment.batch.executed', async () => {
    const world = await batchWorld();
    const installmentId = await world.payable(300_000);
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10',
      items: [{ installmentId, method: 'boleto', target: world.boleto(300_000) }], idempotencyKey: `lote-${randomUUID()}` });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    const sent = await world.service.send(world.context('aprovador1'), created.detail.batch.id);
    const item = sent.detail.items[0]!;
    const executed = { eventId: 'evt-1', type: 'payment.executed' as const, providerPaymentId: item.providerPaymentId!, occurredAt: '2026-12-10 09:30:00' };
    await world.service.apply(undefined, world.scope, executed);
    await world.service.apply(undefined, world.scope, { ...executed, eventId: 'evt-1-repetido' });
    const events = memoryOf(world.service.accountingEvents).all(world.scope);
    expect(types(events)).toEqual(['finance.settlement.created', 'payment.batch.executed']);
    expect(events[0]).toMatchObject({ refs: { origin: 'lote' }, direction: 'pagar' });
    expect(events[1]).toMatchObject({ occurredOn: '2026-12-10', totalCents: -300_000, source: { entity: 'fin_payment_batch_items', eventId: item.id },
      refs: { batchId: created.detail.batch.id, batchItemId: item.id, settlementId: events[0]!.source.eventId } });
  });

  it('DDA lançado → finance.document.created com origem dda', async () => {
    const world = await ddaWorld({ simulator });
    await world.service.sync(world.context());
    const [created] = simulator.createDdaBoletos({ cnpj: COMPANY_CNPJ, quantity: 1 });
    await world.service.sync(world.context());
    const boleto = (await world.service.list(world.context(), { page: 1, pageSize: 200 })).items.find((item) => item.providerBoletoId === created!.providerBoletoId)!;
    const result = await world.service.launch(world.context(), boleto.id, { categoryId: world.category, costCenterId: world.centerA });
    await world.service.launch(world.context(), boleto.id, { categoryId: world.category, costCenterId: world.centerA });
    const events = memoryOf(world.service.accountingEvents).all(world.scope);
    expect(types(events)).toEqual(['finance.document.created']);
    expect(events[0]).toMatchObject({ direction: 'pagar', totalCents: -boleto.amountCents, refs: { documentId: result.documentId, origin: 'dda' } });
  });

  it('recorrência gerada → finance.document.created por ocorrência (origem recorrencia, autor job); rodar de novo não duplica', async () => {
    let clock = new Date('2027-01-20T15:00:00Z');
    const now = () => clock;
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    const setup = new InMemoryFinanceSetupRepository({ now });
    await setup.provisionDefaults(scope);
    const service = new RecurrencesService({ backend: inMemoryRecurrencesBackend({ setup, ledger: new InMemoryFinanceLedgerRepository({ setup, now }),
      parties: new InMemoryFinancePartyReader(), now }), now });
    const owner = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as EffectiveAccess;
    await service.create({ scope, actorId: 'dona', access: owner, audit: async () => undefined }, { idempotencyKey: 'aluguel-ae-0001', direction: 'pagar',
      description: 'Aluguel', frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-01', end: { mode: 'sem_fim' },
      template: { allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), amountCents: 250_000 }] } });
    clock = new Date('2027-03-10T15:00:00Z');
    await service.generateDue(scope, { now: clock, audit: async () => undefined });
    await service.generateDue(scope, { now: clock, audit: async () => undefined });
    const events = memoryOf(service.accountingEvents).all(scope);
    expect(types(events)).toEqual(['finance.document.created', 'finance.document.created']);
    expect(events.map((event) => event.competence)).toEqual(['2027-02', '2027-03']);
    expect(events[0]).toMatchObject({ refs: { origin: 'recorrencia' }, audit: { actorKind: 'job' }, totalCents: -250_000 });
  });

  it('saldo inicial: definido na criação e alterado (só a diferença); mudar o nome não gera evento', async () => {
    const backend = inMemoryFinanceSetupBackend({ now: () => new Date('2027-01-05T12:00:00Z') });
    const service = new FinanceSetupService(backend);
    const scope: FinanceScope = { tenantId: randomUUID(), companyId: randomUUID() };
    await backend.memory.repository.provisionDefaults(scope);
    const context = { scope, actorId: 'dona', audit: async () => undefined };
    const { record } = await service.createBankAccount(context, `conta-${randomUUID()}`, { name: 'Banco novo', kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 150_000 });
    await service.updateBankAccount(context, 'all', record.id, { name: 'Banco renomeado' });
    await service.updateBankAccount(context, 'all', record.id, { openingBalanceCents: 100_000 });
    const events = memoryOf(service.accountingEvents).all(scope);
    expect(types(events)).toEqual(['finance.bank_account.opening_balance_set', 'finance.bank_account.opening_balance_set']);
    expect(events.map((event) => event.totalCents)).toEqual([150_000, -50_000]);
    expect(events[0]).toMatchObject({ occurredOn: '2027-01-01', source: { eventId: record.id }, lines: [expect.objectContaining({ role: 'saldo_inicial', bankAccountId: record.id })] });
    expect(events[0]!.id).toBe(accountingEventId(scope, 'finance', record.id));
    expect(defaultBankAccountId(scope)).not.toBe(record.id);
  });
});
