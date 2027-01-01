import { afterEach, describe, expect, it } from 'vitest';

import { paymentBatchesRouteAccess } from '../api/src/access-control/route-inventory/f3-lotes.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { BATCH_NOW, batchWorld, buildBatchesApp, FakePartner } from './helpers/payment-batches-fixtures.js';
import { buildWebhookHarness, goodHeaders, webhookBody } from './helpers/payment-webhooks-fixtures.js';

import type { FastifyInstance } from 'fastify';
import type { PartnerPaymentLookup, PartnerPaymentResult } from '../api/src/payments/partner/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { BatchWorld } from './helpers/payment-batches-fixtures.js';

/*
 * F3-FIX16 (revisão do branch da F3, evidencias/F03/J3/revisao-branch.md), sem banco:
 *   - A1: "Cancelar pagamento agendado" no lote — chama o parceiro (cancelPayment), marca o item cancelado com quem,
 *     quando e motivo, e libera a parcela; se o parceiro recusa (já pago, processando), mostra o motivo e nada muda.
 *     (A trava do banco que recusa cancelar/renegociar/mudar vencimento/baixar a parcela agendada está em
 *     f3-fix16.integration.test.ts.)
 *   - A2: o aviso de pagamento usa o DIA DA EMPRESA (fuso dela), não o de São Paulo: empresa em America/Manaus que
 *     paga às 23h30 do dia do vencimento paga em dia, sem multa nem juros.
 */

/** Parceiro falso que também cancela e consulta (o estado lá fica num mapa que o teste controla). */
class CancellablePartner extends FakePartner {
  readonly cancelCalls: string[] = [];
  readonly remote = new Map<string, PartnerPaymentResult['status']>();
  cancelFailure: PaymentProviderError | null = null;
  lookupFailure: PaymentProviderError | null = null;

  override async cancelPayment(providerPaymentId: string): Promise<void> {
    this.cancelCalls.push(providerPaymentId);
    if (this.cancelFailure) throw this.cancelFailure;
    this.remote.set(providerPaymentId, 'falhou');
  }

  async getPayment(providerPaymentId: string): Promise<PartnerPaymentLookup> {
    if (this.lookupFailure) throw this.lookupFailure;
    return { providerPaymentId, status: this.remote.get(providerPaymentId) ?? 'agendado' };
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'sem-codigo');
  }
}

async function errorOf(promise: Promise<unknown>): Promise<{ code: string; message: string; statusCode?: number }> {
  try {
    await promise;
  } catch (error) {
    const failure = error as { code?: string; message?: string; statusCode?: number };
    return { code: String(failure.code ?? 'sem-codigo'), message: String(failure.message ?? ''), ...(failure.statusCode ? { statusCode: failure.statusCode } : {}) };
  }
  return { code: 'ok', message: '' };
}

async function approvedBatch(world: BatchWorld, amounts: number[]) {
  const items = [];
  for (const [index, amount] of amounts.entries()) items.push({ installmentId: await world.payable(amount), method: 'pix_chave' as const, target: `fornecedor${index}@exemplo.test` });
  const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', items, idempotencyKey: `lote-${Math.random()}` });
  const id = created.detail.batch.id;
  await world.service.submit(world.context('montador'), id);
  const first = await world.service.approve(world.context('aprovador1'), id, { itemsHash: created.detail.batch.itemsHash });
  if (first.batch.status !== 'aprovado') await world.service.approve(world.context('aprovador3'), id, { itemsHash: created.detail.batch.itemsHash });
  return { id, items };
}

/** Lote de 1 item enviado: o item fica 'agendado' no parceiro. */
async function scheduled(world: BatchWorld, amount = 800_000) {
  const { id } = await approvedBatch(world, [amount]);
  const sent = await world.service.send(world.context('aprovador1'), id);
  const item = sent.detail.items[0]!;
  expect(item.status).toBe('agendado');
  return { id, item };
}

