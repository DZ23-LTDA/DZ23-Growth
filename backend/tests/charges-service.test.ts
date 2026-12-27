import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { InMemoryOutsideSendsRepository } from '../api/src/outside-sends/outside-sends.js';

import { InMemoryChargesRepository, ChargesService } from '../api/src/payments/charges/index.js';
import { chargePublicToken } from '../api/src/payments/charges/public-charge.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';

import type { ChargeContext, ChargeInstallmentContext , ChargeError } from '../api/src/payments/charges/index.js';
import type { ChargeKind, CreateChargeInput, PaymentProvider, ProviderCharge } from '../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../api/src/payments/payment-router.js';

/*
 * F3-E1: serviço de cobranças (sem banco; o Postgres está em charges.integration.test.ts).
 * Provedor falso com roteiro: cada chamada registra o pedido; `failNext` simula queda/recusa.
 * Relógio fixo: quinta 03/12/2026 12h em Brasília.
 */
const scope = { tenantId: 'tenant-e1', companyId: 'company-a' };
const NOW = new Date('2026-12-03T15:00:00.000Z');
const SECRET = 's'.repeat(40);
const PARCELA_2 = '22222222-2222-4222-8222-222222222222';
const PARCELA_PAGA = '33333333-3333-4333-8333-333333333333';
const PARCELA_VENCIDA = '44444444-4444-4444-8444-444444444444';
const PARCELA_SEM_DOC = '55555555-5555-4555-8555-555555555555';
const PARCELA_PAGAR = '66666666-6666-4666-8666-666666666666';

const payer = {
  name: 'Maria Souza Lima', document: { kind: 'cpf' as const, value: '52998224725' }, email: 'maria@cliente.test', phone: '11999990000',
  address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' },
};

function installment(overrides: Partial<ChargeInstallmentContext> = {}): ChargeInstallmentContext {
  return {
    installmentId: PARCELA_2, documentId: '11111111-1111-4111-8111-111111111111', number: 2, installmentsCount: 3, dueDate: '2026-12-10',
    amountCents: 40_000, paidCents: 0, discountCents: 1_000, discountUntil: '2026-12-08', status: 'aberta', ownerId: 'user-vendedor',
    expectedBankAccountId: null, direction: 'receber', documentStatus: 'ativo', description: 'Venda nº 123', documentNumber: '123', fineBp: 500,
    interestMonthlyBp: 100, costCenterIds: [null], payer, ...overrides,
  };
}

class FakeProvider implements PaymentProvider {
  readonly id = 'simulador' as const;
  readonly supports: readonly ChargeKind[] = ['boleto_pix', 'pix', 'cartao_link'];
  readonly created = new Map<string, ProviderCharge>();
  readonly calls: CreateChargeInput[] = [];
  readonly cancelled: string[] = [];
  private failures: PaymentProviderError[] = [];
  /** Cria no provedor e ainda assim responde com erro (prazo esgotado depois de criar). */
  createThenFail = false;
  statusOnGet: ProviderCharge['status'] | null = null;
  /** F3-FIX2: segura cada criação até abrir (para duas requisições se cruzarem no meio). */
  gate: Promise<void> | null = null;

  failNext(code: PaymentProviderError['code'], status = 503) {
    this.failures.push(new PaymentProviderError(code, status, code === 'PAYMENT_PROVIDER_REJECTED' ? 'O parceiro recusou: CPF inválido.' : 'O parceiro está fora do ar agora.'));
  }

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    this.calls.push(structuredClone(input));
    if (this.gate) await this.gate;
    const failure = this.failures.shift();
    if (failure && !this.createThenFail) throw failure;
    const existing = this.created.get(input.chargeId);
    const charge = existing ?? { providerChargeId: `pay_${input.chargeId.slice(0, 8)}`, status: 'ativa' as const, linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 10010000040000',
      barcode: '34191100100000400001790001043510049102015000', pixCopiaECola: '00020126BRCODE', ...(input.kind === 'cartao_link' ? { checkoutUrl: 'https://checkout.test/s' } : {}) };
    this.created.set(input.chargeId, charge);
    if (failure) throw failure;
    return { ...charge };
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    const found = [...this.created.values()].find((item) => item.providerChargeId === providerChargeId)!;
    return { ...found, ...(this.statusOnGet ? { status: this.statusOnGet } : {}), ...(this.statusOnGet === 'paga' ? { paidCents: 40_000, paidAt: NOW.toISOString() } : {}) };
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    this.cancelled.push(providerChargeId);
    for (const [key, item] of this.created) if (item.providerChargeId === providerChargeId) this.created.set(key, { ...item, status: 'cancelada' });
  }

  verifyWebhook(): never {
    throw new Error('não usado');
  }

  async healthCheck() {
    return { status: 'ok' as const, checkedAt: NOW.toISOString(), latencyMs: 1, message: 'ok' };
  }
}

