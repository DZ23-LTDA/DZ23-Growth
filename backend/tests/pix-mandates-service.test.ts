import { describe, expect, it } from 'vitest';

import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { mandateContractRef, PixMandateError } from '../api/src/payments/mandates/index.js';
import {
  buildMandatesService,
  CONTRATO_BIMESTRAL,
  CONTRATO_DO_VENDEDOR,
  CONTRATO_RASCUNHO,
  CONTRATO_SEM_CPF,
  FakePixAutomatico,
  MANDATE_NOW,
  MANDATE_OTHER_SCOPE,
  MANDATE_SCOPE,
  mandateContext,
} from './helpers/pix-mandates-fixtures.js';

/*
 * F3-E6: serviço do Pix Automático (sem banco, sem rede; o Postgres está em pix-mandates.integration.test.ts).
 * Pedido → BR Code; autorização pelo evento do webhook (porta da E5) → ativa; idempotência; o createMandate
 * não é idempotente no PSP: o mandato com id nunca é pedido de novo; teto do DZ23 nunca vai ao PSP.
 */
const request = (key = 'mandato-0001', extra: { maxAmountCents?: number; contractId?: string } = {}) =>
  ({ contractId: extra.contractId ?? CONTRATO_DO_VENDEDOR, idempotencyKey: key, ...(extra.maxAmountCents !== undefined ? { maxAmountCents: extra.maxAmountCents } : {}) });

async function expectCode(promise: Promise<unknown>, code: string, status?: number) {
  const error = await promise.then(() => null, (failure: unknown) => failure);
  expect(error, code).toBeInstanceOf(Error);
  expect((error as { code: string }).code).toBe(code);
  if (status !== undefined) expect((error as { statusCode: number }).statusCode).toBe(status);
}

