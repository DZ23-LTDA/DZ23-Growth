import { describe, expect, it } from 'vitest';

import { MandateChargesScheduler, mandateChargeId } from '../api/src/payments/mandates/index.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { InMemoryPaymentWebhookRepository } from '../api/src/payments/webhooks/unapplied-payments.repository.js';
import { chargeInstallment } from './helpers/charges-fixtures.js';
import { buildSchedulerStores, CONTRATO_DO_VENDEDOR, FakePixAutomatico, fakeMandateRouter, MANDATE_NOW, MANDATE_SCOPE, MANDATE_SECRET } from './helpers/pix-mandates-fixtures.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PaymentProvider, ProviderCharge } from '../api/src/payments/payment-provider.port.js';

/*
 * F7-FILA-EXTERNA (R-F7-89) no Pix Automático: um agendamento que PODE ter saído é consultado pela referência antes
 * de qualquer outra coisa. Sem banco e sem rede; o PSP falso guarda o que recebeu. Hoje = 2026-12-03; a janela vai
 * de 05/12 a 13/12.
 */
const PARCELA = '09090909-0909-4909-8909-090909090909';
const MANDATO = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const VENCE = '2026-12-12';
const DIA = 24 * 3600_000;
const TXID = mandateChargeId(PARCELA).replace(/-/gu, '');

/** Guarda a cobrança e perde a resposta; responde (ou não) à consulta; cancela. */
class Psp extends FakePixAutomatico {
  readonly alive = new Map<string, ProviderCharge['status']>();
  readonly cancels: string[] = [];
  loseReplies = 0;
  silent = false;
  whileAnswering: (() => Promise<void>) | null = null;

  override async scheduleMandateCharge(input: Parameters<FakePixAutomatico['scheduleMandateCharge']>[0]): Promise<ProviderCharge> {
    const charge = await super.scheduleMandateCharge(input);
    if (!this.alive.has(charge.providerChargeId)) this.alive.set(charge.providerChargeId, 'ativa');
    await this.whileAnswering?.();
    if (this.loseReplies > 0) {
      this.loseReplies -= 1;
      throw new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
    }
    return charge;
  }

  override async getCharge(id: string): Promise<ProviderCharge> {
    if (this.silent) throw new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
    return { ...await super.getCharge(id), status: this.alive.get(id)! };
  }

  async cancelCharge(id: string): Promise<void> {
    this.cancels.push(id);
    if (this.silent) throw new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
    this.alive.set(id, 'cancelada');
  }
}

async function world(psp = new Psp()) {
  let now = MANDATE_NOW;
  const stores = buildSchedulerStores(() => now);
  const audits: Array<Omit<AuditEvent, 'scope'>> = [];
  await stores.mandates.insert(undefined, MANDATE_SCOPE, { id: MANDATO, contractId: CONTRATO_DO_VENDEDOR, partyId: 'aaaaaaaa-0000-4000-8000-000000000001',
    provider: 'pix_bcb', simulated: true, frequency: 'mensal', startDate: '2026-12-03', endDate: null, fixedAmountCents: null, maxAmountCents: null,
    idempotencyKey: 'mandato-duvida', createdBy: 'user-fin' });
  await stores.mandates.update(undefined, MANDATE_SCOPE, MANDATO, 'criando', { status: 'aguardando_autorizacao', providerMandateId: 'RR12345678202612030001',
    authorizationPayload: '00020101BRCODE', updatedBy: 'user-fin' });
  await stores.mandates.update(undefined, MANDATE_SCOPE, MANDATO, 'aguardando_autorizacao', { status: 'ativa', authorizedAt: MANDATE_NOW.toISOString(), updatedBy: 'sistema' });
  /** A parcela muda nos dois repositórios (contrato e cobrança leem a mesma tabela no banco). */
  const parcel = (change: { paidCents?: number; status?: 'aberta' | 'parcial' | 'paga' | 'cancelada'; dueDate?: string }) => {
    const row = { dueDate: VENCE, paidCents: 0, status: 'aberta' as const, ...change };
    stores.mandates.patchContractInstallment(MANDATE_SCOPE, CONTRATO_DO_VENDEDOR, PARCELA, row);
    stores.charges.seedInstallment(MANDATE_SCOPE, chargeInstallment({ installmentId: PARCELA, amountCents: 30_000, number: 1, installmentsCount: 1, description: 'Contrato nº 42', ...row }));
  };
  stores.seedInstallment(PARCELA, VENCE);
  const scheduler = new MandateChargesScheduler<unknown>({
    mandates: stores.mandates, charges: stores.charges, transaction: stores.transaction,
    router: { ...fakeMandateRouter(psp), byId: async () => psp as unknown as PaymentProvider },
    tokenSecret: MANDATE_SECRET, simulated: true, audit: async (_scope, event) => { audits.push(event); }, now: () => now,
  });
  return { ...stores, psp, scheduler, audits, parcel, run: () => scheduler.run(MANDATE_SCOPE), advance: (ms: number) => { now = new Date(now.getTime() + ms); },
    charge: (generation = 0) => stores.charges.all().find((item) => item.id === mandateChargeId(PARCELA, generation)),
    sentCents: () => psp.scheduled.map((item) => item.amountCents) };
}