function fakeRouter(provider: FakeProvider | null): PaymentProviderRouter & { urls: string[] } {
  const urls: string[] = [];
  const resolved = async (_scope: unknown, _kind: unknown, options?: { chargePublicUrl?: string }): Promise<ResolvedPaymentProvider> => {
    if (options?.chargePublicUrl) urls.push(options.chargePublicUrl);
    if (!provider) {
      const error = new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Pronto, aguardando credencial: para gerar boleto com Pix, cadastre a chave da subconta.');
      throw error;
    }
    return { key: 'parceiro_asaas', simulated: true, provider, release: async () => undefined };
  };
  return {
    urls,
    resolve: (s, k, o) => resolved(s, k, o),
    resolveByKey: (s, k, o) => resolved(s, k, o),
    forKind: async (s, k, o) => (await resolved(s, k, o)).provider,
    byId: async (s, k, o) => (await resolved(s, k, o)).provider,
    pixAutomatico: async () => { throw new Error('não usado'); },
    partner: async () => { throw new Error('não usado'); },
  };
}

function setup(options: { provider?: FakeProvider | null; now?: () => Date } = {}) {
  let clock = NOW;
  const now = options.now ?? (() => clock);
  const repository = new InMemoryChargesRepository({ now });
  repository.seedCompany(scope, 'Empresa A Ltda');
  repository.seedInstallment(scope, installment());
  repository.seedInstallment(scope, installment({ installmentId: PARCELA_PAGA, status: 'paga', paidCents: 40_000 }));
  repository.seedInstallment(scope, installment({ installmentId: PARCELA_VENCIDA, dueDate: '2026-11-03', discountUntil: null, discountCents: 0 }));
  repository.seedInstallment(scope, installment({ installmentId: PARCELA_SEM_DOC, payer: { ...payer, document: null, address: null } }));
  repository.seedInstallment(scope, installment({ installmentId: PARCELA_PAGAR, direction: 'pagar' }));
  const provider = options.provider === undefined ? new FakeProvider() : options.provider;
  const router = fakeRouter(provider);
  const service = new ChargesService({ backend: { repository, publicScope: repository, transaction: async (_scope, work) => work(undefined) }, router,
    publicBaseUrl: 'https://app.dz23.test', tokenSecret: SECRET, now });
  const events: Array<{ action: string; recordId?: string }> = [];
  const authorized: Array<{ installmentId: string; action: string }> = [];
  const context = (actorId = 'user-financeiro', deny = false): ChargeContext => ({
    actorId,
    audit: async (event) => { events.push({ action: event.action, ...(event.recordId ? { recordId: event.recordId } : {}) }); },
    authorize: (target, action) => {
      authorized.push({ installmentId: target.installmentId, action });
      if (deny) throw Object.assign(new Error('Você só pode gerar cobrança das suas vendas.'), { statusCode: 403, code: 'ACCESS_OWN_ONLY' });
    },
  });
  return { repository, provider: provider!, router, service, events, authorized, context, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

async function errorOf(promise: Promise<unknown>): Promise<ChargeError & { statusCode: number; code: string; details: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as ChargeError & { statusCode: number; code: string; details: Record<string, unknown> };
  }
  throw new Error('esperava erro');
}

describe('ChargesService (F3-E1)', () => {
  it('boleto híbrido para a parcela 2 → ativa, com linha digitável e Pix; valor = aberto, vencimento no dia útil, desconto como condição', async () => {
    const { service, provider, events, context, router } = setup();
    const { charge, replayed } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    expect(replayed).toBe(false);
    expect(charge).toMatchObject({ status: 'ativa', kind: 'boleto_pix', provider: 'parceiro_asaas', simulated: true, amountCents: 40_000, dueDate: '2026-12-10',
      linhaDigitavel: expect.stringMatching(/^34191/u), pixCopiaECola: '00020126BRCODE', providerChargeId: expect.stringMatching(/^pay_/u) });
    // Pessoa física: multa do título (5 %) limitada a 2 %; desconto vigente vai como condição até a data.
    expect(charge.terms).toEqual({ fineBp: 200, interestMonthlyBp: 100, discountCents: 1_000, discountUntil: '2026-12-08', graceDays: 0 });
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toMatchObject({ chargeId: charge.id, amountCents: 40_000, dueDate: '2026-12-10', description: 'Venda nº 123 — parcela 2/3' });
    expect(charge.publicUrl).toBe(`https://app.dz23.test/cobranca/${chargePublicToken(SECRET, charge.id)}`);
    expect(router.urls).toContain(charge.publicUrl);
    expect(events.map((event) => event.action)).toEqual(['charge.create']);
  });

  it('a mesma chave devolve a mesma cobrança (sem chamar o provedor de novo); chave com outro pedido → 422', async () => {
    const { service, provider, context } = setup();
    const first = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    const again = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    expect(again).toMatchObject({ replayed: true, charge: { id: first.charge.id, status: 'ativa' } });
    expect(provider.calls).toHaveLength(1);
    const reused = await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'pix', idempotencyKey: 'cobranca-0001' }));
    expect(reused.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(reused.statusCode).toBe(422);
  });

  it('segunda cobrança ativa para a mesma parcela → 409 CHARGE_ALREADY_ACTIVE (com o id da existente)', async () => {
    const { service, context } = setup();
    const first = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    const error = await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'pix', idempotencyKey: 'cobranca-0002' }));
    expect(error.code).toBe('CHARGE_ALREADY_ACTIVE');
    expect(error.statusCode).toBe(409);
    expect(error.details.chargeId).toBe(first.charge.id);
  });

  it('provedor fora do ar → falhou com mensagem (dúvida); nova tentativa com outra chave reconsulta a anterior, cancela no provedor e gera a nova', async () => {
    const { service, provider, repository, events, context } = setup();
    provider.createThenFail = true; // o parceiro criou e caiu antes de responder: o pior caso
    provider.failNext('PAYMENT_PROVIDER_UNAVAILABLE');
    const failed = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    expect(failed.charge).toMatchObject({ status: 'falhou', failureCode: 'PAYMENT_PROVIDER_UNAVAILABLE', failureMessage: 'O parceiro está fora do ar agora.', outcomeUncertain: true });
    provider.createThenFail = false;

    const next = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' });
    expect(next.charge.status).toBe('ativa');
    expect(next.charge.id).not.toBe(failed.charge.id);
    // A reconsulta repetiu o MESMO pedido (mesmo id e corpo) e cancelou o que existia lá.
    expect(provider.calls.map((call) => call.chargeId)).toEqual([failed.charge.id, failed.charge.id, next.charge.id]);
    expect(provider.calls[1]).toEqual(provider.calls[0]);
    expect(provider.cancelled).toEqual([`pay_${failed.charge.id.slice(0, 8)}`]);
    const old = repository.all().find((item) => item.id === failed.charge.id)!;
    expect(old).toMatchObject({ status: 'falhou', outcomeUncertain: false, providerChargeId: `pay_${failed.charge.id.slice(0, 8)}` });
    expect(repository.all().filter((item) => item.status === 'ativa' || item.status === 'criando')).toHaveLength(1);
    expect(events.map((event) => event.action)).toEqual(['charge.create', 'charge.fail', 'charge.cancel', 'charge.create']);
  });

  it('a tentativa duvidosa continua sem resposta → 503 e nada novo é gerado (não cobra em dobro)', async () => {
    const { service, provider, repository, context } = setup();
    provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    provider.failNext('PAYMENT_PROVIDER_UNAVAILABLE');
    const error = await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }));
    expect(error.code).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    expect(error.statusCode).toBe(503);
    expect(repository.all()).toHaveLength(1);
  });

  it('a tentativa duvidosa é recusada na reconsulta: a recusa não prova que ela não existe → 503, e a dúvida fica', async () => {
    const { service, provider, repository, context } = setup();
    provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    provider.failNext('PAYMENT_PROVIDER_REJECTED', 422);
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }))).code).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    expect(repository.all()).toEqual([expect.objectContaining({ status: 'falhou', outcomeUncertain: true })]);
  });

  it('o provedor que sabe procurar diz que não existe: logo depois não basta (o pedido pode estar chegando); passados 10 min, basta', async () => {
    const { service, provider, repository, context } = setup();
    const asked: string[] = [];
    Object.assign(provider, { findCharge: async (chargeId: string) => { asked.push(chargeId); return null; } });
    provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    const failed = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    const early = await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }));
    expect(early).toMatchObject({ code: 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', statusCode: 503, message: 'Ainda não sabemos se a cobrança foi criada. Confira de novo em 10 minutos.',
      details: { chargeId: failed.charge.id, retryAt: new Date(NOW.getTime() + 600_000).toISOString() } });
    expect(provider.calls.map((call) => call.chargeId)).toEqual([failed.charge.id]);
    const row = repository.all()[0]!;
    await repository.update(null as never, scope, row.id, 'falhou', { attemptedAt: new Date(NOW.getTime() - 601_000).toISOString(), updatedBy: 'teste' });
    const next = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0003' });
    expect(next.charge.status).toBe('ativa');
    expect(provider.calls.map((call) => call.chargeId)).toEqual([failed.charge.id, next.charge.id]);
    expect([asked, provider.cancelled]).toEqual([[failed.charge.id, failed.charge.id], []]);
  });

  it('quem não sabe procurar repete o mesmo pedido só enquanto a parcela pede esta cobrança: paga, cancelada ou de outro valor, nada sai e a dúvida fica', async () => {
    for (const change of [{ status: 'paga', paidCents: 40_000 }, { status: 'cancelada' }, { status: 'parcial', paidCents: 10_000 }] as const) {
      const { service, provider, repository, context } = setup();
      provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
      const { charge } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
      repository.seedInstallment(scope, installment({ ...(await repository.installmentContext(undefined, scope, PARCELA_2))!, ...change }));
      expect((await errorOf(service.refresh(context(), scope, charge.id))).code, change.status).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      expect((await errorOf(service.cancelForInstallment(context(), scope, { installmentId: PARCELA_2, reason: 'teste' }))).code, change.status).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      expect(provider.calls, change.status).toHaveLength(1);
      expect(repository.all()[0], change.status).toMatchObject({ status: 'falhou', outcomeUncertain: true, sendingAt: null });
    }
  });

  it('a limpeza da fila em memória segue a regra do banco: o último pedido sem desfecho de cada cobrança fica', async () => {
    const memory = new InMemoryOutsideSendsRepository(() => clock);
    let clock = new Date(NOW);
    const send = async (recordId: string, state: 'enviado' | 'nao_saiu' | 'incerto') => {
      const id = randomUUID();
      await memory.enqueue(null, scope, { id, kind: 'cobranca_cancelar', recordId, sendKey: id, requestedBy: 'teste' });
      await memory.finish(null, scope, (await memory.claim(null, scope, id, ['cobranca_cancelar']))!, { state, code: null });
      clock = new Date(clock.getTime() + 1_000);
      return id;
    };
    const [done, pending, solved] = [randomUUID(), randomUUID(), randomUUID()];
    await send(done, 'enviado');
    await send(pending, 'incerto');
    const last = await send(pending, 'nao_saiu');
    await send(solved, 'nao_saiu');
    await send(solved, 'enviado');
    clock = new Date(clock.getTime() + 91 * 86_400_000);
    expect(await memory.purge(null, scope, 90)).toBe(4);
    expect([...(await memory.latest(null, scope, [done, pending, solved])).values()].map((row) => row.id)).toEqual([last]);
  });

  it('recusa definitiva → falhou sem dúvida; a nova tentativa não reconsulta', async () => {
    const { service, provider, context } = setup();
    provider.failNext('PAYMENT_PROVIDER_REJECTED', 422);
    const failed = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    expect(failed.charge).toMatchObject({ status: 'falhou', outcomeUncertain: false, failureMessage: 'O parceiro recusou: CPF inválido.' });
    const next = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' });
    expect(next.charge.status).toBe('ativa');
    expect(provider.calls).toHaveLength(2);
  });

  it('sem provedor → 503 "Pronto, aguardando credencial" e nada gravado', async () => {
    const { service, repository, context } = setup({ provider: null });
    const error = await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' }));
    expect(error.code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    expect(error.statusCode).toBe(503);
    expect(error.message).toMatch(/^Pronto, aguardando credencial/u);
    expect(repository.all()).toHaveLength(0);
  });

  it('boleto sem CPF/CNPJ e sem endereço → 422 com os campos que faltam; Pix sem documento sai imediato (sem vencimento)', async () => {
    const { service, provider, context } = setup();
    const error = await errorOf(service.create(context(), scope, { installmentId: PARCELA_SEM_DOC, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' }));
    expect(error.code).toBe('CHARGE_PAYER_DATA_REQUIRED');
    expect(error.details.missing).toEqual(['cpfCnpj', 'endereco']);
    const pix = await service.create(context(), scope, { installmentId: PARCELA_SEM_DOC, kind: 'pix', idempotencyKey: 'cobranca-0002' });
    // Pago hoje (antes de 08/12) tem o desconto: 400,00 − 10,00.
    expect(pix.charge).toMatchObject({ status: 'ativa', dueDate: null, amountCents: 39_000, expiresAt: '2026-12-04T15:00:00.000Z' });
    expect(provider.calls.at(-1)).toMatchObject({ dueDate: null, expiresInSeconds: 86_400 });
  });

  it('parcela paga ou título a pagar → 409 INSTALLMENT_NOT_CHARGEABLE; parcela inexistente → 404', async () => {
    const { service, context } = setup();
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_PAGA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' }))).code).toBe('INSTALLMENT_NOT_CHARGEABLE');
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_PAGAR, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }))).code).toBe('INSTALLMENT_NOT_CHARGEABLE');
    expect((await errorOf(service.create(context(), scope, { installmentId: '77777777-7777-4777-8777-777777777777', kind: 'boleto_pix', idempotencyKey: 'cobranca-0003' }))).statusCode).toBe(404);
  });

  it('parcela vencida: valor devido hoje (aberto + multa + juros), vencimento no próximo dia útil e só juros dali em diante', async () => {
    const { service, context } = setup();
    const { charge } = await service.create(context(), scope, { installmentId: PARCELA_VENCIDA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    // 400,00 + multa 2 % (8,00) + juros 1 % a.m. por 30 dias (4,00).
    expect(charge).toMatchObject({ amountCents: 41_200, dueDate: '2026-12-03' });
    expect(charge.terms).toMatchObject({ fineBp: 0, interestMonthlyBp: 100, discountCents: 0 });
  });

  it('F3-ARRED: parcela vencida com juros já pagos adiantado (baixa só de encargos) → cobra só o que falta; estornada, volta o cheio', async () => {
    const { repository, service, context } = setup();
    const paidInterest = { id: '77777777-7777-4777-8777-777777777777', kind: 'baixa' as const, reversalOf: null, paidOn: '2026-11-20',
      createdAt: '2026-11-20T15:00:00.000000Z', principalCents: 0, fineCents: 0, interestCents: 300 };
    const credited = '88888888-8888-4888-8888-888888888888';
    const reversed = '99999999-9999-4999-8999-999999999999';
    repository.seedInstallment(scope, installment({ installmentId: credited, dueDate: '2026-11-03', discountUntil: null, discountCents: 0, settlements: [paidInterest] }));
    repository.seedInstallment(scope, installment({ installmentId: reversed, dueDate: '2026-11-03', discountUntil: null, discountCents: 0, settlements: [paidInterest,
      { ...paidInterest, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'estorno', reversalOf: paidInterest.id, createdAt: '2026-11-21T15:00:00.000000Z' }] }));
    // 400,00 + multa 8,00 + juros 4,00 − 3,00 já pagos.
    expect((await service.create(context(), scope, { installmentId: credited, kind: 'boleto_pix', idempotencyKey: 'cobranca-arred-1' })).charge)
      .toMatchObject({ amountCents: 40_900 });
    expect((await service.create(context(), scope, { installmentId: reversed, kind: 'boleto_pix', idempotencyKey: 'cobranca-arred-2' })).charge)
      .toMatchObject({ amountCents: 41_200 });
  });

  it('cartão: validade fixada (23 h) e gravada; a nova tentativa da MESMA cobrança manda o mesmo expiresAt', async () => {
    const { service, provider, advance, context } = setup();
    provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    provider.createThenFail = true;
    // A primeira tentativa "cai" sem resposta; o processo morre antes de gravar a falha: simulamos com a dúvida.
    const first = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'cartao_link', maxInstallments: 6, idempotencyKey: 'cartao-0001' });
    expect(first.charge).toMatchObject({ status: 'falhou', outcomeUncertain: true, expiresAt: '2026-12-04T14:00:00.000Z', maxInstallments: 6 });
    expect(provider.calls[0]).toMatchObject({ expiresAt: '2026-12-04T14:00:00.000Z', maxInstallments: 6, dueDate: null });
    provider.createThenFail = false;
    advance(10 * 60_000);
    await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'cartao_link', maxInstallments: 6, idempotencyKey: 'cartao-0002' });
    expect(provider.calls[1]).toEqual(provider.calls[0]);
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'cartao_link', maxInstallments: 13, idempotencyKey: 'cartao-0003' }))).code).toBe('CHARGE_MAX_INSTALLMENTS_INVALID');
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', maxInstallments: 2, idempotencyKey: 'cartao-0004' }))).code).toBe('CHARGE_MAX_INSTALLMENTS_INVALID');
  });

  it('cobrança parada em "criando" (processo caiu) há mais de 2 min é reconsultada antes de outra; se existe lá, vira ativa → 409', async () => {
    const { service, provider, repository, advance, context } = setup();
    // Grava a tentativa e "morre" antes de chamar o provedor: insere direto como o serviço faria.
    await repository.insert(undefined, scope, { id: '99999999-9999-4999-8999-999999999999', installmentId: PARCELA_2, kind: 'boleto_pix', provider: 'parceiro_asaas',
      simulated: true, amountCents: 40_000, dueDate: '2026-12-10', expiresAt: null, description: 'Venda nº 123 — parcela 2/3',
      terms: { fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null, graceDays: 0 }, maxInstallments: null, payer,
      publicTokenHash: 'a'.repeat(64), replacesChargeId: null, idempotencyKey: 'cobranca-antiga', createdBy: 'user-financeiro' });
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }))).code).toBe('CHARGE_CREATION_IN_PROGRESS');
    advance(3 * 60_000);
    const error = await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }));
    expect(error.code).toBe('CHARGE_ALREADY_ACTIVE');
    expect(error.details.chargeId).toBe('99999999-9999-4999-8999-999999999999');
    expect(provider.calls.map((call) => call.chargeId)).toEqual(['99999999-9999-4999-8999-999999999999']);
  });

  /* F3-FIX2 (ALTO Codex onda 3): a reserva da tentativa é atômica; só um processo chama o provedor. */
  const STALE_ID = '99999999-9999-4999-8999-999999999999';
  const staleRow = () => ({ id: STALE_ID, installmentId: PARCELA_2, kind: 'boleto_pix' as const, provider: 'parceiro_asaas', simulated: true, amountCents: 40_000,
    dueDate: '2026-12-10', expiresAt: null, description: 'Venda nº 123 — parcela 2/3', terms: { fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null, graceDays: 0 },
    maxInstallments: null, payer, publicTokenHash: 'a'.repeat(64), replacesChargeId: null, idempotencyKey: 'cobranca-antiga', createdBy: 'user-financeiro' });
  /** Saiu há 3 minutos, e ninguém recebeu a resposta. */
  const unanswered = async () => {
    const kit = setup();
    await kit.repository.insert(undefined, scope, staleRow());
    await kit.repository.update(undefined, scope, STALE_ID, 'criando', { attemptedAt: NOW.toISOString(), updatedBy: 'teste' });
    kit.advance(3 * 60_000);
    return kit;
  };

  it('quem só sabe procurar pela referência espera 10 minutos antes de mandar de novo, e a resposta diz a hora', async () => {
    const { service, provider, context, advance } = await unanswered();
    const asked: string[] = [];
    const seen: Array<{ providerChargeId: string }> = [];
    Object.assign(provider, { findCharge: async (chargeId: string) => { asked.push(chargeId); return null; }, findCharges: async () => seen });
    const sending = { action: 'gerar', state: 'enviando', code: 'CHARGE_AWAITING_CHECK', nextCheckAt: expect.any(String) };
    for (let round = 0; round < 2; round += 1) expect(await service.refresh(context(), scope, STALE_ID)).toMatchObject({ status: 'criando', sending });
    expect([asked, provider.calls]).toEqual([[STALE_ID, STALE_ID], []]);
    advance(7 * 60_000);
    expect(await service.refresh(context(), scope, STALE_ID)).toMatchObject({ status: 'ativa' });
    expect(provider.calls.map((call) => call.chargeId)).toEqual([STALE_ID]);
  });

  it.each([['adiantado', 3, 0, 'criando'], ['atrasado', 0, 3, 'ativa']] as const)('programa com o relógio %s: a cobrança parada é retomada 2 minutos depois pela hora do banco', async (_clock, program, database, status) => {
    const { service, repository, context, advance } = setup();
    await repository.insert(undefined, scope, staleRow());
    advance(program * 60_000);
    Object.assign(repository, { currentTime: async () => new Date(NOW.getTime() + database * 60_000) });
    expect(await service.refresh(context(), scope, STALE_ID)).toMatchObject({ status });
  });

  it('na espera, gerar outra e cancelar são recusados com a hora da próxima conferência, no fuso da empresa', async () => {
    const { service, provider, context, advance } = await unanswered();
    Object.assign(provider, { findCharge: async () => null, findCharges: async () => [] });
    const other = () => errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }));
    const expected = { code: 'CHARGE_CREATION_IN_PROGRESS', statusCode: 409, details: { chargeId: STALE_ID, nextCheckAt: new Date(NOW.getTime() + 10 * 60_000).toISOString() },
      message: 'Ainda não sabemos se o banco gerou esta cobrança. Vamos conferir de novo às 12:10. Até lá, não dá para gerar outra nem cancelar.' };
    expect(await other()).toMatchObject(expected);
    expect(await errorOf(service.cancel(context(), scope, { chargeId: STALE_ID, reason: 'Desistiu' }))).toMatchObject(expected);
    // A hora passou, e a rotina ainda não conferiu.
    advance(7 * 60_000);
    expect((await errorOf(service.cancel(context(), scope, { chargeId: STALE_ID, reason: 'Desistiu' }))).message).toMatch(/Vamos conferir de novo em instantes\./u);
    expect(provider.calls).toEqual([]);
  });

  it('a próxima conferência cai no dia seguinte: a recusa diz o dia também', async () => {
    let clock = new Date('2026-12-04T02:55:00.000Z');
    const { service, provider, repository, context } = setup({ now: () => clock });
    Object.assign(provider!, { findCharge: async () => null, findCharges: async () => [] });
    await repository.insert(undefined, scope, staleRow());
    await repository.update(undefined, scope, STALE_ID, 'criando', { attemptedAt: clock.toISOString(), updatedBy: 'teste' });
    clock = new Date('2026-12-04T02:58:00.000Z');
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }))).message).toMatch(/Vamos conferir de novo em 04\/12\/2026 às 00:05\./u);
  });

  it('cancelamento sem resposta: pedir outra coisa para a mesma cobrança é recusado com a hora da próxima tentativa', async () => {
    const { service, provider, context } = setup();
    const { charge } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    Object.assign(provider, { cancelCharge: async () => { throw new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'Sem resposta.'); } });
    await errorOf(service.cancel(context(), scope, { chargeId: charge.id, reason: 'Desistiu' }));
    expect(await errorOf(service.reissue(context(), scope, { chargeId: charge.id, dueDate: '2026-12-19', idempotencyKey: 'reemissao-0001' }))).toMatchObject({ code: 'CHARGE_SEND_IN_PROGRESS',
      message: 'Ainda não sabemos se o banco atendeu ao pedido anterior desta cobrança. Vamos tentar de novo às 12:01. Até lá, não dá para fazer outro.' });
  });

  it('quem reconhece o pedido repetido não espera: o mesmo pedido, com a mesma chave, devolve a que já existe', async () => {
    const { service, provider, context } = await unanswered();
    expect(await service.refresh(context(), scope, STALE_ID)).toMatchObject({ status: 'ativa' });
    expect(provider.calls.map((call) => call.chargeId)).toEqual([STALE_ID]);
  });

  const codeOrOk = (result: PromiseSettledResult<unknown>) => (result.status === 'rejected' ? String((result.reason as { code?: string }).code) : 'ok');

  it('FIX2 corrida: duas requisições ao mesmo tempo sobre a mesma tentativa parada → o provedor recebe 1 criação só; a outra recebe 409', async () => {
    const { service, provider, repository, advance, context } = setup();
    await repository.insert(undefined, scope, staleRow());
    advance(3 * 60_000);
    let open!: () => void;
    provider.gate = new Promise((resolve) => { open = resolve; });
    const both = Promise.allSettled([
      service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }),
      service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0003' }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    open();
    const results = await both;
    expect(provider.calls.filter((call) => call.chargeId === STALE_ID)).toHaveLength(1);
    expect(results.map(codeOrOk).sort()).toEqual(['CHARGE_ALREADY_ACTIVE', 'CHARGE_CREATION_IN_PROGRESS']);
    expect(repository.all().find((item) => item.id === STALE_ID)).toMatchObject({ status: 'ativa' });
  });

  it('FIX2 corrida: a mesma reserva vale no "Atualizar" e na repetição da chave (o outro vê o estado atual e não chama o provedor)', async () => {
    const { service, provider, repository, advance, context } = setup();
    await repository.insert(undefined, scope, staleRow());
    advance(3 * 60_000);
    let open!: () => void;
    provider.gate = new Promise((resolve) => { open = resolve; });
    const both = Promise.allSettled([
      service.refresh(context(), scope, STALE_ID),
      service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-antiga' }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    open();
    await both;
    expect(provider.calls.filter((call) => call.chargeId === STALE_ID)).toHaveLength(1);
  });

  it('FIX2 corrida: duas requisições ao mesmo tempo sobre a mesma tentativa incerta → 1 reconsulta só no provedor; a outra não chama o provedor', async () => {
    const { service, provider, repository, context } = setup();
    provider.createThenFail = true;
    provider.failNext('PAYMENT_PROVIDER_UNAVAILABLE');
    const failed = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    expect(failed.charge.outcomeUncertain).toBe(true);
    provider.createThenFail = false;
    let open!: () => void;
    provider.gate = new Promise((resolve) => { open = resolve; });
    const both = Promise.allSettled([
      service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }),
      service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0003' }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    open();
    const results = await both;
    // 1ª chamada (a que caiu) + 1 reconsulta só.
    expect(provider.calls.filter((call) => call.chargeId === failed.charge.id)).toHaveLength(2);
    expect(provider.cancelled).toEqual([`pay_${failed.charge.id.slice(0, 8)}`]);
    expect(results.map(codeOrOk)).toContain('CHARGE_CREATION_IN_PROGRESS');
    expect(repository.all().find((item) => item.id === failed.charge.id)).toMatchObject({ status: 'falhou', outcomeUncertain: false, sendingAt: null });
  });

  it('FIX2 reserva da incerta vence em 2 min (processo caiu no meio da reconsulta): depois disso outro processo reconsulta', async () => {
    const { service, provider, repository, advance, context } = setup();
    provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    const failed = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    // Outro processo reservou e caiu (a marca "em envio" ficou).
    expect(await repository.claimUncertain(undefined, scope, failed.charge.id, { at: NOW.toISOString(), staleBefore: new Date(NOW.getTime() - 120_000).toISOString(), updatedBy: 'outro' })).not.toBeNull();
    expect((await errorOf(service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' }))).code).toBe('CHARGE_CREATION_IN_PROGRESS');
    expect(provider.calls).toHaveLength(1);
    advance(3 * 60_000);
    const next = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' });
    expect(next.charge.status).toBe('ativa');
  });

  it('FIX2 defesa no repositório: com tentativa incerta na parcela, outra tentativa viva é recusada (uncertain_conflict)', async () => {
    const { service, provider, repository, context } = setup();
    provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    expect(await repository.insert(undefined, scope, { ...staleRow(), idempotencyKey: 'cobranca-direta', publicTokenHash: 'b'.repeat(64) })).toBe('uncertain_conflict');
  });

  it('cancelar: cancela no provedor e grava com motivo; cobrança paga não cancela', async () => {
    const { service, provider, events, context } = setup();
    const { charge } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    const cancelled = await service.cancel(context(), scope, { chargeId: charge.id, reason: 'Cliente pagou em dinheiro' });
    expect(cancelled).toMatchObject({ status: 'cancelada', cancelReason: 'Cliente pagou em dinheiro' });
    expect(provider.cancelled).toEqual([charge.providerChargeId]);
    expect((await errorOf(service.cancel(context(), scope, { chargeId: charge.id, reason: 'de novo' }))).code).toBe('CHARGE_NOT_CANCELLABLE');
    expect(events.map((event) => event.action)).toEqual(['charge.create', 'charge.cancel']);
  });

  it('reemitir: cancela a ativa e gera outra com o novo vencimento, ligada à anterior; repetir a chave devolve a mesma', async () => {
    const { service, provider, events, context } = setup();
    const { charge } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    const reissued = await service.reissue(context(), scope, { chargeId: charge.id, dueDate: '2026-12-19', idempotencyKey: 'reemissao-0001' });
    // 19/12/2026 é sábado: vai para segunda, 21/12.
    expect(reissued.charge).toMatchObject({ status: 'ativa', dueDate: '2026-12-21', replacesChargeId: charge.id });
    expect(provider.cancelled).toEqual([charge.providerChargeId]);
    expect((await service.reissue(context(), scope, { chargeId: charge.id, dueDate: '2026-12-19', idempotencyKey: 'reemissao-0001' })).charge.id).toBe(reissued.charge.id);
    expect((await errorOf(service.reissue(context(), scope, { chargeId: reissued.charge.id, dueDate: '2026-12-01', idempotencyKey: 'reemissao-0002' }))).code).toBe('CHARGE_REISSUE_DATE_INVALID');
    expect(events.map((event) => event.action)).toEqual(['charge.create', 'charge.cancel', 'charge.reissue']);
  });

  it('atualizar: expirada no provedor grava expirada; paga no provedor NÃO grava (a baixa é da E5) e devolve providerStatus', async () => {
    const { service, provider, context } = setup();
    const { charge } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    provider.statusOnGet = 'paga';
    expect(await service.refresh(context(), scope, charge.id)).toMatchObject({ status: 'ativa', providerStatus: 'paga', providerPaidCents: 40_000 });
    provider.statusOnGet = 'expirada';
    expect(await service.refresh(context(), scope, charge.id)).toMatchObject({ status: 'expirada', providerStatus: 'expirada' });
  });

  it('página pública: só primeiro nome, sem CPF, e-mail nem endereço; token errado e token fora do formato → null', async () => {
    const { service, context } = setup();
    const { charge } = await service.create(context(), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
    const token = charge.publicUrl.split('/').pop()!;
    const view = await service.publicView(token);
    expect(view).toEqual({ companyName: 'Empresa A Ltda', payerFirstName: 'Maria', description: 'Venda nº 123 — parcela 2/3', amountCents: 40_000,
      dueDate: '2026-12-10', status: 'ativa', pixCopiaECola: '00020126BRCODE', linhaDigitavel: expect.stringMatching(/^34191/u), checkoutUrl: null });
    const text = JSON.stringify(view);
    for (const secret of ['52998224725', 'maria@cliente.test', 'Rua A', '01001000', 'Souza']) expect(text).not.toContain(secret);
    expect(await service.publicView(chargePublicToken(SECRET, '12345678-1234-4234-8234-123456789012'))).toBeNull();
    expect(await service.publicView('curto')).toBeNull();
  });

  it('o acesso é decidido sobre a parcela antes de qualquer gravação (vendedor de outra venda: nada criado)', async () => {
    const { service, repository, provider, authorized, context } = setup();
    const error = await errorOf(service.create(context('user-outro', true), scope, { installmentId: PARCELA_2, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' }));
    expect(error.code).toBe('ACCESS_OWN_ONLY');
    expect(authorized).toEqual([{ installmentId: PARCELA_2, action: 'create' }]);
    expect(repository.all()).toHaveLength(0);
    expect(provider.calls).toHaveLength(0);
  });
});
