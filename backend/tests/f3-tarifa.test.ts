import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import { ACCOUNTING_RULE_VERSION, AutoAccountingEventSink, InMemoryAccountingEventStore } from '../api/src/accounting-events/index.js';
import { InMemoryReconciliationRepository, ReconciliationService, inMemoryReconciliationDeps } from '../api/src/banking/reconciliation/index.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { AsaasAdapter } from '../api/src/payments/partner/index.js';
import * as providerFee from '../api/src/payments/webhooks/provider-fee.js';
import { startPartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { reconActor } from './helpers/reconciliation-service-contract.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { AccountingEvent, AccountingEventSink } from '../api/src/accounting-events/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import type { WebhookHarness } from './helpers/payment-webhooks-fixtures.js';

/*
 * F3-TARIFA (ADR-0001 L-10; REQ-F3-048 e REQ-F3-032): quando o provedor informa o valor LÍQUIDO da liquidação, a
 * tarifa (bruto − líquido) vira fato próprio, na MESMA transação da baixa:
 *   - a baixa do título continua pelo BRUTO (o cliente pagou o bruto);
 *   - a tarifa é um título a pagar na categoria de sistema `tarifas`, origem `cobranca`, baixado na mesma conta e no
 *     mesmo dia da baixa (o saldo da conta do provedor cai a tarifa e bate com o extrato);
 *   - evento `payment.provider_fee.recorded` (fuso da empresa, regra de arredondamento vigente), ligado à baixa;
 *   - idempotente por (provedor, id do pagamento): aviso repetido não duplica;
 *   - sem líquido (ou líquido = bruto) nada muda; líquido inválido não derruba a baixa;
 *   - estorno: a devolução da tarifa só entra se o provedor informar; senão a tarifa fica e a trilha registra;
 *   - a conciliação liga a linha da tarifa do extrato a esse lançamento (nunca sugere título novo para ela).
 */
const memoryOf = (sink: AccountingEventSink<unknown>): InMemoryAccountingEventStore => {
  if (sink instanceof AutoAccountingEventSink) return sink.memory;
  if (sink instanceof InMemoryAccountingEventStore) return sink;
  throw new Error('log de eventos inesperado');
};

const PAID_ON = '2026-12-03';
const paidEvent = (providerChargeId: string, over: Partial<Extract<PaymentWebhookEvent, { type: 'charge.paid' }>> = {}): PaymentWebhookEvent => ({
  eventId: `evt_${randomUUID()}`, type: 'charge.paid', providerChargeId, paidCents: 40_000, paidAt: PAID_ON, ...over,
});

async function paidWorld(options: { netCents?: number; paidCents?: number; timeZone?: string; chargeStatus?: 'ativa' | 'cancelada' } = {}) {
  const clock = { now: WEBHOOK_NOW };
  const h = await buildWebhookHarness({ now: () => clock.now });
  const scope = h.scopes.a;
  if (options.timeZone) h.setup.setBusinessTimeZone(scope, options.timeZone);
  const [installmentId] = await h.receivable(scope, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
  const charge = h.charge(scope, installmentId!, { status: options.chargeStatus ?? 'ativa' });
  h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: options.paidCents ?? 40_000, paidAt: PAID_ON,
    ...(options.netCents === undefined ? {} : { netCents: options.netCents }) });
  const pay = (over: Partial<Extract<PaymentWebhookEvent, { type: 'charge.paid' }>> = {}) => h.service.handle('parceiro',
    webhookBody([paidEvent(charge.providerChargeId, over)], { payment: { id: charge.providerChargeId } }), goodHeaders);
  return { h, scope, installmentId: installmentId!, charge, pay, clock };
}

const eventsOf = (h: WebhookHarness, scope: FinanceScope): AccountingEvent[] => memoryOf(h.ledger.accountingEvents).all(scope);
const feeEvents = (h: WebhookHarness, scope: FinanceScope) => eventsOf(h, scope).filter((event) => event.type === 'payment.provider_fee.recorded');

async function feeDocuments(h: WebhookHarness, scope: FinanceScope) {
  const ids = [...new Set(feeEvents(h, scope).map((event) => event.refs.documentId!))];
  return Promise.all(ids.map(async (id) => (await h.ledgerRepository.findDocument('tx-memoria', scope, id))!));
}

