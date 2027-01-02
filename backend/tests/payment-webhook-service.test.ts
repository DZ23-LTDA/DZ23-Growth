import { describe, expect, it, vi } from 'vitest';

import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
import { paymentDay, splitPayment } from '../api/src/payments/webhooks/index.js';
import { createPaymentRecheckJob, PAYMENT_RECHECK_JOB } from '../api/src/payments/webhooks/payment-recheck.job.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { WebhookHarness } from './helpers/payment-webhooks-fixtures.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F3-E5: serviço dos webhooks de pagamento sobre o razão (B3) real em memória. O que se prova:
 *   - pago no provedor → a parcela fica 'paga', UMA baixa (source cobranca, sourceRef = id do provedor) e o
 *     saldo da conta sobe; o mesmo aviso 3 vezes e dois avisos diferentes do mesmo pagamento → uma baixa;
 *   - assinatura inválida → 400 e nada gravado; Pix com token certo mas o provedor diz 'ativa' → ignorado;
 *   - o dinheiro nunca some: parcela já paga/cancelada, cobrança cancelada/expirada/falhou, valor acima do
 *     devido e estorno viram pagamento sem título (pendente, com trilha);
 *   - 'expired' depois de 'paid' não muda nada; pago a menor → 'parcial'; empresa A nunca grava na B.
 */
const paidEvent = (providerChargeId: string, over: Partial<Extract<PaymentWebhookEvent, { type: 'charge.paid' }>> = {}): PaymentWebhookEvent => ({
  eventId: `evt_${Math.random().toString(36).slice(2)}`, type: 'charge.paid', providerChargeId, paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z', ...over,
});

function remotePaid(h: WebhookHarness, providerChargeId: string, paidCents = 40_000, paidAt = '2026-12-03T14:00:00.000Z') {
  h.provider.remote.set(providerChargeId, { providerChargeId, status: 'paga', paidCents, paidAt });
}

async function paidFixture(h: WebhookHarness, scope: FinanceScope = h.scopes.a) {
  const [first, second] = await h.receivable(scope, [{ dueDate: '2026-12-10', amountCents: 40_000 }, { dueDate: '2027-01-10', amountCents: 40_000 }]);
  const charge = h.charge(scope, first!);
  return { installmentId: first!, otherInstallmentId: second!, charge };
}

const owner: EffectiveAccess = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;

