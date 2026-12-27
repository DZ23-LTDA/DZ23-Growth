import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel } from '../shared/src/boleto.js';
import { DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import { isValidBrCode } from '../shared/src/pix.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import {
  ASAAS_DEFAULT_BASE_URL,
  ASAAS_TIMEOUT_MS,
  AsaasAdapter,
  createPartnerPaymentProvider,
  partnerIntegrationStatus,
  SimulatorDdaSource,
} from '../api/src/payments/partner/index.js';
import { startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { cnpjEndingWith, cpfEndingWith } from './helpers/credit-documents.js';

import type { ChargePayer, CreateChargeInput } from '../api/src/payments/payment-provider.port.js';

/*
 * F3-E3: teste de CONTRATO do parceiro regulado (K1: Asaas, API v3). O adaptador REAL
 * (asaas.adapter.ts) roda contra o simulador local, que responde nos mesmos caminhos, cabeçalhos e
 * formato da referência pública https://docs.asaas.com (OpenAPI 3.0.0 das páginas lidas em
 * 2026-12-02; cópia em evidencias/F03/E3/doc-asaas). Webhook do Asaas: token fixo no cabeçalho
 * `asaas-access-token` (não é HMAC) — comparado em tempo constante; a baixa vem da reconsulta
 * GET /v3/payments/{id} (regra da K1). Dados SINTÉTICOS. Nenhum teste chama a rede real; o sandbox
 * real só roda com PARTNER_SANDBOX_URL.
 */
const API_KEY = 'chave-teste-e3';
const WEBHOOK_TOKEN = 'token-webhook-teste-e3';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const payer = (document: { kind: 'cpf' | 'cnpj'; value: string } | null = { kind: 'cnpj', value: cnpjEndingWith(7) }): ChargePayer => ({
  name: 'Cliente Sintético Ltda',
  document,
  email: 'financeiro@cliente-sintetico.test',
  phone: '+5511988887777',
  address: { street: 'Rua Exemplo', number: '100', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001-000' },
});

const charge = (overrides: Partial<CreateChargeInput> = {}): CreateChargeInput => ({
  chargeId: uuid(1),
  kind: 'boleto_pix',
  amountCents: 40_027,
  dueDate: '2027-03-10',
  payer: payer(),
  description: 'Parcela 1/3 — contrato sintético',
  terms: DEFAULT_CHARGE_TERMS,
  ...overrides,
});

async function errorOf(promise: Promise<unknown> | (() => unknown)): Promise<PaymentProviderError> {
  try {
    if (typeof promise === 'function') promise();
    else await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PaymentProviderError);
    return error as PaymentProviderError;
  }
  throw new Error('esperava PaymentProviderError');
}

it('o simulador, como o parceiro, não repete o id de cobrança de outra execução', async () => {
  const ids = new Set<string>();
  for (let run = 0; run < 3; run += 1) {
    const other = await startPartnerSimulator();
    try {
      const provider = createPartnerPaymentProvider({ PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: other.url }, undefined, 'boleto')!;
      ids.add((await provider.createCharge(charge())).providerChargeId);
    } finally {
      await other.close();
    }
  }
  expect(ids.size).toBe(3);
});

describe('contrato do parceiro (Asaas v3) contra o simulador local', () => {
  let simulator: PartnerSimulator;

  beforeAll(async () => {
    simulator = await startPartnerSimulator({ apiKey: API_KEY, webhookToken: WEBHOOK_TOKEN, slowDelayMs: 1_000 });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const adapter = (options: { timeoutMs?: number; apiKey?: string; withDda?: boolean } = {}) => new AsaasAdapter({
    baseUrl: simulator.url,
    network: 'loopback',
    apiKey: options.apiKey ?? API_KEY,
    webhookToken: WEBHOOK_TOKEN,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.withDda ? { dda: new SimulatorDdaSource({ baseUrl: simulator.url, apiKey: options.apiKey ?? API_KEY }) } : {}),
  });

  describe('boleto híbrido (boleto + Pix)', () => {
    it('cria com linha digitável válida (valor e vencimento embutidos iguais ao pedido) e BR Code válido', async () => {
      const before = simulator.requests.length;
      const created = await adapter().createCharge(charge({ chargeId: uuid(101) }));

      expect(created.status).toBe('ativa');
      expect(created.providerChargeId).toMatch(/^pay_/u);
      expect(isValidLinhaDigitavel(created.linhaDigitavel!)).toBe(true);
      expect(boletoAmountCents(created.linhaDigitavel!)).toBe(40_027);
      expect(boletoDueDate(created.linhaDigitavel!, '2027-03-10')).toBe('2027-03-10');
      expect(created.barcode).toMatch(/^\d{44}$/u);
      expect(isValidBrCode(created.pixCopiaECola!)).toBe(true);

      const calls = simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`);
      expect(calls).toEqual([
        'GET /v3/payments',
        'GET /v3/customers',
        'POST /v3/customers',
        'POST /v3/payments',
        `GET /v3/payments/${created.providerChargeId}/identificationField`,
        `GET /v3/payments/${created.providerChargeId}/pixQrCode`,
      ]);
      for (const request of simulator.requests.slice(before)) {
        expect(request.headers.access_token).toBe(API_KEY);
        expect(request.headers['user-agent']).toMatch(/^DZ23/u);
      }
      const lookup = simulator.requests[before]!;
      expect(lookup.query.externalReference).toBe(uuid(101));

      const customer = simulator.requests[before + 2]!.body as Record<string, unknown>;
      expect(customer).toMatchObject({
        name: 'Cliente Sintético Ltda',
        cpfCnpj: cnpjEndingWith(7),
        email: 'financeiro@cliente-sintetico.test',
        address: 'Rua Exemplo',
        addressNumber: '100',
        province: 'Centro',
        postalCode: '01001000',
        // A régua do DZ23 é quem avisa o cliente: o parceiro não manda lembrete próprio.
        notificationDisabled: true,
      });

      const body = simulator.requests[before + 3]!.body as Record<string, unknown>;
      expect(body).toMatchObject({
        billingType: 'BOLETO',
        value: 400.27,
        dueDate: '2027-03-10',
        externalReference: uuid(101),
        description: 'Parcela 1/3 — contrato sintético',
        // ChargeTerms → corpo: multa 200 bp = 2 %, juros 100 bp/mês = 1 % ao mês.
        fine: { value: 2, type: 'PERCENTAGE' },
        interest: { value: 1 },
      });
      expect(body).not.toHaveProperty('discount');
      expect(typeof body.customer).toBe('string');
    });

    it.each(['erro', 'vazio'] as const)('boleto híbrido sem QR Pix (%s) → aceita como boleto puro, sem copia e cola, sem falhar depois de criado', async (mode) => {
      const chargeId = uuid(mode === 'erro' ? 111 : 112);
      simulator.failNextPixQrCode(mode);
      const created = await adapter().createCharge(charge({ chargeId }));
      expect(created.status).toBe('ativa');
      expect(isValidLinhaDigitavel(created.linhaDigitavel!)).toBe(true);
      expect(created.pixCopiaECola).toBeUndefined();
      // Nova tentativa acha a mesma cobrança (nada duplicado) e agora com o QR.
      const again = await adapter().createCharge(charge({ chargeId }));
      expect(again.providerChargeId).toBe(created.providerChargeId);
      expect(isValidBrCode(again.pixCopiaECola!)).toBe(true);
    });

    it('cobrança Pix pura sem QR continua recusada (sem QR não há como pagar)', async () => {
      simulator.failNextPixQrCode('vazio');
      const error = await errorOf(adapter().createCharge(charge({ chargeId: uuid(113), kind: 'pix', dueDate: null })));
      expect(error.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
    });

    it('a mesma chargeId duas vezes → uma cobrança só no parceiro (consulta por externalReference)', async () => {
      const first = await adapter().createCharge(charge({ chargeId: uuid(102) }));
      const before = simulator.requests.length;
      const second = await adapter().createCharge(charge({ chargeId: uuid(102) }));
      expect(second.providerChargeId).toBe(first.providerChargeId);
      expect(second.linhaDigitavel).toBe(first.linhaDigitavel);
      const posts = simulator.requests.slice(before).filter((request) => request.method === 'POST');
      expect(posts).toEqual([]);
    });

    it('chargeId já usada com OUTRO valor → PAYMENT_PROVIDER_REJECTED, sem criar outra', async () => {
      await adapter().createCharge(charge({ chargeId: uuid(103) }));
      const before = simulator.requests.length;
      const error = await errorOf(adapter().createCharge(charge({ chargeId: uuid(103), amountCents: 99_999 })));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.requests.slice(before).filter((request) => request.method === 'POST')).toEqual([]);
    });

    it('mesmo pagador em outra cobrança → reaproveita o cliente do parceiro pelo CPF/CNPJ', async () => {
      const document = { kind: 'cpf' as const, value: cpfEndingWith(3) };
      await adapter().createCharge(charge({ chargeId: uuid(104), payer: payer(document) }));
      const before = simulator.requests.length;
      await adapter().createCharge(charge({ chargeId: uuid(105), payer: payer(document) }));
      const calls = simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`);
      expect(calls).not.toContain('POST /v3/customers');
      const search = simulator.requests.slice(before).find((request) => request.path === '/v3/customers')!;
      expect(search.query.cpfCnpj).toBe(document.value);
    });

    it('desconto até 5 dias antes do vencimento → discount FIXED com dueDateLimitDays 5', async () => {
      const before = simulator.requests.length;
      await adapter().createCharge(charge({
        chargeId: uuid(106),
        terms: { ...DEFAULT_CHARGE_TERMS, discountCents: 1_000, discountUntil: '2027-03-05' },
      }));
      const post = simulator.requests.slice(before).find((request) => request.method === 'POST' && request.path === '/v3/payments')!;
      expect((post.body as Record<string, unknown>).discount).toEqual({ value: 10, dueDateLimitDays: 5, type: 'FIXED' });
    });

    it('sem multa nem juros → manda 0 explícito (não herda a configuração global da conta no parceiro)', async () => {
      const before = simulator.requests.length;
      await adapter().createCharge(charge({ chargeId: uuid(107), terms: { ...DEFAULT_CHARGE_TERMS, fineBp: 0, interestMonthlyBp: 0 } }));
      const post = simulator.requests.slice(before).find((request) => request.method === 'POST' && request.path === '/v3/payments')!;
      expect(post.body).toMatchObject({ fine: { value: 0, type: 'PERCENTAGE' }, interest: { value: 0 } });
    });

    it('Pix (cobrança Pix do parceiro) → billingType PIX, só o copia e cola', async () => {
      const created = await adapter().createCharge(charge({ chargeId: uuid(108), kind: 'pix', dueDate: '2027-03-10' }));
      expect(isValidBrCode(created.pixCopiaECola!)).toBe(true);
      expect(created.linhaDigitavel).toBeUndefined();
      const post = simulator.requests.find((request) => request.method === 'POST' && request.path === '/v3/payments' && (request.body as Record<string, unknown>).externalReference === uuid(108))!;
      expect((post.body as Record<string, unknown>).billingType).toBe('PIX');
    });

    it('o que o contrato do parceiro não expressa é recusado ANTES de chamar a rede', async () => {
      const before = simulator.requests.length;
      // Carência da multa: o Asaas não tem campo para isso (só multa após o vencimento).
      expect((await errorOf(adapter().createCharge(charge({ chargeId: uuid(109), terms: { ...DEFAULT_CHARGE_TERMS, graceDays: 3 } })))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      // Desconto depois do vencimento: o parceiro só conta dias ANTES do vencimento.
      expect((await errorOf(adapter().createCharge(charge({ chargeId: uuid(110), terms: { ...DEFAULT_CHARGE_TERMS, discountCents: 100, discountUntil: '2027-03-11' } })))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      // Pagador sem CPF/CNPJ: o Asaas exige cpfCnpj no cliente.
      expect((await errorOf(adapter().createCharge(charge({ chargeId: uuid(111), payer: payer(null) })))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      // Boleto sem vencimento e tipo que o parceiro não atende por aqui (cartão é Stripe, E4).
      expect((await errorOf(adapter().createCharge(charge({ chargeId: uuid(112), dueDate: null })))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect((await errorOf(adapter().createCharge(charge({ chargeId: uuid(113), kind: 'cartao_link' })))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect((await errorOf(adapter().createCharge(charge({ chargeId: uuid(114), amountCents: 0 })))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.requests.length).toBe(before);
    });

    it('cancelar → DELETE /v3/payments/{id}; a consulta passa a dizer cancelada', async () => {
      const created = await adapter().createCharge(charge({ chargeId: uuid(115) }));
      const before = simulator.requests.length;
      await adapter().cancelCharge(created.providerChargeId);
      expect(simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([`DELETE /v3/payments/${created.providerChargeId}`]);
      expect((await adapter().getCharge(created.providerChargeId)).status).toBe('cancelada');
    });

    it('procura pela nossa referência, sem criar: acha, diz que não existe, e a recusa nunca vira "não existe"', async () => {
      const created = await adapter().createCharge(charge({ chargeId: uuid(116) }));
      const before = simulator.requests.length;
      expect(await adapter().findCharge(uuid(116))).toMatchObject({ providerChargeId: created.providerChargeId, status: 'ativa', amountCents: 40_027 });
      expect(await adapter().findCharge(uuid(117))).toBeNull();
      expect(simulator.requests.slice(before).every((request) => request.method === 'GET')).toBe(true);
      expect((await errorOf(adapter({ apiKey: 'outra-chave' }).findCharge(uuid(116)))).code).toBe('PAYMENT_PROVIDER_AUTH');
    });
  });

  describe('webhook (token fixo asaas-access-token) e reconsulta', () => {
    it('pagar no simulador → evento PAYMENT_RECEIVED com o token; verifyWebhook devolve charge.paid; a consulta confirma paga', async () => {
      const created = await adapter().createCharge(charge({ chargeId: uuid(201) }));
      const delivery = await simulator.payBoleto(created.providerChargeId);
      expect(delivery.headers['asaas-access-token']).toBe(WEBHOOK_TOKEN);

      const events = adapter().verifyWebhook(Buffer.from(delivery.body), delivery.headers);
      expect(events).toEqual([{
        eventId: expect.stringMatching(/^evt_/u),
        type: 'charge.paid',
        providerChargeId: created.providerChargeId,
        reference: uuid(201),
        paidCents: 40_027,
        paidAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u),
      }]);

      // A verdade vem da consulta (K1): GET /v3/payments/{id}.
      const before = simulator.requests.length;
      const fresh = await adapter().getCharge(created.providerChargeId);
      expect(simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([`GET /v3/payments/${created.providerChargeId}`]);
      expect(fresh).toMatchObject({ providerChargeId: created.providerChargeId, status: 'paga', paidCents: 40_027 });
    });

    it('token trocado, ausente ou de outro tamanho → PAYMENT_WEBHOOK_SIGNATURE_INVALID (400), sem detalhe', async () => {
      const created = await adapter().createCharge(charge({ chargeId: uuid(202) }));
      const delivery = await simulator.payBoleto(created.providerChargeId);
      const body = Buffer.from(delivery.body);
      for (const headers of [
        { ...delivery.headers, 'asaas-access-token': 'token-webhook-teste-e4' },
        { ...delivery.headers, 'asaas-access-token': undefined },
        { ...delivery.headers, 'asaas-access-token': 'x' },
        { ...delivery.headers, 'asaas-access-token': `${WEBHOOK_TOKEN} ` },
      ]) {
        const error = await errorOf(() => adapter().verifyWebhook(body, headers));
        expect(error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
        expect(error.statusCode).toBe(400);
        expect(error.message).not.toContain(WEBHOOK_TOKEN);
      }
    });

    it('sem token configurado no DZ23 → recusa tudo (falha fechada)', async () => {
      const unconfigured = new AsaasAdapter({ baseUrl: simulator.url, network: 'loopback', apiKey: API_KEY, webhookToken: '' });
      const error = await errorOf(() => unconfigured.verifyWebhook(Buffer.from('{}'), { 'asaas-access-token': '' }));
      expect(error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
    });

    it('evento antigo (6 minutos ou mais) continua aceito: o Asaas reentrega e não manda carimbo; repetição é barrada pelo eventId e a baixa pela reconsulta', () => {
      const sixMinutesAgo = '2026-12-02 10:00:00';
      const body = Buffer.from(JSON.stringify({ id: 'evt_antigo&1', event: 'PAYMENT_RECEIVED', dateCreated: sixMinutesAgo, payment: { object: 'payment', id: 'pay_antigo', value: 10, status: 'RECEIVED', paymentDate: '2026-12-02', clientPaymentDate: '2026-12-02' } }));
      const events = adapter().verifyWebhook(body, { 'asaas-access-token': WEBHOOK_TOKEN });
      expect(events).toEqual([{ eventId: 'evt_antigo&1', type: 'charge.paid', providerChargeId: 'pay_antigo', paidCents: 1_000, paidAt: '2026-12-02' }]);
    });

    it.each([
      ['PAYMENT_CONFIRMED', []], // saldo ainda não disponível (e Pix de PF pode voltar): não dá baixa
      ['PAYMENT_OVERDUE', []], // vencida continua pagável
      ['PAYMENT_CREATED', []],
      ['PAYMENT_DELETED', [{ eventId: 'evt_x', type: 'charge.cancelled', providerChargeId: 'pay_x', occurredAt: '2026-12-02 10:00:00' }]],
      ['PAYMENT_REFUNDED', [{ eventId: 'evt_x', type: 'charge.refunded', providerChargeId: 'pay_x', occurredAt: '2026-12-02 10:00:00' }]],
      ['PAYMENT_BANK_SLIP_CANCELLED', [{ eventId: 'evt_x', type: 'charge.expired', providerChargeId: 'pay_x', occurredAt: '2026-12-02 10:00:00' }]],
    ])('evento de cobrança %s → %j', (event, expected) => {
      const body = Buffer.from(JSON.stringify({ id: 'evt_x', event, dateCreated: '2026-12-02 10:00:00', payment: { object: 'payment', id: 'pay_x', value: 10, status: 'PENDING' } }));
      expect(adapter().verifyWebhook(body, { 'asaas-access-token': WEBHOOK_TOKEN })).toEqual(expected);
    });

    it('corpo que não é JSON do contrato (token certo) → PAYMENT_PROVIDER_INVALID_RESPONSE', async () => {
      for (const raw of ['não é json', JSON.stringify({ event: 'PAYMENT_RECEIVED' }), JSON.stringify({ id: 'evt_1', event: 'PAYMENT_RECEIVED', payment: { id: 'pay_1', value: 'dez' } })]) {
        const error = await errorOf(() => adapter().verifyWebhook(Buffer.from(raw), { 'asaas-access-token': WEBHOOK_TOKEN }));
        expect(error.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
      }
    });

    it('corpo acima de 256 KB → recusado sem ler', async () => {
      const error = await errorOf(() => adapter().verifyWebhook(Buffer.alloc(256 * 1024 + 1, 32), { 'asaas-access-token': WEBHOOK_TOKEN }));
      expect(error.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
    });
  });

  describe('pagamento de boleto (Pague Contas) e Pix enviado (transferência)', () => {
    it('payBoleto com a mesma paymentId duas vezes → um pagamento só (externalReference = paymentId)', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 12_345, dueDate: '2027-04-10' });
      const input = { paymentId: uuid(301), linhaDigitavel: linha, amountCents: 12_345, scheduledFor: '2027-04-09', description: 'Fornecedor sintético' };
      const first = await adapter().payBoleto(input);
      const second = await adapter().payBoleto(input);
      expect(first.status).toBe('agendado');
      expect(second.providerPaymentId).toBe(first.providerPaymentId);
      expect(first.providerPaymentId).toMatch(/^bill:/u);
      const posts = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/bill');
      const mine = posts.filter((request) => (request.body as Record<string, unknown>).externalReference === uuid(301));
      expect(mine).toHaveLength(1);
      expect(mine[0]!.body).toEqual({ identificationField: linha, scheduleDate: '2027-04-09', description: 'Fornecedor sintético', externalReference: uuid(301) });
    });

    it('executar no simulador → BILL_PAID → payment.executed; falhar → BILL_FAILED → payment.failed com o motivo', async () => {
      const ok = await adapter().payBoleto({ paymentId: uuid(302), linhaDigitavel: simulator.sampleLinhaDigitavel({ amountCents: 5_000, dueDate: '2027-04-10' }), amountCents: 5_000, scheduledFor: '2027-04-10', description: 'Conta de luz sintética' });
      const executed = await simulator.executePayment(ok.providerPaymentId.slice('bill:'.length));
      expect(adapter().verifyWebhook(Buffer.from(executed.body), executed.headers)).toEqual([{ eventId: expect.stringMatching(/^evt_/u), type: 'payment.executed', providerPaymentId: ok.providerPaymentId, occurredAt: expect.any(String) }]);

      const bad = await adapter().payBoleto({ paymentId: uuid(303), linhaDigitavel: simulator.sampleLinhaDigitavel({ amountCents: 6_000, dueDate: '2027-04-10' }), amountCents: 6_000, scheduledFor: '2027-04-10', description: 'Aluguel sintético' });
      const failed = await simulator.failPayment(bad.providerPaymentId.slice('bill:'.length));
      expect(adapter().verifyWebhook(Buffer.from(failed.body), failed.headers)).toEqual([{ eventId: expect.stringMatching(/^evt_/u), type: 'payment.failed', providerPaymentId: bad.providerPaymentId, occurredAt: expect.any(String), failureReason: 'Saldo insuficiente (simulador)' }]);
    });

    it('linha digitável inválida ou valor embutido diferente do aprovado → recusado sem chamar a rede', async () => {
      const before = simulator.requests.length;
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 7_000, dueDate: '2027-04-10' });
      const broken = `${linha.slice(0, 46)}${(Number(linha[46]) + 1) % 10}`;
      expect((await errorOf(adapter().payBoleto({ paymentId: uuid(304), linhaDigitavel: broken, amountCents: 7_000, scheduledFor: '2027-04-10', description: 'x' }))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect((await errorOf(adapter().payBoleto({ paymentId: uuid(305), linhaDigitavel: linha, amountCents: 7_001, scheduledFor: '2027-04-10', description: 'x' }))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.requests.length).toBe(before);
    });

    it('o parceiro devolve valor diferente do aprovado (juros do banco emissor) → cancela o pagamento e recusa', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 8_000, dueDate: '2027-04-10' });
      simulator.addBillSurchargeCents(150);
      const before = simulator.requests.length;
      const error = await errorOf(adapter().payBoleto({ paymentId: uuid(306), linhaDigitavel: linha, amountCents: 8_000, scheduledFor: '2027-04-10', description: 'Boleto vencido sintético' }));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      const calls = simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`);
      expect(calls.at(-1)).toMatch(/^POST \/v3\/bill\/[^/]+\/cancel$/u);
      expect(simulator.billByReference(uuid(306))?.status).toBe('CANCELLED');
    });

    it('valor acima do aprovado e o cancelamento cai por rede → PAYMENT_CANCEL_UNCONFIRMED (502), nunca "cancelado" nem "agendado"', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 8_100, dueDate: '2027-04-10' });
      simulator.addBillSurchargeCents(200);
      simulator.dropNextCancel();
      const error = await errorOf(adapter().payBoleto({ paymentId: uuid(312), linhaDigitavel: linha, amountCents: 8_100, scheduledFor: '2027-04-10', description: 'Boleto vencido sintético' }));
      expect(error.code).toBe('PAYMENT_CANCEL_UNCONFIRMED');
      expect(error.statusCode).toBe(502);
      expect(error.message).not.toMatch(/foi cancelado/u);
      // O parceiro continua com o pagamento agendado acima do aprovado: é isso que precisa de humano.
      expect(simulator.billByReference(uuid(312))?.status).toBe('PENDING');
    });

    it('nova tentativa com o mesmo paymentId acha o pagamento acima do aprovado → cancela e recusa (não devolve "agendado")', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 8_200, dueDate: '2027-04-10' });
      const input = { paymentId: uuid(313), linhaDigitavel: linha, amountCents: 8_200, scheduledFor: '2027-04-10', description: 'Boleto vencido sintético' };
      simulator.addBillSurchargeCents(300);
      simulator.dropNextCancel();
      expect((await errorOf(adapter().payBoleto(input))).code).toBe('PAYMENT_CANCEL_UNCONFIRMED');

      // Segunda tentativa: o cancelamento cai de novo → continua inconclusivo.
      simulator.dropNextCancel();
      expect((await errorOf(adapter().payBoleto(input))).code).toBe('PAYMENT_CANCEL_UNCONFIRMED');
      expect(simulator.billByReference(uuid(313))?.status).toBe('PENDING');

      // Terceira: o cancelamento passa → recusa (valor diferente), o pagamento fica cancelado e nada novo é criado.
      const before = simulator.requests.length;
      const refused = await errorOf(adapter().payBoleto(input));
      expect(refused.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.billByReference(uuid(313))?.status).toBe('CANCELLED');
      expect(simulator.requests.slice(before).some((request) => request.method === 'POST' && request.path === '/v3/bill')).toBe(false);

      // Quarta: o cancelado não trava a nova tentativa → cria outro pagamento (aqui sem acréscimo: agendado).
      const fourth = await adapter().payBoleto(input);
      expect(fourth.status).toBe('agendado');
      expect(simulator.billByReference(uuid(313))?.status).toBe('PENDING');
      expect(`bill:${simulator.billByReference(uuid(313))?.id as string}`).toBe(fourth.providerPaymentId);
    });

    it('pagamento cancelado no parceiro não trava a nova tentativa (boleto e Pix): cria outro, nunca devolve o cancelado', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 8_600, dueDate: '2027-04-10' });
      const input = { paymentId: uuid(317), linhaDigitavel: linha, amountCents: 8_600, scheduledFor: '2027-04-10', description: 'x' };
      const first = await adapter().payBoleto(input);
      await adapter().cancelPayment(first.providerPaymentId);
      const retry = await adapter().payBoleto(input);
      expect(retry.status).toBe('agendado');
      expect(retry.providerPaymentId).not.toBe(first.providerPaymentId);

      const pix = { paymentId: uuid(318), pixKey: 'fornecedor@exemplo.test', amountCents: 700, scheduledFor: '2027-04-10', description: 'x' };
      const sent = await adapter().payPix(pix);
      await adapter().cancelPayment(sent.providerPaymentId);
      const again = await adapter().payPix(pix);
      expect(again.status).toBe('agendado');
      expect(again.providerPaymentId).not.toBe(sent.providerPaymentId);
    });

    it('nova tentativa com o mesmo paymentId e OUTRA linha digitável (mesmo valor) → cancela o pagamento existente e recusa', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 8_300, dueDate: '2027-04-10' });
      const other = simulator.sampleLinhaDigitavel({ amountCents: 8_300, dueDate: '2027-04-11' });
      expect(other).not.toBe(linha);
      const first = await adapter().payBoleto({ paymentId: uuid(314), linhaDigitavel: linha, amountCents: 8_300, scheduledFor: '2027-04-10', description: 'x' });
      expect(first.status).toBe('agendado');
      const error = await errorOf(adapter().payBoleto({ paymentId: uuid(314), linhaDigitavel: other, amountCents: 8_300, scheduledFor: '2027-04-10', description: 'x' }));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.billByReference(uuid(314))?.status).toBe('CANCELLED');
    });

    it('nova tentativa com o mesmo paymentId e OUTRO valor aprovado → cancela e recusa', async () => {
      const linha = simulator.sampleLinhaDigitavel({ amountCents: 8_400, dueDate: '2027-04-10' });
      await adapter().payBoleto({ paymentId: uuid(315), linhaDigitavel: linha, amountCents: 8_400, scheduledFor: '2027-04-10', description: 'x' });
      // Boleto sem valor embutido não existe no simulador; a divergência aqui é do valor aprovado contra o registrado.
      const error = await errorOf(adapter().payBoleto({ paymentId: uuid(315), linhaDigitavel: simulator.sampleLinhaDigitavel({ amountCents: 8_500, dueDate: '2027-04-10' }), amountCents: 8_500, scheduledFor: '2027-04-10', description: 'x' }));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.billByReference(uuid(315))?.status).toBe('CANCELLED');
    });

    it('Pix enviado: transferência existente com outro valor → cancela e recusa; cancelamento que cai → PAYMENT_CANCEL_UNCONFIRMED', async () => {
      const base = { pixKey: 'fornecedor@exemplo.test', scheduledFor: '2027-04-10', description: 'Pix sintético' };
      await adapter().payPix({ ...base, paymentId: uuid(316), amountCents: 1_000 });
      simulator.dropNextCancel();
      expect((await errorOf(adapter().payPix({ ...base, paymentId: uuid(316), amountCents: 1_001 }))).code).toBe('PAYMENT_CANCEL_UNCONFIRMED');
      expect(simulator.transferByReference(uuid(316))?.status).toBe('PENDING');
      expect((await errorOf(adapter().payPix({ ...base, paymentId: uuid(316), amountCents: 1_001 }))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.transferByReference(uuid(316))?.status).toBe('CANCELLED');
    });

    it('payPix com a mesma paymentId duas vezes → uma transferência só; chave e tipo no formato do contrato', async () => {
      const input = { paymentId: uuid(307), pixKey: 'Fornecedor@Exemplo.test', amountCents: 2_550, scheduledFor: '2027-04-10', description: 'Pix sintético' };
      const first = await adapter().payPix(input);
      const second = await adapter().payPix(input);
      expect(second.providerPaymentId).toBe(first.providerPaymentId);
      expect(first.providerPaymentId).toMatch(/^transfer:/u);
      const mine = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/transfers' && (request.body as Record<string, unknown>).externalReference === uuid(307));
      expect(mine).toHaveLength(1);
      expect(mine[0]!.body).toEqual({ value: 25.5, operationType: 'PIX', pixAddressKey: 'fornecedor@exemplo.test', pixAddressKeyType: 'EMAIL', description: 'Pix sintético', scheduleDate: '2027-04-10', externalReference: uuid(307) });

      const failed = await simulator.failPayment(first.providerPaymentId.slice('transfer:'.length));
      expect(adapter().verifyWebhook(Buffer.from(failed.body), failed.headers)).toEqual([{ eventId: expect.stringMatching(/^evt_/u), type: 'payment.failed', providerPaymentId: first.providerPaymentId, occurredAt: expect.any(String), failureReason: 'Saldo insuficiente (simulador)' }]);
    });

    it.each([
      [uuid(3081), '12345678909', 'CPF'],
      [uuid(3082), cnpjEndingWith(1), 'CNPJ'],
      [uuid(3083), '123e4567-e89b-42d3-a456-426614174000', 'EVP'],
    ])('pagamento %s: chave Pix %s → pixAddressKeyType %s', async (paymentId, key, kind) => {
      const before = simulator.requests.length;
      await adapter().payPix({ paymentId, pixKey: key, amountCents: 100, scheduledFor: '2027-04-10', description: 'Pix sintético' });
      const post = simulator.requests.slice(before).find((request) => request.method === 'POST')!;
      expect((post.body as Record<string, unknown>).pixAddressKeyType).toBe(kind);
    });

    it('chave Pix inválida → recusado sem chamar a rede', async () => {
      const before = simulator.requests.length;
      expect((await errorOf(adapter().payPix({ paymentId: uuid(309), pixKey: 'não é chave', amountCents: 100, scheduledFor: '2027-04-10', description: 'x' }))).code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.requests.length).toBe(before);
    });

    it('cancelPayment escolhe o recurso pelo prefixo: bill → POST /v3/bill/{id}/cancel; transfer → DELETE /v3/transfers/{id}/cancel', async () => {
      const bill = await adapter().payBoleto({ paymentId: uuid(310), linhaDigitavel: simulator.sampleLinhaDigitavel({ amountCents: 900, dueDate: '2027-04-10' }), amountCents: 900, scheduledFor: '2027-04-10', description: 'x' });
      const transfer = await adapter().payPix({ paymentId: uuid(311), pixKey: 'fornecedor@exemplo.test', amountCents: 900, scheduledFor: '2027-04-10', description: 'x' });
      const before = simulator.requests.length;
      await adapter().cancelPayment(bill.providerPaymentId);
      await adapter().cancelPayment(transfer.providerPaymentId);
      expect(simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([
        `POST /v3/bill/${bill.providerPaymentId.slice(5)}/cancel`,
        `DELETE /v3/transfers/${transfer.providerPaymentId.slice(9)}/cancel`,
      ]);
      expect((await errorOf(adapter().cancelPayment('outro:123'))).code).toBe('PAYMENT_PROVIDER_REJECTED');
    });

    it('lote 21 (DeepSeek MÉDIO): resposta 2xx sem status CANCELLED não é cancelamento — recusa como não confirmado', async () => {
      const bill = await adapter().payBoleto({ paymentId: uuid(330), linhaDigitavel: simulator.sampleLinhaDigitavel({ amountCents: 950, dueDate: '2027-04-10' }), amountCents: 950, scheduledFor: '2027-04-10', description: 'x' });
      simulator.ignoreNextCancel();
      expect((await errorOf(adapter().cancelPayment(bill.providerPaymentId))).code).toBe('PAYMENT_CANCEL_UNCONFIRMED');
      expect(simulator.billByReference(uuid(330))?.status).not.toBe('CANCELLED');
      const transfer = await adapter().payPix({ paymentId: uuid(331), pixKey: 'fornecedor@exemplo.test', amountCents: 950, scheduledFor: '2027-04-10', description: 'x' });
      simulator.ignoreNextCancel();
      expect((await errorOf(adapter().cancelPayment(transfer.providerPaymentId))).code).toBe('PAYMENT_CANCEL_UNCONFIRMED');
      expect(simulator.transferByReference(uuid(331))?.status).toBe('PENDING');
    });
  });

  describe('DDA', () => {
    it('lista os boletos sintéticos do simulador (o Asaas não tem DDA na API; no modo simulador a fonte é o simulador)', async () => {
      const cnpj = cnpjEndingWith(5);
      await simulator.createDdaBoletos({ cnpj, quantity: 3, since: '2027-01-05' });
      const list = await adapter({ withDda: true }).listDdaBoletos({ since: '2027-01-05' });
      const mine = list.filter((boleto) => boleto.providerBoletoId.startsWith('dda_'));
      expect(mine.length).toBeGreaterThanOrEqual(3);
      for (const boleto of mine) {
        expect(isValidLinhaDigitavel(boleto.linhaDigitavel)).toBe(true);
        expect(boletoAmountCents(boleto.linhaDigitavel)).toBe(boleto.amountCents);
        expect(boleto.beneficiaryDocument).toMatch(/^\d{14}$/u);
      }
      expect(await adapter({ withDda: true }).listDdaBoletos({ since: '2099-01-01' })).toEqual([]);
    });

    it('sem fonte de DDA (Asaas real) → PAYMENT_PROVIDER_NOT_CONFIGURED (503), sem chamar a rede', async () => {
      const before = simulator.requests.length;
      const error = await errorOf(adapter().listDdaBoletos({ since: '2027-01-01' }));
      expect(error.code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
      expect(error.statusCode).toBe(503);
      expect(simulator.requests.length).toBe(before);
    });
  });

  describe('erros mapeados', () => {
    it('descrição com sufixo "falha" → 503 do parceiro → PAYMENT_PROVIDER_UNAVAILABLE', async () => {
      const error = await errorOf(adapter().createCharge(charge({ chargeId: uuid(401), description: 'cobrança falha' })));
      expect(error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
      expect(error.statusCode).toBe(503);
    });

    it('descrição com sufixo "lento" → mais que o prazo → PAYMENT_PROVIDER_TIMEOUT (504)', async () => {
      const error = await errorOf(adapter({ timeoutMs: 300 }).createCharge(charge({ chargeId: uuid(402), description: 'cobrança lento' })));
      expect(error.code).toBe('PAYMENT_PROVIDER_TIMEOUT');
      expect(error.statusCode).toBe(504);
    });

    it('prazo padrão do adaptador é 10 s', () => {
      expect(ASAAS_TIMEOUT_MS).toBe(10_000);
    });

    it('chave de API errada → 401 invalid_access_token → PAYMENT_PROVIDER_AUTH', async () => {
      const error = await errorOf(adapter({ apiKey: 'outra-chave' }).getCharge('pay_qualquer'));
      expect(error.code).toBe('PAYMENT_PROVIDER_AUTH');
    });

    it('400 com errors[] do contrato → PAYMENT_PROVIDER_REJECTED com a mensagem do parceiro', async () => {
      simulator.respondNext(400, { errors: [{ code: 'invalid_value', description: 'O valor da cobrança é inválido.' }] });
      const error = await errorOf(adapter().getCharge('pay_qualquer'));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(error.providerMessage).toBe('O valor da cobrança é inválido.');
    });

    it('404 → PAYMENT_PROVIDER_REJECTED (404)', async () => {
      const error = await errorOf(adapter().getCharge('pay_inexistente'));
      expect(error.code).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(error.statusCode).toBe(404);
    });

    it('status fora do contrato → PAYMENT_PROVIDER_INVALID_RESPONSE (nada vira "paga")', async () => {
      simulator.respondNext(200, { object: 'payment', id: 'pay_estranho', status: 'PAGO_TALVEZ', value: 10 });
      const error = await errorOf(adapter().getCharge('pay_estranho'));
      expect(error.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
    });

    it('linha digitável inválida vinda do parceiro → PAYMENT_PROVIDER_INVALID_RESPONSE', async () => {
      simulator.corruptNextIdentificationField();
      const error = await errorOf(adapter().createCharge(charge({ chargeId: uuid(403) })));
      expect(error.code).toBe('PAYMENT_PROVIDER_INVALID_RESPONSE');
    });
  });

  describe('teste de saúde', () => {
    it('ok sem expor saldo nem dado de cliente', async () => {
      const health = await adapter().healthCheck();
      expect(health.status).toBe('ok');
      expect(health.latencyMs).not.toBeNull();
      expect(health.message).not.toMatch(/\d{2,}/u);
      expect(simulator.requests.at(-1)).toMatchObject({ method: 'GET', path: '/v3/finance/balance' });
    });

    it('chave errada → falha (não lança)', async () => {
      const health = await adapter({ apiKey: 'outra-chave' }).healthCheck();
      expect(health.status).toBe('falha');
      expect(health.message).not.toContain('outra-chave');
    });
  });
});

describe('adaptador na rede pública e fábrica (sem tocar a rede real)', () => {
  const base = { apiKey: API_KEY, webhookToken: WEBHOOK_TOKEN };

  it('modo público exige https e usa por padrão a base de produção do contrato', () => {
    expect(ASAAS_DEFAULT_BASE_URL).toBe('https://api.asaas.com');
    expect(() => new AsaasAdapter({ ...base, baseUrl: 'http://api.asaas.com', network: 'public' })).toThrow('PARTNER_BASE_URL_MUST_USE_HTTPS');
    const real = new AsaasAdapter({ ...base, network: 'public' });
    expect(real.id).toBe('parceiro_asaas');
    expect(real.supports).toEqual(['boleto_pix', 'pix']);
  });

  it('modo loopback (simulador) só aceita 127.0.0.1, localhost ou ::1, e o id é simulador', () => {
    expect(() => new AsaasAdapter({ ...base, baseUrl: 'http://10.0.0.5:4640', network: 'loopback' })).toThrow('PARTNER_SIMULATOR_REQUIRES_LOOPBACK');
    expect(new AsaasAdapter({ ...base, baseUrl: 'http://127.0.0.1:4640', network: 'loopback' }).id).toBe('simulador');
  });

  it('sem chave de API o adaptador nem nasce', () => {
    expect(() => new AsaasAdapter({ apiKey: '', webhookToken: WEBHOOK_TOKEN, network: 'public' })).toThrow('PARTNER_API_KEY_REQUIRED');
  });

  it('modo público recusa endereço que não é público (antes de abrir conexão)', async () => {
    const error = await errorOf(new AsaasAdapter({ ...base, baseUrl: 'https://127.0.0.1:9', network: 'public' }).getCharge('pay_1'));
    expect(error.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
  });

  it('fábrica: none → nenhum; simulador → adaptador loopback com DDA do simulador; asaas sem chave da empresa → nenhum (503 aguardando credencial)', () => {
    const env = {
      PAYMENT_BOLETO_PROVIDER: 'none' as const,
      PARTNER_API_BASE_URL: 'https://api.asaas.com',
      PARTNER_SIMULATOR_URL: 'http://127.0.0.1:4640',
      PARTNER_WEBHOOK_SECRET: WEBHOOK_TOKEN,
    };
    expect(createPartnerPaymentProvider(env)).toBeNull();
    const simulated = createPartnerPaymentProvider({ ...env, PAYMENT_BOLETO_PROVIDER: 'simulador' });
    expect(simulated?.id).toBe('simulador');
    expect(createPartnerPaymentProvider({ ...env, PAYMENT_BOLETO_PROVIDER: 'asaas' })).toBeNull();
    expect(createPartnerPaymentProvider({ ...env, PAYMENT_BOLETO_PROVIDER: 'asaas' }, { apiKey: 'replace-with-asaas-key' })).toBeNull();
    expect(createPartnerPaymentProvider({ ...env, PAYMENT_BOLETO_PROVIDER: 'asaas' }, { apiKey: 'chave-da-subconta' })?.id).toBe('parceiro_asaas');
  });

  it('estado honesto da integração: sem credencial → aguardando; simulador → só teste', () => {
    expect(partnerIntegrationStatus({ PAYMENT_BOLETO_PROVIDER: 'none' })).toEqual({ id: 'parceiro-cobranca', provider: 'none', partner: 'asaas', mode: 'sem_credencial' });
    expect(partnerIntegrationStatus({ PAYMENT_BOLETO_PROVIDER: 'simulador' }).mode).toBe('simulador');
    expect(partnerIntegrationStatus({ PAYMENT_BOLETO_PROVIDER: 'asaas', PARTNER_WEBHOOK_SECRET: WEBHOOK_TOKEN }).mode).toBe('real');
    expect(partnerIntegrationStatus({ PAYMENT_BOLETO_PROVIDER: 'asaas' }).mode).toBe('sem_credencial');
  });
});

const sandboxUrl = process.env.PARTNER_SANDBOX_URL;

describe.skipIf(!sandboxUrl)('contrato contra o sandbox real do Asaas (aguardando credencial: só roda com PARTNER_SANDBOX_URL)', () => {
  const real = () => new AsaasAdapter({
    baseUrl: sandboxUrl!,
    network: 'public',
    apiKey: process.env.PARTNER_SANDBOX_API_KEY ?? '',
    webhookToken: process.env.PARTNER_SANDBOX_WEBHOOK_TOKEN ?? '',
  });

  it('teste de saúde no sandbox', async () => {
    expect((await real().healthCheck()).status).toBe('ok');
  });

  it('boleto híbrido no sandbox devolve linha digitável válida', async () => {
    const created = await real().createCharge(charge({ chargeId: process.env.PARTNER_SANDBOX_CHARGE_ID ?? uuid(999), dueDate: process.env.PARTNER_SANDBOX_DUE_DATE ?? '2027-12-10' }));
    expect(isValidLinhaDigitavel(created.linhaDigitavel!)).toBe(true);
  });
});