describe('F3-TARIFA: cálculo da tarifa (centavos inteiros, sem ponto flutuante)', () => {
  it('bruto − líquido em BigInt: perto do maior inteiro seguro, sem erro de arredondamento; inválido → nulo', () => {
    expect(providerFee.providerFeeCents(40_000, 39_651)).toBe(349);
    expect(providerFee.providerFeeCents(40_000, 40_000)).toBe(0);
    expect(providerFee.providerFeeCents(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 349)).toBe(349);
    expect(providerFee.providerFeeCents(Number.MAX_SAFE_INTEGER, 1)).toBe(Number.MAX_SAFE_INTEGER - 1);
    // F3-FIX10: líquido 0 (tarifa = bruto) é informação inválida.
    expect(providerFee.providerFeeCents(Number.MAX_SAFE_INTEGER, 0)).toBeNull();
    for (const net of [40_001, -1, 39_650.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) expect(providerFee.providerFeeCents(40_000, net), String(net)).toBeNull();
    expect(providerFee.providerFeeCents(40_000, undefined)).toBe(0);
  });

  it('a chave (provedor, id do pagamento) cabe nos 200 caracteres do banco e não muda entre chamadas', () => {
    const short = providerFee.providerFeeRef('parceiro_asaas', 'pay_000000000001');
    expect(short).toBe('parceiro_asaas:pay_000000000001');
    const long = providerFee.providerFeeRef('parceiro_asaas', 'x'.repeat(255));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toBe(providerFee.providerFeeRef('parceiro_asaas', 'x'.repeat(255)));
    expect(long).not.toBe(providerFee.providerFeeRef('parceiro_asaas', 'y'.repeat(255)));
  });
});

describe('F3-TARIFA: liquidação com líquido menor que o bruto', () => {
  it('baixa pelo BRUTO + tarifa (título a pagar em "tarifas", baixado na mesma conta e dia) + evento com o fuso da empresa', async () => {
    const { h, scope, installmentId, charge, pay } = await paidWorld({ netCents: 39_651, timeZone: 'America/Rio_Branco' });
    expect((await pay()).status).toBe('processado');

    const baixa = await h.settlements(scope, installmentId);
    expect(baixa).toHaveLength(1);
    expect(baixa[0]).toMatchObject({ kind: 'baixa', source: 'cobranca', sourceRef: charge.providerChargeId, totalCents: 40_000, paidOn: PAID_ON });
    expect((await h.installment(scope, installmentId)).status).toBe('paga');

    const [fee] = await feeDocuments(h, scope);
    expect(fee).toBeDefined();
    expect(fee!.document).toMatchObject({ direction: 'pagar', origin: 'cobranca', originRef: `parceiro_asaas:${charge.providerChargeId}`, totalCents: 349,
      competenceDate: PAID_ON, partyId: null });
    expect(fee!.allocations).toEqual([expect.objectContaining({ categoryId: defaultCategoryId(scope, 'tarifas'), amountCents: 349 })]);
    expect(fee!.installments).toEqual([expect.objectContaining({ status: 'paga', amountCents: 349, paidCents: 349 })]);
    expect(fee!.settlements).toEqual([expect.objectContaining({ kind: 'baixa', totalCents: 349, principalCents: 349, paidOn: PAID_ON, source: 'cobranca',
      bankAccountId: defaultBankAccountId(scope) })]);

    // O saldo da conta do provedor = bruto − tarifa (o que o extrato do provedor mostra).
    expect(await h.accountBalance(scope)).toBe(40_000 - 349);

    const [event] = feeEvents(h, scope);
    expect(feeEvents(h, scope)).toHaveLength(1);
    expect(event).toMatchObject({
      direction: 'pagar', occurredOn: PAID_ON, competence: '2026-12', timezone: 'America/Rio_Branco', totalCents: -349, ruleVersion: ACCOUNTING_RULE_VERSION,
      source: { domain: 'payments', entity: 'fin_documents', entityId: fee!.document.id },
      refs: { chargeId: charge.id, documentId: fee!.document.id, installmentIds: [fee!.installments[0]!.id], settlementId: fee!.settlements[0]!.id,
        settlementIds: [baixa[0]!.id], origin: 'parceiro_asaas', reason: 'tarifa_registrada' },
      audit: { actorId: 'sistema:cobranca', actorKind: 'provider', auditAction: 'charge.provider_fee' },
    });
    expect(event!.lines).toEqual([{ role: 'tarifa', amountCents: -349, basis: null, categoryId: defaultCategoryId(scope, 'tarifas'), costCenterId: null,
      bankAccountId: defaultBankAccountId(scope), ledgerEntryId: null }]);
    // O razão da tarifa vem dos eventos do título e da baixa dela (o evento da tarifa é informativo: basis null, não soma duas vezes).
    const ofFee = eventsOf(h, scope).filter((row) => row.refs.documentId === fee!.document.id).map((row) => row.type);
    expect(ofFee).toEqual(['finance.document.created', 'finance.settlement.created', 'payment.provider_fee.recorded']);
    expect(h.audits.filter((audit) => audit.action === 'charge.provider_fee')).toEqual([expect.objectContaining({
      actorId: 'sistema:cobranca', resource: 'fin_documents', recordId: fee!.document.id, after: expect.objectContaining({ grossCents: 40_000, netCents: 39_651, feeCents: 349 }) })]);
  });

  it('aviso repetido 3× (mesmo corpo) e reenviado com outro id → UMA baixa, UMA tarifa, UM evento', async () => {
    const { h, scope, installmentId, charge } = await paidWorld({ netCents: 39_651 });
    const body = webhookBody([paidEvent(charge.providerChargeId, { eventId: 'evt_tarifa_repetido' })], { payment: { id: charge.providerChargeId } });
    const outcomes = [];
    for (let round = 0; round < 3; round += 1) outcomes.push((await h.service.handle('parceiro', body, goodHeaders)).status);
    expect(outcomes).toEqual(['processado', 'duplicado', 'duplicado']);
    const resent = await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(resent.status).toBe('duplicado');
    expect(await h.settlements(scope, installmentId)).toHaveLength(1);
    expect(await feeDocuments(h, scope)).toHaveLength(1);
    expect(feeEvents(h, scope)).toHaveLength(1);
    expect(await h.accountBalance(scope)).toBe(40_000 - 349);
  });

  it('a reconsulta da rotina (aviso chegou antes da compensação) também grava a tarifa, uma vez só', async () => {
    const { h, scope, installmentId, charge, pay, clock } = await paidWorld();
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    expect((await pay()).status).toBe('ignorado');
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, paidAt: PAID_ON, netCents: 39_500 });
    clock.now = new Date(WEBHOOK_NOW.getTime() + 10 * 60_000);
    expect(await h.service.recheckPending(scope)).toMatchObject({ checked: 1, settled: 1, failed: 0 });
    expect(await h.service.recheckPending(scope)).toMatchObject({ checked: 0, settled: 0 });
    expect(await h.settlements(scope, installmentId)).toHaveLength(1);
    expect((await feeDocuments(h, scope)).map((fee) => fee.document.totalCents)).toEqual([500]);
    expect(await h.accountBalance(scope)).toBe(40_000 - 500);
  });

  it('pagamento sem título (cobrança encerrada): o dinheiro vira pendência pelo bruto e a tarifa também é registrada (sem baixa ligada)', async () => {
    const { h, scope, charge, pay } = await paidWorld({ netCents: 39_651, chargeStatus: 'cancelada' });
    expect((await pay()).status).toBe('processado');
    const [event] = feeEvents(h, scope);
    expect(event).toMatchObject({ totalCents: -349, refs: { chargeId: charge.id, reason: 'tarifa_registrada' } });
    expect(event!.refs.settlementIds).toBeUndefined();
    expect(await h.accountBalance(scope)).toBe(-349);
  });
});