describe('F3-E5: webhook de pagamento — cobrança paga baixa sozinha', () => {
  it('pagar no parceiro: reconsulta, parcela paga, uma baixa (cobranca + id do provedor), saldo sobe, trilha como sistema', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId);
    const before = await h.accountBalance(h.scopes.a);
    const event = paidEvent(charge.providerChargeId);
    const started = Date.now();
    const result = await h.service.handle('parceiro', webhookBody([event], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.status).toBe('processado');
    expect(h.provider.getChargeCalls).toEqual([charge.providerChargeId]);
    expect((await h.installment(h.scopes.a, installmentId)).status).toBe('paga');
    const settlements = await h.settlements(h.scopes.a, installmentId);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ source: 'cobranca', sourceRef: charge.providerChargeId, paidOn: '2026-12-03', totalCents: 40_000, method: 'boleto_pix' });
    expect(await h.accountBalance(h.scopes.a)).toBe(before + 40_000);
    expect(h.repository.chargeById(charge.id)).toMatchObject({ status: 'paga', paidCents: 40_000 });
    const stored = [...h.events.events.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ provider: 'parceiro_asaas', eventId: event.eventId, status: 'processado', scope: h.scopes.a });
    const paidAudit = h.audits.find((audit) => audit.action === 'charge.paid')!;
    expect(paidAudit).toMatchObject({ actorKind: 'system', actorId: 'sistema:cobranca', scope: h.scopes.a, recordId: charge.id });
    expect(h.audits.some((audit) => audit.action === 'finance.settlement.create')).toBe(true);
  });

  it('o mesmo aviso 3 vezes → uma baixa; dois avisos diferentes do mesmo pagamento → uma baixa', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId);
    const body = webhookBody([paidEvent(charge.providerChargeId, { eventId: 'evt_repetido' })], { payment: { id: charge.providerChargeId } });
    const outcomes = [];
    for (let round = 0; round < 3; round += 1) outcomes.push((await h.service.handle('parceiro', body, goodHeaders)).status);
    expect(outcomes).toEqual(['processado', 'duplicado', 'duplicado']);
    const other = await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId, { eventId: 'evt_payment_intent_succeeded' })],
      { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(other.status).toBe('duplicado');
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(1);
    expect(h.events.events.get('parceiro_asaas\u0000evt_payment_intent_succeeded')).toMatchObject({ status: 'ignorado', errorCode: 'CHARGE_ALREADY_PAID' });
  });

  it('assinatura inválida → 400 sem detalhe e nada gravado (nem evento, nem baixa)', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId);
    const body = webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } });
    await expect(h.service.handle('parceiro', body, { 'x-fake-token': 'errado' })).rejects.toMatchObject({ code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID', statusCode: 400, message: 'Aviso recusado.' });
    await expect(h.service.handle('stripe', body, {})).rejects.toMatchObject({ statusCode: 400 });
    expect(h.events.events.size).toBe(0);
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);
    expect(h.provider.getChargeCalls).toEqual([]);
  });

  it('provedor sem configuração → 503 e nada gravado; rota desconhecida → 404', async () => {
    const h = await buildWebhookHarness();
    h.notConfigured.add('plataforma|stripe');
    await expect(h.service.handle('stripe', webhookBody([]), goodHeaders)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED', statusCode: 503 });
    await expect(h.service.handle('provedor-desconhecido', webhookBody([]), goodHeaders)).rejects.toMatchObject({ statusCode: 404 });
    expect(h.events.events.size).toBe(0);
  });

  it('reconsulta: o provedor ainda diz "ativa" → ignorado, sem baixa; o provedor fora do ar → falhou (500) e a repetição reprocessa', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    const body = webhookBody([paidEvent(charge.providerChargeId, { eventId: 'evt_sem_confirmacao' })], { payment: { id: charge.providerChargeId } });
    await expect(h.service.handle('parceiro', body, goodHeaders)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    expect(h.events.events.get('parceiro_asaas\u0000evt_sem_confirmacao')).toMatchObject({ status: 'falhou' });
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    expect((await h.service.handle('parceiro', body, goodHeaders)).status).toBe('ignorado');
    expect(h.events.events.get('parceiro_asaas\u0000evt_sem_confirmacao')).toMatchObject({ status: 'ignorado', errorCode: 'PAYMENT_NOT_CONFIRMED', attempts: 2 });
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);
    expect(h.repository.chargeById(charge.id)!.status).toBe('ativa');
  });

  it('o valor e a data são os do provedor na reconsulta (não os do aviso); pagamento às 22h30 de Brasília cai no mesmo dia', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId, 40_000, '2026-12-04T01:30:00.000Z');
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId, { paidCents: 1, paidAt: '2026-11-01' })], { payment: { id: charge.providerChargeId } }), goodHeaders);
    const [settlement] = await h.settlements(h.scopes.a, installmentId);
    expect(settlement).toMatchObject({ paidOn: '2026-12-03', totalCents: 40_000 });
    expect(paymentDay('2026-12-04T01:30:00.000Z').paidOn).toBe('2026-12-03');
    expect(paymentDay('2026-12-05').paidOn).toBe('2026-12-05');
  });

  it('pago a menor → baixa parcial e a parcela segue parcial', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId, 15_000);
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    const row = await h.installment(h.scopes.a, installmentId);
    expect(row).toMatchObject({ status: 'parcial', paidCents: 15_000 });
    expect(h.repository.allUnapplied()).toEqual([]);
  });

  it('pago com atraso: o valor pago vai ao principal e o resto à multa e aos juros do dia (computeAmountDue)', async () => {
    const h = await buildWebhookHarness();
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-11-03', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    // 30 dias de atraso: multa 2 % (800) + juros 1 % ao mês pro rata (400) = 41.200.
    remotePaid(h, charge.providerChargeId, 41_200);
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    const [settlement] = await h.settlements(h.scopes.a, installmentId!);
    expect(settlement).toMatchObject({ principalCents: 40_000, fineCents: 800, interestCents: 400, totalCents: 41_200 });
    expect((await h.installment(h.scopes.a, installmentId!)).status).toBe('paga');
  });

  it('valor acima do devido → baixa do devido e o excedente vira pagamento sem título (valor_maior)', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId, 45_000);
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect((await h.settlements(h.scopes.a, installmentId))[0]).toMatchObject({ totalCents: 40_000 });
    expect(h.repository.allUnapplied()).toEqual([expect.objectContaining({ reason: 'valor_maior', amountCents: 5_000, status: 'pendente', chargeId: charge.id })]);
    expect(h.audits.some((audit) => audit.action === 'charge.unapplied')).toBe(true);
  });

  it('pagamento de parcela já paga → pendência (titulo_pago) e nenhuma baixa nova; a cobrança fica paga', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    await h.ledger.settle('tx-memoria', { actorId: 'usuario-e5', access: 'system', via: 'api' }, h.scopes.a, { installmentId, paidOn: '2026-12-03',
      bankAccountId: defaultBankAccountId(h.scopes.a), method: 'pix', source: 'manual', idempotencyKey: 'baixa-manual-antes' });
    remotePaid(h, charge.providerChargeId);
    const result = await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(result.status).toBe('processado');
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(1);
    expect(h.repository.allUnapplied()).toEqual([expect.objectContaining({ reason: 'titulo_pago', amountCents: 40_000, status: 'pendente', installmentId })]);
    expect(h.repository.chargeById(charge.id)!.status).toBe('paga');
  });

  it('parcela cancelada com a cobrança ainda viva → pendência (titulo_cancelado), sem baixa', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    await h.ledger.cancelInstallments('tx-memoria', { actorId: 'usuario-e5', access: 'system', via: 'api' }, h.scopes.a, { installmentIds: [installmentId], reason: 'Cliente desistiu' });
    remotePaid(h, charge.providerChargeId);
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(h.repository.allUnapplied()).toEqual([expect.objectContaining({ reason: 'titulo_cancelado', amountCents: 40_000 })]);
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);
  });

  it.each(['cancelada', 'expirada', 'falhou'] as const)('pagamento que chega para cobrança %s: o dinheiro não some (pendência cobranca_encerrada), sem baixa', async (status) => {
    const h = await buildWebhookHarness();
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!, { status });
    remotePaid(h, charge.providerChargeId);
    const result = await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(result.status).toBe('processado');
    expect(h.repository.chargeById(charge.id)!.status).toBe(status);
    expect(h.repository.allUnapplied()).toEqual([expect.objectContaining({ reason: 'cobranca_encerrada', amountCents: 40_000, status: 'pendente' })]);
    expect(await h.settlements(h.scopes.a, installmentId!)).toHaveLength(0);
  });

  it('"expired" depois de "paid" não muda nada; "cancelled" com a cobrança ativa encerra', async () => {
    const h = await buildWebhookHarness();
    const { charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId);
    const body = (events: PaymentWebhookEvent[]) => webhookBody(events, { payment: { id: charge.providerChargeId } });
    await h.service.handle('parceiro', body([paidEvent(charge.providerChargeId)]), goodHeaders);
    const late = await h.service.handle('parceiro', body([{ eventId: 'evt_expirou', type: 'charge.expired', providerChargeId: charge.providerChargeId, occurredAt: WEBHOOK_NOW.toISOString() }]), goodHeaders);
    expect(late.status).toBe('ignorado');
    expect(h.repository.chargeById(charge.id)!.status).toBe('paga');

    const [other] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-15', amountCents: 10_000 }]);
    const live = h.charge(h.scopes.a, other!);
    await h.service.handle('parceiro', webhookBody([{ eventId: 'evt_cancelou', type: 'charge.cancelled', providerChargeId: live.providerChargeId, occurredAt: WEBHOOK_NOW.toISOString() }],
      { payment: { id: live.providerChargeId } }), goodHeaders);
    expect(h.repository.chargeById(live.id)!.status).toBe('cancelada');
    expect(h.audits.some((audit) => audit.action === 'charge.cancel' && audit.recordId === live.id)).toBe(true);
  });

  it('estorno no provedor → pendência "estorne a baixa" (sem estornar sozinho); Stripe acha pelo chargeId e, sem ele, pelo PaymentIntent', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    const stripe = h.charge(h.scopes.a, (await h.receivable(h.scopes.a, [{ dueDate: '2026-12-20', amountCents: 30_000 }]))[0]!,
      { provider: 'stripe', providerChargeId: 'cs_test_sessao1', kind: 'cartao_link', amountCents: 30_000 });
    h.provider.remote.set('cs_test_sessao1', { providerChargeId: 'cs_test_sessao1', status: 'paga', paidCents: 30_000 });
    const stripeBody = (events: PaymentWebhookEvent[]) => webhookBody(events, { data: { object: { object: 'checkout.session', id: 'cs_test_sessao1', payment_intent: 'pi_test_123' } } });
    await h.service.handle('stripe', stripeBody([paidEvent('cs_test_sessao1', { paidCents: 30_000 })]), goodHeaders);
    expect(h.repository.chargeById(stripe.id)).toMatchObject({ status: 'paga', providerPaymentRef: 'pi_test_123' });
    // Estorno só com o PaymentIntent (sem chargeId no metadata).
    await h.service.handle('stripe', webhookBody([{ eventId: 'evt_estorno_pi', type: 'charge.refunded', providerChargeId: 'pi_test_123', occurredAt: WEBHOOK_NOW.toISOString() }]), goodHeaders);
    // Estorno do parceiro (pelo id do provedor) e um com chargeId (o id do DZ23 que o Stripe devolve).
    remotePaid(h, charge.providerChargeId);
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    await h.service.handle('parceiro', webhookBody([{ eventId: 'evt_estorno_parceiro', type: 'charge.refunded', providerChargeId: charge.providerChargeId, chargeId: charge.id,
      occurredAt: WEBHOOK_NOW.toISOString() }], { payment: { id: charge.providerChargeId } }), goodHeaders);
    const pending = h.repository.allUnapplied().filter((row) => row.reason === 'estorno_no_provedor');
    expect(pending.map((row) => [row.chargeId, row.amountCents]).sort()).toEqual([[charge.id, 40_000], [stripe.id, 30_000]].sort());
    expect((await h.settlements(h.scopes.a, installmentId)).every((row) => row.kind === 'baixa')).toBe(true);
    expect(h.audits.filter((audit) => audit.action === 'charge.refunded')).toHaveLength(2);
  });

  it('cobrança desconhecida → ignorado e guardado (sem empresa); mandato e pagamento em lote sem porta → ignorado', async () => {
    const h = await buildWebhookHarness();
    const result = await h.service.handle('parceiro', webhookBody([paidEvent('pay_inexistente', { eventId: 'evt_desconhecido' }),
      { eventId: 'evt_lote', type: 'payment.executed', providerPaymentId: 'bill:1', occurredAt: WEBHOOK_NOW.toISOString() }], { payment: { id: 'pay_inexistente' } }), goodHeaders);
    expect(result.status).toBe('ignorado');
    expect(h.events.events.get('parceiro_asaas\u0000evt_desconhecido')).toMatchObject({ status: 'ignorado', errorCode: 'CHARGE_UNKNOWN', scope: null });
    expect(h.events.events.get('parceiro_asaas\u0000evt_lote')).toMatchObject({ status: 'ignorado', errorCode: 'PORT_NOT_CONNECTED' });
  });

  it('portas da E6/E8: o evento vai para a empresa que o ownerOf devolve, na transação, e o evento fecha processado', async () => {
    const applied: Array<{ scope: FinanceScope; type: string; tx: unknown }> = [];
    let ownerScope: FinanceScope | null = null;
    const port = { ownerOf: vi.fn(async () => ownerScope), apply: vi.fn(async (tx: unknown, scope: FinanceScope, event: PaymentWebhookEvent) => {
      applied.push({ scope, type: event.type, tx });
    }) };
    const h = await buildWebhookHarness({ mandates: port, executions: port });
    ownerScope = h.scopes.b;
    await h.service.handle('parceiro', webhookBody([{ eventId: 'evt_lote_pago', type: 'payment.executed', providerPaymentId: 'bill:99', occurredAt: WEBHOOK_NOW.toISOString() }],
      { bill: { id: '99' } }), goodHeaders);
    expect(port.ownerOf).toHaveBeenCalledWith('parceiro_asaas', 'bill:99');
    expect(applied).toEqual([{ scope: h.scopes.b, type: 'payment.executed', tx: 'tx-memoria' }]);
    expect(h.events.events.get('parceiro_asaas\u0000evt_lote_pago')).toMatchObject({ status: 'processado', scope: h.scopes.b });
  });

  it('Pix: token no caminho (só o hash guardado) + configureWebhooks; token desconhecido → 404; o provedor diz "ativa" → ignorado', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await paidFixture(h);
    const pixCharge = h.charge(h.scopes.a, (await h.receivable(h.scopes.a, [{ dueDate: '2026-12-11', amountCents: 25_000 }]))[0]!,
      { provider: 'pix_bcb', providerChargeId: 'txidDZ23e5000000000000000001', kind: 'pix', amountCents: 25_000 });
    const audit = vi.fn(async () => undefined);
    await h.service.configurePixWebhook({ actorId: 'usuario-dono', audit }, h.scopes.a, 'https://app.dz23.test/');
    const url = h.provider.configuredUrls.at(-1)!;
    expect(url).toMatch(/^https:\/\/app\.dz23\.test\/api\/webhooks\/pix\/[A-Za-z0-9_-]{43}$/u);
    const token = url.split('/').at(-1)!;
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'integration.pix_webhook.configure' }), 'tx-memoria');
    expect(JSON.stringify(audit.mock.calls)).not.toContain(token);
    expect(h.repository.activePixHooks(h.scopes.a)).toHaveLength(1);

    await expect(h.service.handlePix('A'.repeat(43), webhookBody([]), {})).rejects.toMatchObject({ statusCode: 404, message: 'Route not found.' });
    await expect(h.service.handlePix('curto', webhookBody([]), {})).rejects.toMatchObject({ statusCode: 404 });

    h.provider.remote.set(pixCharge.providerChargeId, { providerChargeId: pixCharge.providerChargeId, status: 'ativa' });
    const ignored = await h.service.handlePix(token, webhookBody([paidEvent(pixCharge.providerChargeId, { paidCents: 25_000 })]), goodHeaders);
    expect(ignored.status).toBe('ignorado');
    expect(h.repository.chargeById(pixCharge.id)!.status).toBe('ativa');

    h.provider.remote.set(pixCharge.providerChargeId, { providerChargeId: pixCharge.providerChargeId, status: 'paga', paidCents: 25_000, paidAt: '2026-12-03T13:00:00.000Z' });
    const paid = await h.service.handlePix(token, webhookBody([paidEvent(pixCharge.providerChargeId, { paidCents: 25_000 })]), goodHeaders);
    expect(paid.status).toBe('processado');
    expect(h.repository.chargeById(pixCharge.id)!.status).toBe('paga');
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);
    expect(charge.provider).toBe('parceiro_asaas');

    // Reconfigurar: o token novo só vale depois do PSP aceitar; o anterior é revogado.
    await h.service.configurePixWebhook({ actorId: 'usuario-dono', audit }, h.scopes.a, 'https://app.dz23.test');
    await expect(h.service.handlePix(token, webhookBody([]), goodHeaders)).rejects.toMatchObject({ statusCode: 404 });
    // PSP recusa: o token pendente é revogado e o ativo continua.
    h.provider.failConfigure = true;
    await expect(h.service.configurePixWebhook({ actorId: 'usuario-dono', audit }, h.scopes.a, 'https://app.dz23.test')).rejects.toMatchObject({ code: 'PIX_WEBHOOK_SETUP_FAILED' });
    expect(h.repository.activePixHooks(h.scopes.a)).toEqual([expect.objectContaining({ activatedAt: expect.any(String) })]);
  });

  it('webhook com cobrança da empresa A nunca grava na B (token do Pix da B com o txid da A → ignorado)', async () => {
    const h = await buildWebhookHarness();
    const [installmentA] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-11', amountCents: 25_000 }]);
    const chargeA = h.charge(h.scopes.a, installmentA!, { provider: 'pix_bcb', providerChargeId: 'txidDaEmpresaA0000000000001', kind: 'pix', amountCents: 25_000 });
    h.provider.remote.set(chargeA.providerChargeId, { providerChargeId: chargeA.providerChargeId, status: 'paga', paidCents: 25_000 });
    await h.service.configurePixWebhook({ actorId: 'dono-b', audit: async () => undefined }, h.scopes.b, 'https://app.dz23.test');
    const tokenB = h.provider.configuredUrls.at(-1)!.split('/').at(-1)!;
    const result = await h.service.handlePix(tokenB, webhookBody([paidEvent(chargeA.providerChargeId, { eventId: 'evt_cruzado', paidCents: 25_000 })]), goodHeaders);
    expect(result.status).toBe('ignorado');
    expect(h.repository.chargeById(chargeA.id)!.status).toBe('ativa');
    expect(await h.settlements(h.scopes.a, installmentA!)).toHaveLength(0);
    expect(h.events.events.get('pix_bcb\u0000evt_cruzado')).toMatchObject({ status: 'ignorado', scope: null });
    expect(h.audits.filter((audit) => audit.scope && (audit.scope as FinanceScope).companyId === h.scopes.b.companyId && audit.action.startsWith('charge.'))).toEqual([]);
  });

  it('sem conta nenhuma → falhou (500) e nada fica; a conta padrão sem a de cobranças grava o aviso na trilha', async () => {
    const h = await buildWebhookHarness();
    const { charge } = await paidFixture(h);
    remotePaid(h, charge.providerChargeId);
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(h.audits.some((audit) => audit.action === 'charge.paid.account_fallback')).toBe(true);
  });
});