describe('F3-FIX16 A1: cancelar pagamento agendado no parceiro', () => {
  it('agendado → o parceiro cancela; item "cancelado" com quem, quando e motivo; trilha; a parcela fica livre', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    const detail = await world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Fornecedor mandou nota de crédito' });
    expect(partner.cancelCalls).toEqual([item.providerPaymentId]);
    expect(detail.items[0]).toMatchObject({ status: 'cancelado', active: false, cancelledBy: 'aprovador2', cancelledAt: BATCH_NOW.toISOString(),
      cancelReason: 'Fornecedor mandou nota de crédito', providerPaymentId: item.providerPaymentId });
    // Nenhum item vivo: o lote termina (sem pagamento).
    expect(detail.batch.status).toBe('parcial');
    expect(world.audits.map((entry) => entry.action)).toContain('payment.batch.item_cancel');
    // A parcela saiu do lote vivo: um lote novo aceita a mesma parcela.
    const again = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', idempotencyKey: `lote-de-novo-${Math.random()}`,
      items: [{ installmentId: item.installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    expect(again.detail.items).toHaveLength(1);
  });

  it('o parceiro recusa porque já pagou → 409 com o motivo; nada muda (item agendado, sem trilha de cancelamento)', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    partner.cancelFailure = new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'O parceiro recusou o pedido. Confira os dados e tente de novo.', 'Este pagamento não pode mais ser cancelado.');
    partner.remote.set(item.providerPaymentId!, 'pago');
    const failure = await errorOf(world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Nota de crédito' }));
    expect(failure).toMatchObject({ code: 'PAYMENT_PARTNER_CANCEL_REFUSED', statusCode: 409 });
    expect(failure.message).toContain('já foi pago');
    const after = await world.service.get(world.context('aprovador2'), id);
    expect(after.items[0]).toMatchObject({ status: 'agendado', active: true, cancelledAt: null, cancelledBy: null, cancelReason: null });
    expect(world.audits.map((entry) => entry.action)).not.toContain('payment.batch.item_cancel');
  });

  it('o parceiro recusa e o pagamento segue agendado (processando) → 409 com o motivo do parceiro; nada muda', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    partner.cancelFailure = new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'O parceiro recusou o pedido. Confira os dados e tente de novo.', 'Pagamento em processamento.');
    const failure = await errorOf(world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Nota de crédito' }));
    expect(failure.code).toBe('PAYMENT_PARTNER_CANCEL_REFUSED');
    expect(failure.message).toContain('Pagamento em processamento.');
    expect((await world.service.get(world.context('aprovador2'), id)).items[0]!.status).toBe('agendado');
  });

  it('o motivo do parceiro chega sem endereço, marcação, segredo nem dado pessoal; sem sobra útil, vale a frase do DZ23', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    const cancel = async (said: string) => {
      partner.cancelFailure = new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'O parceiro recusou o pedido.', said);
      return (await errorOf(world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Nota de crédito' }))).message;
    };
    const message = await cancel('Pagamento em processamento. <b>Veja</b> https://parceiro.example/x?t=1 ou fale com maria@banco.com.br, CPF 529.982.247-25, telefone 11987654321, access_token=abc123');
    expect(message).toContain('Pagamento em processamento.');
    expect(message).not.toMatch(/parceiro\.example|<b>|maria@|529\.982|987654321|abc123/u);
    expect(await cancel('<img src=x>')).toBe('O parceiro não cancelou o pagamento. Nada mudou no DZ23; o pagamento continua agendado lá.');
  });

  it('sem resposta do parceiro e sem como conferir → 502 "sem confirmação"; nada muda; tentar de novo depois funciona', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    partner.cancelFailure = new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'O parceiro não respondeu a tempo.');
    partner.lookupFailure = new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O parceiro está fora do ar.');
    expect(await errorOf(world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Nota de crédito' })))
      .toMatchObject({ code: 'PAYMENT_PARTNER_CANCEL_UNCONFIRMED', statusCode: 502 });
    expect((await world.service.get(world.context('aprovador2'), id)).items[0]!.status).toBe('agendado');
    partner.cancelFailure = null;
    partner.lookupFailure = null;
    expect((await world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Nota de crédito' })).items[0]!.status).toBe('cancelado');
  });

  it('o parceiro diz que não dá mais para cancelar, mas a consulta mostra que já está cancelado lá → o item é cancelado aqui', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    partner.cancelFailure = new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'O parceiro recusou o pedido.', 'Este pagamento não pode mais ser cancelado.');
    partner.remote.set(item.providerPaymentId!, 'falhou');
    const detail = await world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Cancelado no painel do parceiro' });
    expect(detail.items[0]).toMatchObject({ status: 'cancelado', cancelReason: 'Cancelado no painel do parceiro' });
  });

  it('motivo é obrigatório (nada vai ao parceiro); item pendente de lote só aprovado → 409 (cancele o lote)', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    expect(await codeOf(world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: '  ' }))).toBe('PAYMENT_BATCH_INPUT_INVALID');
    expect(partner.cancelCalls).toEqual([]);
    const approved = await approvedBatch(world, [10_000]);
    expect(await codeOf(world.service.cancelScheduledItem(world.context('aprovador2'), approved.id, 1, { reason: 'Nota de crédito' }))).toBe('PAYMENT_BATCH_ITEM_NOT_CANCELLABLE');
    expect(await codeOf(world.service.cancelScheduledItem(world.context('aprovador2'), approved.id, 9, { reason: 'Nota de crédito' }))).toBe('PAYMENT_BATCH_ITEM_NOT_FOUND');
    expect(partner.cancelCalls).toEqual([]);
  });

  it('item ainda não enviado de um lote já enviado (envio parou) → cancelado aqui, sem chamar o parceiro', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id } = await approvedBatch(world, [10_000, 20_000]);
    partner.failNext('PAYMENT_PROVIDER_TIMEOUT');
    const sent = await world.service.send(world.context('aprovador1'), id);
    expect(sent.detail.items.map((row) => row.status)).toEqual(['enviando', 'pendente']);
    const detail = await world.service.cancelScheduledItem(world.context('aprovador2'), id, 2, { reason: 'Pago no caixa' });
    expect(detail.items[1]).toMatchObject({ status: 'cancelado', active: false, cancelledBy: 'aprovador2', cancelReason: 'Pago no caixa' });
    expect(partner.cancelCalls).toEqual([]);
    expect(partner.calls).toHaveLength(1);
  });

  it('depois de cancelado, um aviso "pago" do parceiro para esse item não baixa: fica o alerta para conferir', async () => {
    const partner = new CancellablePartner();
    const world = await batchWorld({ partner });
    const { id, item } = await scheduled(world);
    await world.service.cancelScheduledItem(world.context('aprovador2'), id, item.line, { reason: 'Nota de crédito' });
    await world.service.apply(undefined, world.scope, { eventId: 'evt-fix16-pago', type: 'payment.executed', providerPaymentId: item.providerPaymentId!, occurredAt: '2026-12-10 09:00:00' });
    expect((await world.service.get(world.context('aprovador2'), id)).items[0]).toMatchObject({ status: 'cancelado', settlementId: null });
    expect(world.audits.map((entry) => entry.action)).toContain('payment.batch.item_paid_after_failure');
  });
});