describe('F3-TARIFA: provedor sem líquido → nada muda', () => {
  it('sem líquido, líquido = bruto ou líquido inválido (maior que o bruto): só a baixa pelo bruto, sem tarifa nem evento', async () => {
    for (const netCents of [undefined, 40_000, 40_001, -5]) {
      const { h, scope, installmentId, pay } = await paidWorld(netCents === undefined ? {} : { netCents });
      expect((await pay()).status, String(netCents)).toBe('processado');
      expect(await h.settlements(scope, installmentId)).toHaveLength(1);
      expect(feeEvents(h, scope), String(netCents)).toEqual([]);
      expect(eventsOf(h, scope).filter((event) => event.type === 'finance.document.created' && event.refs.origin === 'cobranca'), String(netCents)).toEqual([]);
      expect(await h.accountBalance(scope)).toBe(40_000);
    }
  });
});

describe('F3-TARIFA: estorno do pagamento', () => {
  const refund = (charge: { id: string; providerChargeId: string }, extra: Record<string, unknown> = {}) => ({
    eventId: `evt_estorno_${randomUUID()}`, type: 'charge.refunded', providerChargeId: charge.providerChargeId, chargeId: charge.id, occurredAt: '2026-12-08T15:00:00.000Z', ...extra,
  }) as PaymentWebhookEvent;

  it('provedor NÃO informa devolução da tarifa → a tarifa fica, a trilha registra, nada de devolução', async () => {
    const { h, scope, charge, pay } = await paidWorld({ netCents: 39_651 });
    await pay();
    expect((await h.service.handle('parceiro', webhookBody([refund(charge)]), goodHeaders)).status).toBe('processado');
    expect(feeEvents(h, scope)).toHaveLength(1);
    expect(await feeDocuments(h, scope)).toHaveLength(1);
    expect(h.audits.filter((audit) => audit.action === 'charge.provider_fee.kept')).toEqual([expect.objectContaining({ actorId: 'sistema:cobranca',
      after: expect.objectContaining({ feeCents: 349 }) })]);
    expect(await h.accountBalance(scope)).toBe(40_000 - 349);
  });

  it('provedor informa a devolução da tarifa inteira → estorno da baixa da tarifa + parcela cancelada + evento positivo; repetir não duplica', async () => {
    const { h, scope, charge, pay } = await paidWorld({ netCents: 39_651 });
    await pay();
    expect((await h.service.handle('parceiro', webhookBody([refund(charge, { providerFeeRefundedCents: 349 })]), goodHeaders)).status).toBe('processado');
    expect((await h.service.handle('parceiro', webhookBody([refund(charge, { providerFeeRefundedCents: 349 })]), goodHeaders)).status).toBe('processado');
    const events = feeEvents(h, scope);
    expect(events.map((event) => [event.direction, event.totalCents, event.refs.reason, event.occurredOn])).toEqual([
      ['pagar', -349, 'tarifa_registrada', PAID_ON], ['pagar', 349, 'tarifa_devolvida', '2026-12-08']]);
    const [doc] = await feeDocuments(h, scope);
    expect(await feeDocuments(h, scope)).toHaveLength(1);
    expect(doc!.installments).toEqual([expect.objectContaining({ status: 'cancelada', paidCents: 0 })]);
    expect(doc!.settlements.map((row) => [row.kind, row.totalCents])).toEqual([['baixa', 349], ['estorno', 349]]);
    expect(events[1]!.refs).toMatchObject({ settlementIds: [doc!.settlements[0]!.id], settlementId: doc!.settlements[1]!.id });
    expect(h.audits.filter((audit) => audit.action === 'charge.provider_fee.refunded')).toHaveLength(1);
    expect(await h.accountBalance(scope)).toBe(40_000);
  });

  it('devolução informada diferente da tarifa (maior ou parcial) → não aplica sozinha (a tarifa fica) e registra para conferência', async () => {
    const { h, scope, charge, pay } = await paidWorld({ netCents: 39_651 });
    await pay();
    expect((await h.service.handle('parceiro', webhookBody([refund(charge, { providerFeeRefundedCents: 999 })]), goodHeaders)).status).toBe('processado');
    expect((await h.service.handle('parceiro', webhookBody([refund(charge, { providerFeeRefundedCents: 100 })]), goodHeaders)).status).toBe('processado');
    expect(feeEvents(h, scope)).toHaveLength(1);
    expect(h.audits.filter((audit) => audit.action === 'charge.provider_fee.refund_rejected')).toHaveLength(2);
    expect(await h.accountBalance(scope)).toBe(40_000 - 349);
  });
});