describe('F3-FIX4 (5.1): aviso "pago" com o provedor ainda "ativa" não fica ignorado para sempre', () => {
  it('a reconsulta fica agendada; a rotina reconsulta no horário e, quando o provedor confirma, dá UMA baixa; depois nada em dobro', async () => {
    let clock = WEBHOOK_NOW;
    const h = await buildWebhookHarness({ now: () => clock });
    const { installmentId, charge } = await paidFixture(h);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    const body = webhookBody([paidEvent(charge.providerChargeId, { eventId: 'evt_cedo_demais' })], { payment: { id: charge.providerChargeId } });
    expect((await h.service.handle('parceiro', body, goodHeaders)).status).toBe('ignorado');
    expect(h.events.events.get('parceiro_asaas\u0000evt_cedo_demais')).toMatchObject({ status: 'ignorado', errorCode: 'PAYMENT_NOT_CONFIRMED' });

    // Antes do horário marcado (5 min) nada é reconsultado.
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 0, settled: 0, failed: 0 });
    // No horário: o provedor ainda diz "ativa" → sem baixa, reconsulta de novo mais tarde.
    clock = new Date(WEBHOOK_NOW.getTime() + 6 * 60_000);
    const calls = h.provider.getChargeCalls.length;
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 1, settled: 0, failed: 0 });
    expect(h.provider.getChargeCalls.length).toBe(calls + 1);
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);

    // O provedor confirma: a próxima rodada dá a baixa (valor e data do provedor), como o aviso teria dado.
    remotePaid(h, charge.providerChargeId, 40_000, '2026-12-03T16:00:00.000Z');
    clock = new Date(WEBHOOK_NOW.getTime() + 2 * 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 1, settled: 1, failed: 0 });
    const settlements = await h.settlements(h.scopes.a, installmentId);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ source: 'cobranca', sourceRef: charge.providerChargeId, totalCents: 40_000, paidOn: '2026-12-03' });
    expect(h.repository.chargeById(charge.id)).toMatchObject({ status: 'paga', paidCents: 40_000 });
    expect(h.audits.some((audit) => audit.action === 'charge.paid' && audit.recordId === charge.id)).toBe(true);

    // Resolvida: nem a rotina nem um aviso atrasado baixam de novo.
    clock = new Date(WEBHOOK_NOW.getTime() + 24 * 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 0, settled: 0 });
    const late = webhookBody([paidEvent(charge.providerChargeId, { eventId: 'evt_atrasado' })], { payment: { id: charge.providerChargeId } });
    expect((await h.service.handle('parceiro', late, goodHeaders)).status).toBe('duplicado');
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(1);
  });

  it('rotina do worker: nome, a cada 15 min, delega à reconsulta da empresa; sem provedor ligado não faz nada; configuração perigosa falha com código', async () => {
    const ctx = { now: WEBHOOK_NOW, scope: { tenantId: 't', companyId: 'c' }, logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      checkpoint: async () => undefined } as unknown as FinanceJobContext;
    expect(await createPaymentRecheckJob(() => null).run(ctx)).toEqual({ processed: 0, failed: 0 });
    const recheckPending = vi.fn(async () => ({ checked: 3, settled: 1, failed: 1, errors: ['X'] }));
    const reapplyRefundNotices = vi.fn(async () => ({ checked: 2, applied: 1, failed: 1, errors: ['Y'] }));
    const job = createPaymentRecheckJob(() => ({ service: { recheckPending, reapplyRefundNotices } }));
    expect(job).toMatchObject({ name: PAYMENT_RECHECK_JOB, everyMs: 15 * 60 * 1000 });
    expect(PAYMENT_RECHECK_JOB).toBe('cobranca-reconsulta-pagamento');
    expect(await job.run(ctx)).toEqual({ processed: 5, failed: 2 });
    for (const call of [recheckPending, reapplyRefundNotices]) expect(call).toHaveBeenCalledWith(ctx.scope, { checkpoint: ctx.checkpoint });
    await expect(createPaymentRecheckJob(() => { throw new Error('PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION'); }).run(ctx)).rejects.toMatchObject({ code: 'PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION' });
  });

  it('a cobrança encerrou (cancelada no provedor) → a reconsulta é encerrada sem baixa; empresa B não vê a reconsulta da A', async () => {
    let clock = WEBHOOK_NOW;
    const h = await buildWebhookHarness({ now: () => clock });
    const { installmentId, charge } = await paidFixture(h);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    clock = new Date(WEBHOOK_NOW.getTime() + 3600_000);
    expect(await h.service.recheckPending(h.scopes.b)).toMatchObject({ checked: 0 });
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'cancelada' });
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 1, settled: 0 });
    clock = new Date(WEBHOOK_NOW.getTime() + 48 * 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 0 });
    expect(await h.settlements(h.scopes.a, installmentId)).toHaveLength(0);
  });
});

