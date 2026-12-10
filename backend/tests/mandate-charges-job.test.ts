import { describe, expect, it } from 'vitest';

import {
  createMandateChargesJob,
  MandateChargesScheduler,
  mandateChargeId,
  PIX_AUTOMATICO_JOB,
} from '../api/src/payments/mandates/index.js';
import { chargeInstallment } from './helpers/charges-fixtures.js';
import {
  buildSchedulerStores,
  CONTRATO_DO_VENDEDOR,
  FakePixAutomatico,
  fakeMandateRouter,
  MANDATE_NOW,
  MANDATE_SCOPE,
  MANDATE_SECRET,
} from './helpers/pix-mandates-fixtures.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F3-E6: rotina `pix-automatico-agendamento` (sem banco, sem rede). Hoje = 2026-12-03 (Brasília): a janela do
 * Pix Automático vai de 05/12 (hoje + 2) a 13/12 (hoje + 10).
 */
const A_15_DIAS = '15151515-1515-4515-8515-151515151515';
const A_9_DIAS = '09090909-0909-4909-8909-090909090909';
const A_1_DIA = '01010101-0101-4101-8101-010101010101';
const ACIMA = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';

async function setup(options: { automatico?: FakePixAutomatico | null; maxAmountCents?: number | null; mandateStatus?: 'ativa' | 'cancelada' } = {}) {
  let now = MANDATE_NOW;
  const stores = buildSchedulerStores(() => now);
  const automatico = options.automatico === undefined ? new FakePixAutomatico() : options.automatico;
  const audits: Array<Omit<AuditEvent, 'scope'>> = [];
  // Mandato autorizado do contrato.
  const mandateId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
  await stores.mandates.insert(undefined, MANDATE_SCOPE, { id: mandateId, contractId: CONTRATO_DO_VENDEDOR, partyId: 'aaaaaaaa-0000-4000-8000-000000000001',
    provider: 'pix_bcb', simulated: true, frequency: 'mensal', startDate: '2026-12-03', endDate: null, fixedAmountCents: null,
    maxAmountCents: options.maxAmountCents ?? null, idempotencyKey: 'mandato-0001', createdBy: 'user-fin' });
  await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'criando', { status: 'aguardando_autorizacao', providerMandateId: 'RR12345678202612030001',
    authorizationPayload: '00020101BRCODE', updatedBy: 'user-fin' });
  await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'aguardando_autorizacao', { status: 'ativa', authorizedAt: MANDATE_NOW.toISOString(), updatedBy: 'sistema' });
  if (options.mandateStatus === 'cancelada') {
    await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'ativa', { status: 'cancelada', cancelledAt: MANDATE_NOW.toISOString(), cancelReason: 'teste', updatedBy: 'sistema' });
  }
  const scheduler = new MandateChargesScheduler<unknown>({
    mandates: stores.mandates, charges: stores.charges, transaction: stores.transaction, router: fakeMandateRouter(automatico),
    tokenSecret: MANDATE_SECRET, simulated: true, audit: async (_scope, event) => { audits.push(event); }, now: () => now,
  });
  return { ...stores, scheduler, automatico, audits, mandateId, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

describe('F3-E6: agendamento do Pix Automático na janela certa', () => {
  it('parcela a 15 dias não agenda; a 9 dias agenda UMA vez (rodar duas vezes → uma cobrança, um pedido ao PSP)', async () => {
    const { scheduler, seedInstallment, charges, automatico, audits } = await setup();
    seedInstallment(A_15_DIAS, '2026-12-18');
    seedInstallment(A_9_DIAS, '2026-12-12');
    const first = await scheduler.run(MANDATE_SCOPE);
    const second = await scheduler.run(MANDATE_SCOPE);
    expect(first).toMatchObject({ scheduled: 1, failed: 0 });
    expect(second).toMatchObject({ scheduled: 0, failed: 0 });
    expect(automatico!.scheduled).toEqual([{ chargeId: mandateChargeId(A_9_DIAS), providerMandateId: 'RR12345678202612030001', dueDate: '2026-12-12', amountCents: 30_000 }]);
    const all = charges.all();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: mandateChargeId(A_9_DIAS), installmentId: A_9_DIAS, kind: 'pix_automatico', provider: 'pix_bcb', status: 'ativa',
      providerChargeId: mandateChargeId(A_9_DIAS).replace(/-/gu, ''), dueDate: '2026-12-12', amountCents: 30_000, createdBy: 'sistema:pix-automatico' });
    expect(audits.filter((event) => event.action === 'charge.create')).toHaveLength(1);
  });

  it('a 1 dia sem agendamento anterior → não agenda e avisa "fora da janela — gere Pix ou boleto" (um aviso só)', async () => {
    const { scheduler, seedInstallment, charges, mandates, automatico } = await setup();
    seedInstallment(A_1_DIA, '2026-12-04');
    await scheduler.run(MANDATE_SCOPE);
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico!.scheduled).toHaveLength(0);
    expect(charges.all()).toHaveLength(0);
    expect(mandates.allNotices()).toEqual([expect.objectContaining({ installmentId: A_1_DIA, code: 'fora_da_janela',
      message: expect.stringMatching(/Fora da janela do Pix Automático.*gere Pix ou boleto/u) })]);
  });

  it('a 1 dia já agendada antes (dentro da janela) → sem aviso', async () => {
    const { scheduler, seedInstallment, mandates, advance } = await setup();
    seedInstallment(A_9_DIAS, '2026-12-12');
    await scheduler.run(MANDATE_SCOPE);
    advance(8 * 24 * 3600_000); // hoje = 11/12: a parcela vence amanhã
    await scheduler.run(MANDATE_SCOPE);
    expect(mandates.allNotices()).toHaveLength(0);
  });

  it('reajuste acima do limite do DZ23 → não agenda e avisa "O valor passou do limite autorizado pelo cliente"', async () => {
    const { scheduler, seedInstallment, charges, mandates, automatico } = await setup({ maxAmountCents: 25_000 });
    seedInstallment(ACIMA, '2026-12-10', 32_000);
    await scheduler.run(MANDATE_SCOPE);
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico!.scheduled).toHaveLength(0);
    expect(charges.all()).toHaveLength(0);
    expect(mandates.allNotices()).toEqual([expect.objectContaining({ code: 'acima_do_limite', amountCents: 32_000,
      message: expect.stringContaining('O valor passou do limite autorizado pelo cliente (R$ 250,00)') })]);
  });

  it('mandato cancelado → para (nada agendado, nenhum aviso)', async () => {
    const { scheduler, seedInstallment, charges, mandates, automatico } = await setup({ mandateStatus: 'cancelada' });
    seedInstallment(A_9_DIAS, '2026-12-12');
    seedInstallment(A_1_DIA, '2026-12-04');
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico!.scheduled).toHaveLength(0);
    expect(charges.all()).toHaveLength(0);
    expect(mandates.allNotices()).toHaveLength(0);
  });

  it('parcela com outra cobrança viva (boleto) → não agenda Pix Automático por cima', async () => {
    const { scheduler, seedInstallment, charges, automatico } = await setup();
    seedInstallment(A_9_DIAS, '2026-12-12');
    await charges.insert(undefined, MANDATE_SCOPE, { id: '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d', installmentId: A_9_DIAS, kind: 'boleto_pix', provider: 'parceiro_asaas',
      simulated: true, amountCents: 30_000, dueDate: '2026-12-12', expiresAt: null, description: 'boleto', terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 },
      maxInstallments: null, payer: { name: 'X', document: null, email: null, phone: null, address: null }, publicTokenHash: 'f'.repeat(64), replacesChargeId: null,
      idempotencyKey: 'boleto-0001', createdBy: 'user-fin' });
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico!.scheduled).toHaveLength(0);
    expect(charges.all()).toHaveLength(1);
  });

  it('PSP sem resposta → a cobrança fica "criando" e a próxima rodada repete o MESMO pedido (mesmo id) e agenda', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextSchedule('PAYMENT_PROVIDER_TIMEOUT');
    const { scheduler, seedInstallment, charges, advance } = await setup({ automatico });
    seedInstallment(A_9_DIAS, '2026-12-12');
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ failed: 1, scheduled: 0 });
    expect(charges.all()[0]).toMatchObject({ status: 'criando' });
    advance(60_000);
    await scheduler.run(MANDATE_SCOPE); // menos de 2 min: não repete
    expect(automatico.scheduled).toHaveLength(1);
    advance(24 * 3600_000);
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ scheduled: 1 });
    expect(automatico.scheduled.map((call) => call.chargeId)).toEqual([mandateChargeId(A_9_DIAS), mandateChargeId(A_9_DIAS)]);
    expect(charges.all()).toEqual([expect.objectContaining({ status: 'ativa' })]);
  });

  it('PSP recusa de vez → cobrança "falhou" com a mensagem e aviso "recusado_pelo_psp"', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextSchedule('PAYMENT_PROVIDER_REJECTED', 422, 'O PSP do Pix recusou o pedido. Confira os dados da cobrança.');
    const { scheduler, seedInstallment, charges, mandates } = await setup({ automatico });
    seedInstallment(A_9_DIAS, '2026-12-12');
    await scheduler.run(MANDATE_SCOPE);
    expect(charges.all()[0]).toMatchObject({ status: 'falhou', outcomeUncertain: false, failureMessage: expect.stringContaining('recusou') });
    expect(mandates.allNotices()).toEqual([expect.objectContaining({ code: 'recusado_pelo_psp' })]);
  });

  it('F3-FIX6: credencial recusada (AUTH) não é recusa do PSP: fica "criando", mensagem honesta, sem aviso de recusa; corrigida, a próxima rodada agenda o MESMO pedido', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'O parceiro de cobrança recusou a chave de API da empresa.');
    const { scheduler, seedInstallment, charges, mandates, audits, advance } = await setup({ automatico });
    seedInstallment(A_9_DIAS, '2026-12-12');
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ failed: 1, scheduled: 0, notices: 0 });
    const pending = charges.all()[0]!;
    expect(pending).toMatchObject({ status: 'criando', outcomeUncertain: false, failureCode: 'PSP_INDISPONIVEL' });
    expect(pending.failureMessage).not.toMatch(/recusou o agendamento/u);
    expect(pending.failureMessage).toMatch(/nada foi agendado|tenta de novo/iu);
    expect(mandates.allNotices()).toEqual([]);
    expect(audits.map((event) => event.action)).not.toContain('charge.fail');
    advance(3 * 60_000);
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ scheduled: 1, failed: 0 });
    expect(automatico.scheduled.map((call) => call.chargeId)).toEqual([mandateChargeId(A_9_DIAS), mandateChargeId(A_9_DIAS)]);
    expect(charges.all()).toEqual([expect.objectContaining({ status: 'ativa', failureCode: null, failureMessage: null })]);
  });

  it('F3-FIX6: conexão sem configuração (NOT_CONFIGURED) até a parcela sair da janela → aviso "fora da janela" (não fica sem cobrança e sem aviso)', async () => {
    const automatico = new FakePixAutomatico();
    for (let round = 0; round < 10; round += 1) automatico.failNextSchedule('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Conexão do PSP sem configuração.');
    const { scheduler, seedInstallment, charges, mandates, advance } = await setup({ automatico });
    seedInstallment(A_9_DIAS, '2026-12-12');
    await scheduler.run(MANDATE_SCOPE);
    advance(24 * 3600_000);
    await scheduler.run(MANDATE_SCOPE);
    expect(charges.all()[0]).toMatchObject({ status: 'criando', failureCode: 'PSP_INDISPONIVEL' });
    expect(mandates.allNotices()).toEqual([]);
    advance(7 * 24 * 3600_000); // hoje = 11/12: vence amanhã, fora da janela
    await scheduler.run(MANDATE_SCOPE);
    expect(mandates.allNotices()).toEqual([expect.objectContaining({ installmentId: A_9_DIAS, code: 'fora_da_janela' })]);
    // A cobrança que nunca chegou ao PSP é encerrada (sem dúvida) e libera a parcela para Pix ou boleto.
    expect(charges.all()[0]).toMatchObject({ status: 'falhou', outcomeUncertain: false, failureCode: 'PSP_INDISPONIVEL' });
    expect(await charges.liveForInstallment(undefined, MANDATE_SCOPE, A_9_DIAS)).toBeNull();
  });

  it('sem PSP configurado → nada agendado, sem erro', async () => {
    const { scheduler, seedInstallment, charges } = await setup({ automatico: null });
    seedInstallment(A_9_DIAS, '2026-12-12');
    expect(await scheduler.run(MANDATE_SCOPE)).toEqual({ processed: 0, failed: 0, scheduled: 0, notices: 0 });
    expect(charges.all()).toHaveLength(0);
  });
});