describe('F3-TARIFA: a conciliação não sugere de novo a tarifa já registrada', () => {
  it('linha da tarifa no extrato → só "baixa que já existe" (a da tarifa); regra automática de tarifa não cria título; linha do bruto → a baixa da cobrança', async () => {
    const { h, scope, installmentId, pay } = await paidWorld({ netCents: 39_651 });
    await pay();
    const store = new InMemoryReconciliationRepository({ ledger: h.ledgerRepository, now: () => WEBHOOK_NOW });
    const service = new ReconciliationService(inMemoryReconciliationDeps({ store, ledgerRepository: h.ledgerRepository, ledger: h.ledger, audit: async () => undefined,
      now: () => WEBHOOK_NOW }));
    const account = defaultBankAccountId(scope);
    await store.insertRule('tx', scope, { id: randomUUID(), bankAccountId: null, matchText: 'taxa boleto', direction: 'pagar', amountMinCents: null, amountMaxCents: null,
      partyId: null, categoryId: defaultCategoryId(scope, 'tarifas'), costCenterId: null, action: 'conciliar_automatico', active: true, createdFromReconciliationId: null,
      createdBy: 'usuario' });
    const feeLine = store.putTransaction(scope, { id: randomUUID(), bankAccountId: account, postedOn: PAID_ON, amountCents: -349, description: 'TAXA BOLETO ASAAS',
      counterpartyName: null, counterpartyDocument: null, duplicateOf: null });
    const grossLine = store.putTransaction(scope, { id: randomUUID(), bankAccountId: account, postedOn: PAID_ON, amountCents: 40_000, description: 'COBRANCA RECEBIDA',
      counterpartyName: null, counterpartyDocument: null, duplicateOf: null });

    const suggestions = await service.suggestions('tx', scope, 'all', [feeLine, grossLine]);
    expect(suggestions.get(feeLine)!.map((item) => item.kind)).toEqual(['baixa_existente']);
    const [fee] = await feeDocuments(h, scope);
    expect(suggestions.get(feeLine)!.map((item) => item.settlementIds)).toEqual([[fee!.settlements[0]!.id]]);
    const [baixa] = await h.settlements(scope, installmentId);
    expect(suggestions.get(grossLine)!.map((item) => [item.kind, item.settlementIds])).toEqual([['baixa_existente', [baixa!.id]]]);

    expect(await service.autoReconcile('tx', scope, [feeLine])).toEqual({ reconciled: 0 });
    const record = await service.confirm('tx', reconActor, scope, { transactionId: feeLine, kind: 'baixa_existente', settlementIds: [fee!.settlements[0]!.id],
      idempotencyKey: `k-${randomUUID()}` });
    expect(record).toMatchObject({ kind: 'baixa_existente' });
    expect(await feeDocuments(h, scope)).toHaveLength(1);
    expect(eventsOf(h, scope).filter((event) => event.type === 'finance.document.created')).toHaveLength(2); // o título da venda e o da tarifa
    expect(await h.accountBalance(scope)).toBe(40_000 - 349);
  });
});