describe('F3-FIX16 A1: rota do cancelamento do pagamento agendado', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('POST /items/:line/cancel-scheduled exige payment_batches.aprovar e motivo; devolve o lote com o item cancelado', async () => {
    expect(paymentBatchesRouteAccess.routes['POST /api/finance/payment-batches/:id/items/:line/cancel-scheduled']).toBeDefined();
    const partner = new CancellablePartner();
    const built = await buildBatchesApp({ partner });
    apps.push(built.app);
    const { id, item } = await scheduled(built);
    const url = `/api/finance/payment-batches/${id}/items/${item.line}/cancel-scheduled`;
    const call = async (actor: string, payload: object) => {
      const response = await built.app.inject({ method: 'POST', url, headers: { 'x-test-actor': actor }, payload });
      return { status: response.statusCode, body: response.json() as { data: { items: Array<{ status: string; cancelReason: string | null }> } | null; error: { code: string } | null } };
    };
    expect((await call('contador', { reason: 'Nota de crédito' })).status).toBe(403);
    expect((await call('vazio', { reason: 'Nota de crédito' })).status).toBe(403);
    expect((await call('financeiro', {})).status).toBe(400);
    expect(partner.cancelCalls).toEqual([]);
    const done = await call('financeiro', { reason: 'Nota de crédito' });
    expect(done.status).toBe(200);
    expect(done.body.data!.items[0]).toMatchObject({ status: 'cancelado', cancelReason: 'Nota de crédito' });
  });
});