/** Primeira rodada: o pedido chegou ao PSP e a resposta se perdeu. */
async function lost() {
  const w = await world();
  w.psp.loseReplies = 1;
  expect(await w.run()).toMatchObject({ failed: 1 });
  expect(w.charge()).toMatchObject({ status: 'criando' });
  w.advance(DIA);
  return w;
}

/** Primeira rodada: o pedido se perdeu no caminho e o PSP não o tem. */
async function lostBefore() {
  const w = await world();
  w.psp.failNextSchedule('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
  expect(await w.run()).toMatchObject({ failed: 1 });
  expect(w.psp.alive.size).toBe(0);
  w.advance(DIA);
  return w;
}

describe('Pix Automático: o agendamento que pode ter saído é consultado', () => {
  it('chegou lá sem resposta: a rodada seguinte acha pela referência e não manda outra vez, mesmo que o PSP fosse recusar', async () => {
    const w = await lost();
    w.psp.failNextSchedule('PAYMENT_PROVIDER_REJECTED', 422, 'recusado');
    expect(await w.run()).toMatchObject({ scheduled: 1, failed: 0 });
    expect(w.charge()).toMatchObject({ status: 'ativa', providerChargeId: TXID });
    expect(w.psp.scheduled).toHaveLength(1);
    expect(w.mandates.allNotices()).toEqual([]);
  });

  it.each([['PAYMENT_PROVIDER_REJECTED', 422], ['PIX_AUTOMATICO_WINDOW', 422]] as const)('PSP não responde à consulta e recusa a repetição (%s): segue em dúvida, sem aviso que mande cobrar de novo', async (code, status) => {
    const w = await lost();
    w.psp.silent = true;
    w.psp.failNextSchedule(code, status, 'recusado');
    expect(await w.run()).toMatchObject({ failed: 1 });
    expect(w.charge()).toMatchObject({ status: 'criando' });
    expect(w.mandates.allNotices()).toEqual([]);
  });

  it('o PSP responde que não existe e recusa a repetição: aí sim "falhou", com aviso', async () => {
    const w = await lostBefore();
    w.psp.failNextSchedule('PAYMENT_PROVIDER_REJECTED', 422, 'recusado');
    await w.run();
    expect(w.charge()).toMatchObject({ status: 'falhou' });
    expect(w.mandates.allNotices()).toEqual([expect.objectContaining({ code: 'recusado_pelo_psp' })]);
  });
});

describe('Pix Automático: a parcela mudou entre a tentativa e a rodada seguinte', () => {
  it('recebeu uma parte e a antiga existe no PSP: a antiga é cancelada lá e a nova sai pelo que falta', async () => {
    const w = await lost();
    w.parcel({ paidCents: 10_000, status: 'parcial' });
    await w.run();
    expect(w.psp.cancels).toEqual([TXID]);
    expect(w.charge()).toMatchObject({ status: 'cancelada', providerChargeId: TXID });
    expect(w.sentCents()).toEqual([30_000, 20_000]);
    expect(w.charge(1)).toMatchObject({ status: 'ativa', amountCents: 20_000 });
  });

  it('recebeu uma parte e a antiga não existe no PSP: só a do valor que falta é mandada', async () => {
    const w = await lostBefore();
    w.parcel({ paidCents: 10_000, status: 'parcial' });
    await w.run();
    expect(w.sentCents()).toEqual([30_000, 20_000]);
    expect(w.charge()).toMatchObject({ status: 'cancelada', providerChargeId: null });
    expect(w.charge(1)).toMatchObject({ status: 'ativa', amountCents: 20_000 });
  });

  it('recebeu uma parte e o PSP não responde: nada é mandado e a dúvida continua', async () => {
    const w = await lost();
    w.psp.silent = true;
    w.parcel({ paidCents: 10_000, status: 'parcial' });
    expect(await w.run()).toMatchObject({ failed: 1 });
    expect(w.sentCents()).toEqual([30_000]);
    expect(w.charge()).toMatchObject({ status: 'criando' });
    // Quando ele volta a responder, resolve.
    w.psp.silent = false;
    w.advance(DIA);
    await w.run();
    expect(w.psp.cancels).toEqual([TXID]);
    expect(w.charge(1)).toMatchObject({ status: 'ativa', amountCents: 20_000 });
  });

  it.each(['paga', 'cancelada'] as const)('parcela %s por outro caminho: a que existe no PSP é achada e cancelada lá', async (status) => {
    const w = await lost();
    w.parcel({ status, ...(status === 'paga' ? { paidCents: 30_000 } : {}) });
    await w.run();
    expect(w.psp.cancels).toEqual([TXID]);
    expect(w.charge()).toMatchObject({ status: 'cancelada', providerChargeId: TXID });
    expect(w.psp.scheduled).toHaveLength(1);
    expect(w.audits.filter((event) => event.action === 'charge.cancel')).toHaveLength(1);
  });

  it('parcela paga enquanto o PSP respondia: a que acabou de sair é cancelada', async () => {
    const w = await world();
    w.psp.whileAnswering = async () => { w.parcel({ status: 'paga', paidCents: 30_000 }); };
    await w.run();
    expect(w.psp.cancels).toEqual([TXID]);
    expect(w.charge()).toMatchObject({ status: 'cancelada' });
  });

  it('o cancelamento no PSP falha: a cobrança fica ativa com o id dele, e a rotina de retentativa a pega', async () => {
    const w = await world();
    w.psp.whileAnswering = async () => { w.psp.silent = true; w.parcel({ dueDate: '2026-12-11' }); };
    expect(await w.run()).toMatchObject({ failed: 1 });
    expect(w.charge()).toMatchObject({ status: 'ativa', providerChargeId: TXID });
    const pending = new InMemoryPaymentWebhookRepository();
    pending.seedCharge(MANDATE_SCOPE, { id: mandateChargeId(PARCELA), installmentId: PARCELA, provider: 'pix_bcb', kind: 'pix_automatico', providerChargeId: TXID, amountCents: 30_000, dueDate: VENCE });
    pending.seedInstallmentState(MANDATE_SCOPE, PARCELA, { status: 'aberta', dueDate: '2026-12-11', documentStatus: 'ativo' });
    expect(await pending.listCancelPending(undefined, MANDATE_SCOPE, 50)).toEqual([expect.objectContaining({ installmentId: PARCELA, reason: 'parcela_reprogramada' })]);
    // Na data certa e com o valor em aberto, nada a cancelar.
    pending.seedInstallmentState(MANDATE_SCOPE, PARCELA, { status: 'aberta', dueDate: VENCE, documentStatus: 'ativo', openCents: 30_000 });
    expect(await pending.listCancelPending(undefined, MANDATE_SCOPE, 50)).toEqual([]);
  });

  it('recebeu uma parte enquanto o PSP respondia e o cancelamento falha: a rotina de retentativa pega o débito do valor antigo', async () => {
    const w = await world();
    w.psp.whileAnswering = async () => { w.psp.silent = true; w.parcel({ paidCents: 10_000, status: 'parcial' }); };
    expect(await w.run()).toMatchObject({ failed: 1 });
    expect(w.charge()).toMatchObject({ status: 'ativa', providerChargeId: TXID, amountCents: 30_000 });
    const pending = new InMemoryPaymentWebhookRepository();
    pending.seedCharge(MANDATE_SCOPE, { id: mandateChargeId(PARCELA), installmentId: PARCELA, provider: 'pix_bcb', kind: 'pix_automatico', providerChargeId: TXID, amountCents: 30_000, dueDate: VENCE });
    pending.seedInstallmentState(MANDATE_SCOPE, PARCELA, { status: 'parcial', dueDate: VENCE, documentStatus: 'ativo', openCents: 20_000 });
    expect(await pending.listCancelPending(undefined, MANDATE_SCOPE, 50)).toEqual([expect.objectContaining({ installmentId: PARCELA, reason: 'parcela_valor_mudou' })]);
  });

  it('caiu antes de mandar e a parcela recebeu uma parte: o valor antigo nunca sai', async () => {
    const w = await world();
    w.psp.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    await w.run();
    w.advance(DIA);
    w.parcel({ paidCents: 10_000, status: 'parcial' });
    await w.run();
    expect(w.sentCents()).toEqual([30_000, 20_000]);
    expect([...w.psp.alive.keys()]).toEqual([mandateChargeId(PARCELA, 1).replace(/-/gu, '')]);
  });
});

describe('Pix Automático: a dúvida que saiu da janela, ou perdeu o mandato, não fica esquecida', () => {
  it('fora da janela e o PSP não a tem: a parcela é liberada e ganha o aviso', async () => {
    const w = await lostBefore();
    w.advance(7 * DIA); // 11/12: vence amanhã
    await w.run();
    expect(w.charge()).toMatchObject({ status: 'cancelada' });
    expect(w.mandates.allNotices()).toEqual([expect.objectContaining({ code: 'fora_da_janela' })]);
  });

  it('fora da janela e o PSP a tem: fica ativa e sem aviso', async () => {
    const w = await lost();
    w.advance(7 * DIA);
    await w.run();
    expect(w.charge()).toMatchObject({ status: 'ativa', providerChargeId: TXID });
    expect(w.mandates.allNotices()).toEqual([]);
  });

  it('mandato cancelado com a dúvida aberta: a cobrança que existe no PSP é registrada', async () => {
    const w = await lost();
    await w.mandates.update(undefined, MANDATE_SCOPE, MANDATO, 'ativa', { status: 'cancelada', cancelledAt: MANDATE_NOW.toISOString(), cancelReason: 'teste', updatedBy: 'sistema' });
    await w.run();
    expect(w.charge()).toMatchObject({ status: 'ativa', providerChargeId: TXID });
  });
});