import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { AsaasAdapter } from '../api/src/payments/partner/index.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { buildWebhookHarness, FakeWebhookProvider, goodHeaders, webhookBody } from './helpers/payment-webhooks-fixtures.js';

import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { WebhookHarness } from './helpers/payment-webhooks-fixtures.js';

/*
 * F7-FILA-EXTERNA: a referência que o parceiro devolve no aviso (`payment.externalReference`). Ela vem de fora: só vale com a forma do id de uma cobrança do
 * DZ23, com o token da empresa dona e com a conta dela confirmando aquela cobrança. Dados SINTETICOS, nenhuma rede.
 */
const KEY = 'parceiro_asaas';
const TOKEN = 'token-de-teste-da-referencia';
const REFERENCE = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const adapterWith = (payments: object[] = [], hasMore = false) => new AsaasAdapter({ baseUrl: 'http://127.0.0.1:4640', network: 'loopback', apiKey: 'chave-de-teste', webhookToken: TOKEN,
  fetch: (async () => Response.json({ object: 'list', hasMore, totalCount: payments.length, limit: 100, offset: 0, data: payments })) as typeof fetch });

describe('a referência no contrato do parceiro', () => {
  const read = (event: string, externalReference: unknown) => adapterWith().verifyWebhook(Buffer.from(JSON.stringify({ id: 'evt_1', event, dateCreated: '2026-12-02 10:00:00',
    payment: { object: 'payment', id: 'pay_1', value: 400, paymentDate: '2026-12-02', externalReference } })), { 'asaas-access-token': TOKEN })[0] as { reference?: string };

  it.each(['PAYMENT_RECEIVED', 'PAYMENT_DELETED', 'PAYMENT_REFUNDED', 'PAYMENT_BANK_SLIP_CANCELLED'])('%s: o aviso traz a nossa referência', (event) => {
    expect(read(event, REFERENCE)).toMatchObject({ providerChargeId: 'pay_1', reference: REFERENCE });
    expect(read(event, REFERENCE.toUpperCase()).reference).toBe(REFERENCE);
  });

  it.each([undefined, null, '', 123, {}, [REFERENCE], 'pedido-42', `${REFERENCE} `, `${REFERENCE}' OR '1'='1`, `{${REFERENCE}}`, 'x'.repeat(5_000)])('fora do formato, é como se não viesse: %j', (value) => {
    expect(read('PAYMENT_RECEIVED', value)).toEqual({ eventId: 'evt_1', type: 'charge.paid', providerChargeId: 'pay_1', paidCents: 40_000, paidAt: '2026-12-02' });
  });

  it('procurar pela referência devolve todas as que ainda existem, e só as dela', async () => {
    const payment = (id: string, over: object = {}) => ({ object: 'payment', id, value: 400, status: 'PENDING', externalReference: REFERENCE, ...over });
    const found = await adapterWith([payment('pay_1'), payment('pay_2', { status: 'RECEIVED' }), payment('pay_3', { deleted: true }), payment('pay_4', { externalReference: 'outra' })]).findCharges(REFERENCE);
    expect(found.map((charge) => [charge.providerChargeId, charge.status, charge.reference])).toEqual([['pay_1', 'ativa', REFERENCE], ['pay_2', 'paga', REFERENCE]]);
  });

  it('lista cortada pelo parceiro não serve de resposta', async () => {
    await expect(adapterWith([{ object: 'payment', id: 'pay_1', value: 400, status: 'PENDING', externalReference: REFERENCE }], true).findCharges(REFERENCE)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_INVALID_RESPONSE' });
  });
});

describe('o aviso de uma cobrança que só a referência identifica', () => {
  const EXTRA = 'pay_segunda_SINTETICA';
  const paid = (reference: string | undefined, over: object = {}): PaymentWebhookEvent => ({ eventId: `evt_${randomUUID()}`, type: 'charge.paid', providerChargeId: EXTRA, paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z', ...(reference ? { reference } : {}), ...over }) as PaymentWebhookEvent;
  const send = (h: WebhookHarness, event: PaymentWebhookEvent, headers: Record<string, string> = goodHeaders) => {
    const { providerChargeId, reference } = event as { providerChargeId: string; reference?: string };
    return h.service.handle('parceiro', webhookBody([event], { payment: { id: providerChargeId, externalReference: reference } }), headers);
  };
  const charged = async (h: WebhookHarness, scope: FinanceScope, status: 'ativa' | 'falhou' | 'cancelada' | 'paga' | 'criando' = 'ativa') => {
    const [installmentId] = await h.receivable(scope, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    return { installmentId: installmentId!, charge: h.charge(scope, installmentId!, { status }) };
  };
  const remote = (h: { provider: FakeWebhookProvider }, reference: string | undefined, status: 'paga' | 'ativa' = 'paga') => {
    h.provider.remote.set(EXTRA, { providerChargeId: EXTRA, status, ...(status === 'paga' ? { paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z' } : {}), ...(reference ? { reference } : {}) });
  };
  const money = (h: WebhookHarness) => [...(h.repository as unknown as { unapplied: Map<string, Record<string, unknown>> }).unapplied.values()];
  const codes = (h: WebhookHarness) => [...h.events.events.values()].map((event) => event.errorCode);

  it.each(['ativa', 'falhou', 'cancelada', 'paga'] as const)('com a nossa cobrança %s: o pagamento da segunda fica sem título, ligado à parcela, e nada é baixado', async (status) => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await charged(h, h.scopes.a, status);
    remote(h, charge.id);
    expect((await send(h, paid(charge.id))).status).toBe('processado');
    expect(money(h)).toEqual([expect.objectContaining({ scope: h.scopes.a, chargeId: charge.id, installmentId, providerChargeId: EXTRA, amountCents: 40_000, reason: 'cobranca_encerrada', status: 'pendente' })]);
    expect(await h.settlements(h.scopes.a, installmentId)).toEqual([]);
    expect(h.repository.chargeById(charge.id)).toMatchObject({ status, providerChargeId: charge.providerChargeId });
    // O mesmo pagamento em outro aviso, e achado pela rotina: uma linha só.
    expect((await send(h, paid(charge.id))).status).toBe('duplicado');
    await h.service.receiveLeftover(h.scopes.a, { provider: KEY, chargeId: charge.id, providerChargeId: EXTRA });
    expect(money(h)).toHaveLength(1);
  });

  it('a rotina acha antes do aviso: o aviso que chega depois não repete, e o que a conta não confirma não entra', async () => {
    const h = await buildWebhookHarness();
    const { charge } = await charged(h, h.scopes.a);
    const receive = () => h.service.receiveLeftover(h.scopes.a, { provider: KEY, chargeId: charge.id, providerChargeId: EXTRA });
    remote(h, charge.id, 'ativa');
    await receive();
    remote(h, randomUUID());
    await receive();
    expect(money(h)).toEqual([]);
    remote(h, charge.id);
    await receive();
    expect((await send(h, paid(charge.id))).status).toBe('duplicado');
    expect(money(h)).toHaveLength(1);
  });

  it('cada empresa com o seu token: aviso da empresa A com a referência da B é recusado, e nada é gravado em nenhuma', async () => {
    const h = await buildWebhookHarness();
    const { charge } = await charged(h, h.scopes.b);
    const other = new FakeWebhookProvider();
    other.verifyWebhook = () => { throw new PaymentProviderError('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 400, 'Assinatura do webhook inválida.'); };
    const asked: string[] = [];
    // O token do aviso é o da A; quem confere é a conta da dona da referência.
    h.providers.forCompany = async (scope) => { asked.push(scope.companyId); return { provider: scope.companyId === h.scopes.b.companyId ? other : h.provider, release: async () => undefined }; };
    remote(h, charge.id);
    await expect(send(h, paid(charge.id))).rejects.toMatchObject({ code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID', statusCode: 400, message: 'Aviso recusado.' });
    expect(asked).toEqual([h.scopes.b.companyId]);
    expect([money(h), h.events.events.size, h.provider.getChargeCalls]).toEqual([[], 0, []]);
  });

  it.each(['não tem aquela cobrança', 'tem, sem a referência', 'tem, com outra referência'])('a conta da empresa dona %s: o aviso não liga nada', async (how) => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await charged(h, h.scopes.b);
    if (how === 'não tem aquela cobrança') h.provider.getCharge = async () => { throw new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 404, 'Não encontrada SINTETICO'); };
    else remote(h, how === 'tem, sem a referência' ? undefined : randomUUID());
    expect((await send(h, paid(charge.id))).status).toBe('ignorado');
    expect([money(h), codes(h), await h.settlements(h.scopes.b, installmentId)]).toEqual([[], ['CHARGE_REFERENCE_MISMATCH'], []]);
  });

  it('referência que não é de cobrança nenhuma, ou de cobrança de outro provedor: ignorado, sem dizer de quem é', async () => {
    const h = await buildWebhookHarness();
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const pix = h.charge(h.scopes.a, installmentId!, { provider: 'pix_bcb', kind: 'pix' });
    for (const reference of [randomUUID(), pix.id, undefined]) {
      remote(h, reference);
      expect((await send(h, paid(reference))).status).toBe('ignorado');
    }
    expect(codes(h)).toEqual(['CHARGE_UNKNOWN', 'CHARGE_UNKNOWN', 'CHARGE_UNKNOWN']);
    expect(money(h)).toEqual([]);
  });

  it.each(['ativa', 'falhou', 'paga'] as const)('pagamento da segunda ainda não confirmado, com a nossa %s: a rotina pergunta por ela, e não pela que está gravada', async (status) => {
    let clock = new Date('2026-12-03T15:00:00.000Z');
    const h = await buildWebhookHarness({ now: () => clock });
    const { installmentId, charge } = await charged(h, h.scopes.a, status);
    remote(h, charge.id, 'ativa');
    expect((await send(h, paid(charge.id))).status).toBe('ignorado');
    remote(h, charge.id);
    h.provider.getChargeCalls.length = 0;
    clock = new Date(clock.getTime() + 6 * 60_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 1, settled: 1, failed: 0 });
    expect(h.provider.getChargeCalls).toEqual([EXTRA]);
    expect(money(h)).toEqual([expect.objectContaining({ chargeId: charge.id, providerChargeId: EXTRA })]);
    expect(await h.settlements(h.scopes.a, installmentId)).toEqual([]);
    expect(h.repository.chargeById(charge.id)).toMatchObject({ status });
  });

  it('a nossa ainda está sendo gerada: o aviso espera o provedor repetir, porque aquele id pode ser o dela', async () => {
    const h = await buildWebhookHarness();
    const { installmentId, charge } = await charged(h, h.scopes.a, 'criando');
    remote(h, charge.id);
    await expect(send(h, paid(charge.id))).rejects.toMatchObject({ code: 'PAYMENT_WEBHOOK_CHARGE_CONFLICT' });
    expect([money(h), await h.settlements(h.scopes.a, installmentId)]).toEqual([[], []]);
  });

  it('cancelada ou vencida no provedor: a cobrança que vale continua ativa', async () => {
    const h = await buildWebhookHarness();
    const { charge } = await charged(h, h.scopes.a);
    for (const type of ['charge.cancelled', 'charge.expired'] as const) {
      expect((await send(h, { eventId: `evt_${type}`, type, providerChargeId: EXTRA, occurredAt: '2026-12-03T14:00:00.000Z', reference: charge.id } as PaymentWebhookEvent)).status).toBe('ignorado');
    }
    expect(h.repository.chargeById(charge.id)).toMatchObject({ status: 'ativa' });
  });

  it('estorno da segunda: só do dinheiro que entrou aqui, pelo valor que entrou', async () => {
    const h = await buildWebhookHarness();
    const { charge } = await charged(h, h.scopes.a);
    const refund = (): PaymentWebhookEvent => ({ eventId: `evt_${randomUUID()}`, type: 'charge.refunded', providerChargeId: EXTRA, occurredAt: '2026-12-04T14:00:00.000Z', reference: charge.id }) as PaymentWebhookEvent;
    expect((await send(h, refund())).status).toBe('ignorado');
    expect(money(h)).toEqual([]);
    h.provider.remote.set(EXTRA, { providerChargeId: EXTRA, status: 'paga', paidCents: 41_234, paidAt: '2026-12-03T14:00:00.000Z', reference: charge.id });
    await send(h, paid(charge.id, { paidCents: 41_234 }));
    expect((await send(h, refund())).status).toBe('processado');
    expect(money(h).map((row) => [row.reason, row.providerChargeId, row.amountCents])).toEqual([['cobranca_encerrada', EXTRA, 41_234], ['estorno_no_provedor', EXTRA, 41_234]]);
    expect(h.repository.chargeById(charge.id)).toMatchObject({ status: 'ativa' });
  });
});