/* ------------------------------------------------------------------------------------------------
 * A2: dia do pagamento no fuso da empresa
 * ---------------------------------------------------------------------------------------------- */

describe('F3-FIX16 A2: aviso de pagamento no dia da empresa (fuso dela)', () => {
  // 10/12/2026 às 23h30 em Manaus (UTC−4) = 11/12/2026 03h30 UTC = 00h30 do dia 11 em São Paulo.
  const lateNightManaus = '2026-12-11T03:30:00.000Z';

  async function paidAtNight(zone: string | null) {
    const h = await buildWebhookHarness();
    if (zone) h.setup.setBusinessTimeZone(h.scopes.a, zone);
    // Título a receber de R$ 400,00 que vence em 10/12, multa 2% e juros 1% ao mês.
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, paidAt: lateNightManaus });
    const event: PaymentWebhookEvent = { eventId: `evt_${Math.random().toString(36).slice(2)}`, type: 'charge.paid', providerChargeId: charge.providerChargeId,
      paidCents: 40_000, paidAt: lateNightManaus };
    const result = await h.service.handle('parceiro', webhookBody([event], { payment: { id: charge.providerChargeId } }), goodHeaders);
    expect(result.status).toBe('processado');
    return { h, installmentId: installmentId!, charge };
  }

  it('empresa em America/Manaus paga às 23h30 do dia do vencimento → paga em dia: sem multa e sem juros, parcela paga', async () => {
    const { h, installmentId } = await paidAtNight('America/Manaus');
    const [settlement] = await h.settlements(h.scopes.a, installmentId);
    expect(settlement).toMatchObject({ paidOn: '2026-12-10', principalCents: 40_000, fineCents: 0, interestCents: 0, totalCents: 40_000 });
    expect((await h.installment(h.scopes.a, installmentId)).status).toBe('paga');
  });

  it('o mesmo instante numa empresa em São Paulo já é dia 11 (atrasado): o fuso que vale é o da empresa', async () => {
    const { h, installmentId } = await paidAtNight(null);
    const [settlement] = await h.settlements(h.scopes.a, installmentId);
    expect(settlement!.paidOn).toBe('2026-12-11');
  });

  it('estorno no provedor às 23h30 de Manaus → pendência com o dia da empresa', async () => {
    const { h, charge } = await paidAtNight('America/Manaus');
    await h.service.handle('parceiro', webhookBody([{ eventId: 'evt_estorno_fix16', type: 'charge.refunded', providerChargeId: charge.providerChargeId, occurredAt: lateNightManaus }],
      { payment: { id: charge.providerChargeId } }), goodHeaders);
    const pending = await h.service.listUnapplied(h.scopes.a, { page: 1, pageSize: 50 });
    expect(pending.items.find((row) => row.reason === 'estorno_no_provedor')).toMatchObject({ paidOn: '2026-12-10' });
  });
});