describe('F3-FIX4: Pix Automático com a parcela relida e cobrança anterior encerrada', () => {
  it('(6.2) valor = aberto da parcela RELIDA na transação (pagamento parcial depois da leitura da rodada) — não cobra o valor antigo', async () => {
    const { scheduler, mandates, charges, automatico } = await setup();
    // A leitura da rodada (contrato) ainda vê 300,00 em aberto; a parcela, relida, já recebeu 100,00.
    mandates.seedContractInstallment(MANDATE_SCOPE, CONTRATO_DO_VENDEDOR, { installmentId: A_9_DIAS, dueDate: '2026-12-12', amountCents: 30_000, paidCents: 0, status: 'aberta' });
    charges.seedInstallment(MANDATE_SCOPE, chargeInstallment({ installmentId: A_9_DIAS, dueDate: '2026-12-12', amountCents: 30_000, paidCents: 10_000, status: 'parcial',
      number: 1, installmentsCount: 1, description: 'Contrato nº 42' }));
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ scheduled: 1, failed: 0 });
    expect(charges.all()).toEqual([expect.objectContaining({ id: mandateChargeId(A_9_DIAS), amountCents: 20_000 })]);
    expect(automatico!.scheduled).toEqual([expect.objectContaining({ amountCents: 20_000 })]);
  });

  it('(6.2) o teto do mandato vale para o valor relido: relido acima do teto → aviso, nada agendado', async () => {
    const { scheduler, mandates, charges, automatico } = await setup({ maxAmountCents: 25_000 });
    mandates.seedContractInstallment(MANDATE_SCOPE, CONTRATO_DO_VENDEDOR, { installmentId: A_9_DIAS, dueDate: '2026-12-12', amountCents: 20_000, paidCents: 0, status: 'aberta' });
    charges.seedInstallment(MANDATE_SCOPE, chargeInstallment({ installmentId: A_9_DIAS, dueDate: '2026-12-12', amountCents: 32_000, paidCents: 0, status: 'aberta',
      number: 1, installmentsCount: 1, description: 'Contrato nº 42' }));
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico!.scheduled).toHaveLength(0);
    expect(charges.all()).toHaveLength(0);
    expect(mandates.allNotices()).toEqual([expect.objectContaining({ code: 'acima_do_limite', amountCents: 32_000 })]);
  });

  it('(6.3) cobrança anterior CANCELADA da mesma parcela aberta → a rodada agenda uma nova (outro id), sem tocar na antiga', async () => {
    const { scheduler, seedInstallment, charges, automatico } = await setup();
    seedInstallment(A_9_DIAS, '2026-12-12');
    await scheduler.run(MANDATE_SCOPE);
    await charges.update(undefined, MANDATE_SCOPE, mandateChargeId(A_9_DIAS), 'ativa', { status: 'cancelada', cancelReason: 'Cancelada no PSP.',
      cancelledAt: MANDATE_NOW.toISOString(), cancelledBy: 'user-fin', updatedBy: 'user-fin' });
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ scheduled: 1, failed: 0 });
    const all = charges.all();
    expect(all).toHaveLength(2);
    expect(all.find((charge) => charge.id === mandateChargeId(A_9_DIAS))).toMatchObject({ status: 'cancelada' });
    const fresh = all.find((charge) => charge.id !== mandateChargeId(A_9_DIAS));
    expect(fresh).toMatchObject({ installmentId: A_9_DIAS, kind: 'pix_automatico', status: 'ativa', amountCents: 30_000 });
    expect(fresh!.id).toBe(mandateChargeId(A_9_DIAS, 1));
    expect(automatico!.scheduled.map((item) => item.chargeId)).toEqual([mandateChargeId(A_9_DIAS), mandateChargeId(A_9_DIAS, 1)]);
    // Rodar de novo não cria a terceira.
    expect(await scheduler.run(MANDATE_SCOPE)).toMatchObject({ scheduled: 0 });
    expect(charges.all()).toHaveLength(2);
  });

  it('(6.3) cobrança anterior EXPIRADA e a parcela já fora da janela → aviso "fora da janela" (não fica sem cobrança e sem aviso)', async () => {
    const { scheduler, seedInstallment, charges, mandates, advance } = await setup();
    seedInstallment(A_9_DIAS, '2026-12-12');
    await scheduler.run(MANDATE_SCOPE);
    await charges.update(undefined, MANDATE_SCOPE, mandateChargeId(A_9_DIAS), 'ativa', { status: 'expirada', updatedBy: 'sistema' });
    advance(8 * 24 * 3600_000); // hoje = 11/12: vence amanhã, fora da janela
    await scheduler.run(MANDATE_SCOPE);
    expect(mandates.allNotices()).toEqual([expect.objectContaining({ installmentId: A_9_DIAS, code: 'fora_da_janela' })]);
  });
});

describe('F3-E6: rotina do worker', () => {
  const ctx = { now: MANDATE_NOW, scope: MANDATE_SCOPE, logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    checkpoint: async () => undefined } as unknown as FinanceJobContext;

  it('nome, frequência diária e horário mínimo 9h; sem Pix ligado não faz nada', async () => {
    const job = createMandateChargesJob(() => null);
    expect(job).toMatchObject({ name: PIX_AUTOMATICO_JOB, everyMs: 24 * 60 * 60 * 1000, notBeforeHour: 9 });
    expect(PIX_AUTOMATICO_JOB).toBe('pix-automatico-agendamento');
    expect(await job.run(ctx)).toEqual({ processed: 0, failed: 0 });
  });

  it('devolve processados e falhas da rodada; configuração perigosa falha com código', async () => {
    const job = createMandateChargesJob(() => ({ scheduler: { run: async () => ({ processed: 3, failed: 1, scheduled: 2, notices: 0 }) } }));
    expect(await job.run(ctx)).toEqual({ processed: 3, failed: 1 });
    const broken = createMandateChargesJob(() => { throw new Error('PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION'); });
    await expect(broken.run(ctx)).rejects.toMatchObject({ code: 'PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION' });
  });
});