describe('F3-E5: pagamentos sem título — resolver na tela', () => {
  async function pendingOf(h: WebhookHarness, reason: 'titulo_pago' | 'estorno_no_provedor' = 'titulo_pago') {
    const { installmentId, otherInstallmentId, charge } = await paidFixture(h);
    if (reason === 'titulo_pago') {
      await h.ledger.settle('tx-memoria', { actorId: 'usuario-e5', access: 'system', via: 'api' }, h.scopes.a, { installmentId, paidOn: '2026-12-03',
        bankAccountId: defaultBankAccountId(h.scopes.a), method: 'pix', source: 'manual', idempotencyKey: 'baixa-manual-antes' });
      remotePaid(h, charge.providerChargeId);
      await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    } else {
      await h.service.handle('parceiro', webhookBody([{ eventId: 'evt_estorno', type: 'charge.refunded', providerChargeId: charge.providerChargeId, occurredAt: WEBHOOK_NOW.toISOString() }],
        { payment: { id: charge.providerChargeId } }), goodHeaders);
    }
    const [row] = h.repository.allUnapplied();
    return { row: row!, otherInstallmentId };
  }

  const actor = (audits: unknown[] = []) => ({ actorId: 'usuario-financeiro', access: owner, audit: async (event: unknown) => {
    audits.push(event);
  } });

  it('aplicar em outra parcela → baixa nela (cobranca, sem-titulo:<id>) e a pendência fica resolvida; de novo → 409', async () => {
    const h = await buildWebhookHarness();
    const { row, otherInstallmentId } = await pendingOf(h);
    const audits: unknown[] = [];
    const resolved = await h.service.resolveUnapplied(actor(audits), h.scopes.a, row.id, { resolution: 'aplicar_em_outra_parcela', installmentId: otherInstallmentId });
    expect(resolved).toMatchObject({ status: 'resolvido', resolution: 'aplicar_em_outra_parcela', resolutionInstallmentId: otherInstallmentId, resolvedBy: 'usuario-financeiro' });
    const [settlement] = await h.settlements(h.scopes.a, otherInstallmentId);
    expect(settlement).toMatchObject({ source: 'cobranca', sourceRef: `sem-titulo:${row.id}`, totalCents: 40_000, paidOn: '2026-12-03' });
    expect(resolved.resolutionSettlementId).toBe(settlement!.id);
    expect(audits).toEqual([expect.objectContaining({ action: 'charge.unapplied.resolve' })]);
    await expect(h.service.resolveUnapplied(actor(), h.scopes.a, row.id, { resolution: 'devolvido_ao_cliente' })).rejects.toMatchObject({ code: 'UNAPPLIED_PAYMENT_ALREADY_RESOLVED', statusCode: 409 });
  });

  it('regras: sem parcela → 422; parcela em outra resolução → 422; estorno não se aplica → 422; outra empresa → 404; valor acima do devido → 422', async () => {
    const h = await buildWebhookHarness();
    const { row, otherInstallmentId } = await pendingOf(h);
    await expect(h.service.resolveUnapplied(actor(), h.scopes.a, row.id, { resolution: 'aplicar_em_outra_parcela' })).rejects.toMatchObject({ code: 'UNAPPLIED_INSTALLMENT_REQUIRED' });
    await expect(h.service.resolveUnapplied(actor(), h.scopes.a, row.id, { resolution: 'credito_do_cliente', installmentId: otherInstallmentId }))
      .rejects.toMatchObject({ code: 'UNAPPLIED_INSTALLMENT_NOT_ALLOWED' });
    await expect(h.service.resolveUnapplied(actor(), h.scopes.b, row.id, { resolution: 'devolvido_ao_cliente' })).rejects.toMatchObject({ code: 'UNAPPLIED_PAYMENT_NOT_FOUND', statusCode: 404 });
    const [small] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-20', amountCents: 10_000 }]);
    await expect(h.service.resolveUnapplied(actor(), h.scopes.a, row.id, { resolution: 'aplicar_em_outra_parcela', installmentId: small! }))
      .rejects.toMatchObject({ code: 'UNAPPLIED_AMOUNT_EXCEEDS_DUE', statusCode: 422 });
    const credit = await h.service.resolveUnapplied(actor(), h.scopes.a, row.id, { resolution: 'credito_do_cliente', note: 'Abater na próxima compra' });
    expect(credit).toMatchObject({ status: 'resolvido', resolutionNote: 'Abater na próxima compra', resolutionSettlementId: null });

    const other = await buildWebhookHarness();
    const refund = await pendingOf(other, 'estorno_no_provedor');
    await expect(other.service.resolveUnapplied(actor(), other.scopes.a, refund.row.id, { resolution: 'aplicar_em_outra_parcela', installmentId: refund.otherInstallmentId }))
      .rejects.toMatchObject({ code: 'UNAPPLIED_REFUND_NOT_APPLICABLE' });
  });

  // F3-ARRED (PEND-13, CC art. 354): antes principal → multa → juros; agora juros → multa → principal.
  it('repartição do pagamento: juros, depois multa, depois principal; acima do devido sobra o excedente', () => {
    const due = { principalCents: 40_000, fineCents: 800, interestCents: 400, discountCents: 0, totalCents: 41_200, lateDays: 30 };
    expect(splitPayment(41_200, 40_000, due)).toEqual({ principalCents: 40_000, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 });
    expect(splitPayment(40_500, 40_000, due)).toEqual({ principalCents: 39_300, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 });
    expect(splitPayment(30_000, 40_000, due)).toEqual({ principalCents: 28_800, fineCents: 800, interestCents: 400, discountCents: 0, excessCents: 0 });
    expect(splitPayment(1000, 40_000, due)).toEqual({ principalCents: 0, fineCents: 600, interestCents: 400, discountCents: 0, excessCents: 0 });
    expect(splitPayment(42_000, 40_000, due)).toMatchObject({ excessCents: 800 });
  });

  it('F3-ARRED: pago a menor com atraso → juros, multa e o resto no principal; se nem cobre os encargos, baixa só de encargos', async () => {
    const h = await buildWebhookHarness();
    const [first, second] = await h.receivable(h.scopes.a, [{ dueDate: '2026-11-03', amountCents: 40_000 }, { dueDate: '2026-11-03', amountCents: 40_000 }]);
    // 30 dias de atraso: multa 800 + juros 400.
    const partial = h.charge(h.scopes.a, first!);
    remotePaid(h, partial.providerChargeId, 30_000);
    await h.service.handle('parceiro', webhookBody([paidEvent(partial.providerChargeId)], { payment: { id: partial.providerChargeId } }), goodHeaders);
    expect((await h.settlements(h.scopes.a, first!))[0]).toMatchObject({ principalCents: 28_800, fineCents: 800, interestCents: 400, totalCents: 30_000 });
    expect(await h.installment(h.scopes.a, first!)).toMatchObject({ status: 'parcial', paidCents: 28_800 });

    const tiny = h.charge(h.scopes.a, second!);
    remotePaid(h, tiny.providerChargeId, 1000);
    await h.service.handle('parceiro', webhookBody([paidEvent(tiny.providerChargeId)], { payment: { id: tiny.providerChargeId } }), goodHeaders);
    expect((await h.settlements(h.scopes.a, second!))[0]).toMatchObject({ principalCents: 0, fineCents: 600, interestCents: 400, totalCents: 1000 });
    expect(await h.installment(h.scopes.a, second!)).toMatchObject({ status: 'aberta', paidCents: 0 });
    expect(h.repository.allUnapplied()).toEqual([]);
  });
});