describe('F3-E6: pedido do Pix Automático', () => {
  it('gera o BR Code (aguardando o cliente) e manda ao PSP sem valor fixo e SEM teto, com o contrato do mandato', async () => {
    const { service, automatico, repository } = buildMandatesService();
    const { context, audits } = mandateContext();
    const result = await service.request(context, MANDATE_SCOPE, request('mandato-0001', { maxAmountCents: 50_000 }));
    expect(result.replayed).toBe(false);
    expect(result.mandate).toMatchObject({ status: 'aguardando_autorizacao', authorizationPayload: expect.stringMatching(/^000201/u), maxAmountCents: 50_000,
      frequency: 'mensal', startDate: '2026-12-03', endDate: null, simulated: true });
    expect(automatico!.created).toHaveLength(1);
    expect(automatico!.created[0]).toMatchObject({ mandateId: result.mandate.id, contractRef: mandateContractRef(result.mandate.id), fixedAmountCents: null,
      maxAmountCents: null, frequency: 'mensal', payer: { document: { kind: 'cpf' } } });
    expect(automatico!.created[0]!.contractRef).toMatch(/^[0-9a-f]{32}$/u);
    expect(repository.all()[0]!.providerMandateId).toMatch(/^RR/u);
    expect(audits.map((event) => event.action)).toEqual(['charge.mandate.request', 'charge.mandate.created']);
  });

  it('repetir a chave devolve o mesmo mandato sem chamar o PSP de novo; outra chave com o mesmo corpo → 409 (um vivo por contrato)', async () => {
    const { service, automatico } = buildMandatesService();
    const { context } = mandateContext();
    const first = await service.request(context, MANDATE_SCOPE, request());
    const again = await service.request(context, MANDATE_SCOPE, request());
    expect(again).toMatchObject({ replayed: true, mandate: { id: first.mandate.id } });
    expect(automatico!.created).toHaveLength(1);
    await expectCode(service.request(context, MANDATE_SCOPE, request('mandato-0002')), 'PIX_MANDATE_ALREADY_ACTIVE', 409);
    await expectCode(service.request(context, MANDATE_SCOPE, request('mandato-0001', { maxAmountCents: 10 })), 'IDEMPOTENCY_KEY_REUSED', 422);
    expect(automatico!.created).toHaveLength(1);
  });

  it('PSP sem resposta → falhou com dúvida (nada reenviado por esta chave); novo pedido é OUTRO mandato', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextCreate('PAYMENT_PROVIDER_TIMEOUT');
    const { service } = buildMandatesService({ automatico });
    const { context } = mandateContext();
    const failed = await service.request(context, MANDATE_SCOPE, request());
    expect(failed.mandate).toMatchObject({ status: 'falhou', outcomeUncertain: true, failureCode: 'PAYMENT_PROVIDER_TIMEOUT' });
    const replay = await service.request(context, MANDATE_SCOPE, request());
    expect(replay).toMatchObject({ replayed: true, mandate: { id: failed.mandate.id, status: 'falhou' } });
    expect(automatico.created).toHaveLength(1);
    const next = await service.request(context, MANDATE_SCOPE, request('mandato-0002'));
    expect(next.mandate).toMatchObject({ status: 'aguardando_autorizacao' });
    expect(next.mandate.id).not.toBe(failed.mandate.id);
    expect(automatico.created.map((call) => call.mandateId)).toEqual([failed.mandate.id, next.mandate.id]);
  });

  it('pedido que ficou "criando" (processo caiu) é retomado pela mesma chave só depois de 2 min, uma vez', async () => {
    let now = MANDATE_NOW;
    const { service, repository, automatico } = buildMandatesService({ now: () => now });
    const { context } = mandateContext();
    await repository.insert(undefined, MANDATE_SCOPE, { id: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c', contractId: CONTRATO_DO_VENDEDOR, partyId: 'aaaaaaaa-0000-4000-8000-000000000001',
      provider: 'pix_bcb', simulated: true, frequency: 'mensal', startDate: '2026-12-03', endDate: null, fixedAmountCents: null, maxAmountCents: null,
      idempotencyKey: 'mandato-0001', createdBy: 'user-fin' });
    const early = await service.request(context, MANDATE_SCOPE, request());
    expect(early.mandate.status).toBe('criando');
    expect(automatico!.created).toHaveLength(0);
    now = new Date(MANDATE_NOW.getTime() + 3 * 60_000);
    const resumed = await service.request(context, MANDATE_SCOPE, request());
    expect(resumed.mandate).toMatchObject({ id: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c', status: 'aguardando_autorizacao' });
    expect(automatico!.created).toHaveLength(1);
  });

  it('recusas: bimestral, sem CPF/CNPJ, contrato não ativo, teto inválido, contrato inexistente', async () => {
    const { service, automatico, repository } = buildMandatesService();
    const { context } = mandateContext();
    await expectCode(service.request(context, MANDATE_SCOPE, request('m-bimestral', { contractId: CONTRATO_BIMESTRAL })), 'PIX_MANDATE_FREQUENCY_UNSUPPORTED', 422);
    await expectCode(service.request(context, MANDATE_SCOPE, request('m-sem-cpf-1', { contractId: CONTRATO_SEM_CPF })), 'PIX_MANDATE_PAYER_DOCUMENT_REQUIRED', 422);
    await expectCode(service.request(context, MANDATE_SCOPE, request('m-rascunho', { contractId: CONTRATO_RASCUNHO })), 'PIX_MANDATE_CONTRACT_NOT_ACTIVE', 409);
    await expectCode(service.request(context, MANDATE_SCOPE, request('m-teto-000', { maxAmountCents: 0 })), 'PIX_MANDATE_MAX_AMOUNT_INVALID', 422);
    await expectCode(service.request(context, MANDATE_SCOPE, request('m-inexiste', { contractId: '12121212-1212-4212-8212-121212121212' })), 'PIX_MANDATE_CONTRACT_NOT_FOUND', 404);
    expect(automatico!.created).toHaveLength(0);
    expect(repository.all()).toHaveLength(0);
  });

  it('sem PSP configurado → 503 "Pronto, aguardando credencial" e nada gravado', async () => {
    const { service, repository } = buildMandatesService({ automatico: null });
    const { context } = mandateContext();
    const error = await service.request(context, MANDATE_SCOPE, request()).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(PaymentProviderError);
    expect(error).toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED', statusCode: 503, message: expect.stringMatching(/^Pronto, aguardando credencial/u) });
    expect(repository.all()).toHaveLength(0);
  });

  it('PSP recusa de vez → falhou sem dúvida, com a mensagem em português', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextCreate('PAYMENT_PROVIDER_REJECTED', 422, 'O PSP do Pix recusou o pedido. Confira os dados da cobrança.');
    const { service } = buildMandatesService({ automatico });
    const { context, audits } = mandateContext();
    const failed = await service.request(context, MANDATE_SCOPE, request());
    expect(failed.mandate).toMatchObject({ status: 'falhou', outcomeUncertain: false, failureMessage: 'O PSP do Pix recusou o pedido. Confira os dados da cobrança.' });
    expect(audits.map((event) => event.action)).toEqual(['charge.mandate.request', 'charge.mandate.fail']);
  });

  it('autorização a pedido: a pessoa sem acesso ao contrato não pede (o authorize é chamado antes do PSP)', async () => {
    const { service, automatico, repository } = buildMandatesService();
    const { context } = mandateContext('user-colega', () => { throw new PixMandateError('PIX_MANDATE_CONTRACT_NOT_FOUND'); });
    await expectCode(service.request(context, MANDATE_SCOPE, request()), 'PIX_MANDATE_CONTRACT_NOT_FOUND', 404);
    expect(automatico!.created).toHaveLength(0);
    expect(repository.all()).toHaveLength(0);
  });
});