describe('F3-TARIFA: adaptador do parceiro (Asaas) lê o líquido no simulador', () => {
  let simulator: PartnerSimulator;
  beforeAll(async () => {
    simulator = await startPartnerSimulator({ apiKey: 'chave-de-teste-tarifa', webhookToken: 'token-de-teste-tarifa-123456' });
  });
  afterAll(async () => {
    await simulator.close();
  });

  it('pagar no simulador com tarifa → a reconsulta traz o bruto e o líquido (netValue decimal → centavos exatos); sem tarifa, líquido = bruto', async () => {
    const adapter = new AsaasAdapter({ baseUrl: simulator.url, network: 'loopback', apiKey: 'chave-de-teste-tarifa', webhookToken: 'token-de-teste-tarifa-123456' });
    const payer = { name: 'Cliente Sintético Ltda', document: { kind: 'cnpj' as const, value: '11222333000181' }, email: 'financeiro@cliente-sintetico.test',
      phone: '+5511988887777', address: { street: 'Rua Exemplo', number: '100', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001-000' } };
    const create = (amountCents: number) => adapter.createCharge({ chargeId: randomUUID(), kind: 'boleto_pix', amountCents, dueDate: '2027-01-10', payer,
      description: 'Venda nº 1', terms: DEFAULT_CHARGE_TERMS });
    const withFee = await create(9_800);
    await simulator.payBoleto(withFee.providerChargeId, { feeCents: 349 });
    expect(await adapter.getCharge(withFee.providerChargeId)).toMatchObject({ status: 'paga', paidCents: 9_800, netCents: 9_451 });
    const noFee = await create(40_000);
    await simulator.payBoleto(noFee.providerChargeId);
    expect(await adapter.getCharge(noFee.providerChargeId)).toMatchObject({ status: 'paga', paidCents: 40_000, netCents: 40_000 });
  });
});