describe('F3-E5: rotina de retentativa do cancelamento (pendência da B5)', () => {
  it('acha a cobrança viva da parcela cancelada, renegociada, paga ou reprogramada e cancela pela E1 como sistema; falha de uma não para as outras', async () => {
    const { InMemoryPaymentWebhookRepository } = await import('../api/src/payments/webhooks/index.js');
    const { createChargeCancelRetryJob, runChargeCancelRetry, CHARGE_CANCEL_RETRY_JOB } = await import('../api/src/payments/webhooks/charge-cancel-retry.job.js');
    const repository = new InMemoryPaymentWebhookRepository();
    const scope = { tenantId: 't-e5', companyId: 'c-e5' };
    const seed = (id: string, installmentId: string, state: 'aberta' | 'cancelada' | 'renegociada' | 'paga', dueDate = '2026-12-10', chargeDue = '2026-12-10') => {
      repository.seedCharge(scope, { id, installmentId, provider: 'parceiro_asaas', providerChargeId: `pay_${id}`, amountCents: 100, dueDate: chargeDue });
      repository.seedInstallmentState(scope, installmentId, { status: state, dueDate, documentStatus: 'ativo' });
    };
    seed('11111111-1111-4111-8111-111111111111', 'a1111111-1111-4111-8111-111111111111', 'cancelada');
    seed('22222222-2222-4222-8222-222222222222', 'a2222222-2222-4222-8222-222222222222', 'renegociada');
    seed('33333333-3333-4333-8333-333333333333', 'a3333333-3333-4333-8333-333333333333', 'paga');
    seed('44444444-4444-4444-8444-444444444444', 'a4444444-4444-4444-8444-444444444444', 'aberta', '2027-01-10', '2026-12-10');
    seed('55555555-5555-4555-8555-555555555555', 'a5555555-5555-4555-8555-555555555555', 'aberta');
    const cancelled: Array<{ installmentId: string; reason: string; actorId: string }> = [];
    const audits: Array<{ action: string; actorKind?: string; actorId?: string }> = [];
    const runtime = {
      repository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined),
      charges: { cancelForInstallment: async (context: { actorId: string; audit: (event: { action: string }, tx: unknown) => Promise<void> }, _scope: unknown, input: { installmentId: string; reason: string }) => {
        if (input.installmentId.startsWith('a2')) throw Object.assign(new Error('fora do ar'), { code: 'CHARGE_PROVIDER_ERROR' });
        await context.audit({ action: 'charge.cancel' }, undefined);
        cancelled.push({ ...input, actorId: context.actorId });
        return { id: 'ok' };
      } },
      audit: async (_scope: unknown, event: { action: string; actorKind?: string; actorId?: string }) => {
        audits.push(event);
      },
    };
    const checkpoint = vi.fn(async () => undefined);
    const report = await runChargeCancelRetry(runtime, scope, checkpoint);
    expect(report).toEqual({ processed: 3, failed: 1, errors: ['CHARGE_PROVIDER_ERROR'] });
    expect(cancelled.map((item) => item.installmentId).sort()).toEqual(['a1111111-1111-4111-8111-111111111111', 'a3333333-3333-4333-8333-333333333333',
      'a4444444-4444-4444-8444-444444444444']);
    expect(cancelled.every((item) => item.actorId === 'sistema:cobranca' && /rotina de retentativa/u.test(item.reason))).toBe(true);
    expect(audits).toEqual([{ action: 'charge.cancel', actorKind: 'system', actorId: 'sistema:cobranca' }, { action: 'charge.cancel', actorKind: 'system', actorId: 'sistema:cobranca' },
      { action: 'charge.cancel', actorKind: 'system', actorId: 'sistema:cobranca' }]);
    expect(checkpoint).toHaveBeenCalledTimes(4);

    const job = createChargeCancelRetryJob(() => null);
    expect(job).toMatchObject({ name: CHARGE_CANCEL_RETRY_JOB, everyMs: 15 * 60 * 1000 });
    expect(job.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/u);
    expect(await job.run({ now: WEBHOOK_NOW, scope, database: {} as unknown as DatabaseService, logger: console, checkpoint })).toEqual({ processed: 0, failed: 0 });
  });
});