describe('F3-E6: eventos do webhook (MandateEventsPort da E5)', () => {
  it('autorização simulada → ativa; a empresa vem do id do PSP; trilha do sistema na transação', async () => {
    const { service, repository, systemAudits } = buildMandatesService();
    const { context } = mandateContext();
    const { mandate } = await service.request(context, MANDATE_SCOPE, request());
    const providerMandateId = repository.all()[0]!.providerMandateId!;
    expect(await service.ownerOf('pix_bcb', providerMandateId)).toEqual(MANDATE_SCOPE);
    expect(await service.ownerOf('stripe', providerMandateId)).toBeNull();
    expect(await service.ownerOf('pix_bcb', 'RRdesconhecido')).toBeNull();
    await service.apply(undefined, MANDATE_SCOPE, { eventId: `rec:${providerMandateId}:APROVADA`, type: 'mandate.authorized', providerMandateId, occurredAt: '2026-12-03T15:05:00.000Z' });
    const view = await service.getForContract(context, MANDATE_SCOPE, CONTRATO_DO_VENDEDOR);
    expect(view).toMatchObject({ id: mandate.id, status: 'ativa', authorizedAt: '2026-12-03T15:05:00.000Z' });
    expect(systemAudits).toEqual([{ scope: MANDATE_SCOPE, event: expect.objectContaining({ action: 'charge.mandate.authorized', actorKind: 'system', actorId: 'sistema:pix-automatico' }) }]);
  });

  it('fora de ordem não desfaz: cancelado é final; autorizado depois não reativa; evento de outra empresa não muda nada', async () => {
    const { service, repository } = buildMandatesService();
    const { context } = mandateContext();
    await service.request(context, MANDATE_SCOPE, request());
    const providerMandateId = repository.all()[0]!.providerMandateId!;
    await service.apply(undefined, MANDATE_OTHER_SCOPE, { eventId: 'x1', type: 'mandate.cancelled', providerMandateId, occurredAt: '2026-12-03T15:01:00.000Z' });
    expect(repository.all()[0]!.status).toBe('aguardando_autorizacao');
    await service.apply(undefined, MANDATE_SCOPE, { eventId: 'x2', type: 'mandate.cancelled', providerMandateId, occurredAt: '2026-12-03T15:02:00.000Z' });
    await service.apply(undefined, MANDATE_SCOPE, { eventId: 'x3', type: 'mandate.authorized', providerMandateId, occurredAt: '2026-12-03T15:03:00.000Z' });
    expect(repository.all()[0]).toMatchObject({ status: 'cancelada', authorizedAt: null, cancelReason: expect.stringContaining('app do banco') });
  });

  it('recusa do cliente → recusada; evento de cobrança é ignorado pela porta', async () => {
    const { service, repository } = buildMandatesService();
    const { context } = mandateContext();
    await service.request(context, MANDATE_SCOPE, request());
    const providerMandateId = repository.all()[0]!.providerMandateId!;
    await service.apply(undefined, MANDATE_SCOPE, { eventId: 'c1', type: 'charge.paid', providerChargeId: 'abc', paidCents: 1, paidAt: '2026-12-03T15:00:00.000Z' });
    await service.apply(undefined, MANDATE_SCOPE, { eventId: 'r1', type: 'mandate.rejected', providerMandateId, occurredAt: '2026-12-03T15:04:00.000Z' });
    expect(repository.all()[0]!.status).toBe('recusada');
  });
});

describe('F3-E6: cancelar o Pix Automático', () => {
  it('cancela no PSP e no DZ23 com motivo; de novo → 409; depois dá para pedir outro', async () => {
    const { service, automatico, repository } = buildMandatesService();
    const { context, audits } = mandateContext();
    const { mandate } = await service.request(context, MANDATE_SCOPE, request());
    const cancelled = await service.cancel(context, MANDATE_SCOPE, { mandateId: mandate.id, reason: 'Cliente pediu boleto' });
    expect(cancelled).toMatchObject({ status: 'cancelada', cancelReason: 'Cliente pediu boleto' });
    expect(automatico!.cancelled).toEqual([repository.all()[0]!.providerMandateId]);
    expect(audits.at(-1)).toMatchObject({ action: 'charge.mandate.cancel' });
    await expectCode(service.cancel(context, MANDATE_SCOPE, { mandateId: mandate.id, reason: 'de novo' }), 'PIX_MANDATE_NOT_CANCELLABLE', 409);
    const next = await service.request(context, MANDATE_SCOPE, request('mandato-0002'));
    expect(next.mandate.status).toBe('aguardando_autorizacao');
  });
});
