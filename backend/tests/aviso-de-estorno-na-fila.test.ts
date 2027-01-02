import { describe, expect, it, vi } from 'vitest';

import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';

/*
 * REQ-F3-020/022, sem banco e sem rede: o aviso de estorno é guardado antes de ser registrado, fica à vista enquanto não for e vale uma vez
 * só (reenvio do provedor, rotina, clique duplo ou aviso fora de ordem). O valor informado é o TOTAL já estornado da cobrança.
 */
const AT = '2026-12-03T14:00:00.000Z';
const HOUR = 3600_000;

async function fixture(options: { amountCents?: number } = {}) {
  const amountCents = options.amountCents ?? 40_000;
  let clock = WEBHOOK_NOW;
  const h = await buildWebhookHarness({ now: () => clock });
  const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents }]);
  const charge = h.charge(h.scopes.a, installmentId!, { amountCents });
  const person: Array<Omit<AuditEvent, 'scope'>> = [];
  const send = (event: PaymentWebhookEvent) => h.service.handle('parceiro', webhookBody([event], { payment: { id: charge.providerChargeId } }), goodHeaders);
  const remote = (over: Record<string, unknown>) => h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'cancelada', ...over } as never);
  return {
    h, charge, installmentId: installmentId!, person, send, remote,
    at: (ms: number) => { clock = new Date(WEBHOOK_NOW.getTime() + ms); },
    pay: async (paidCents = amountCents) => {
      h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents, paidAt: AT });
      await send({ eventId: 'evt_pago', type: 'charge.paid', providerChargeId: charge.providerChargeId, paidCents, paidAt: AT });
    },
    refund: (eventId: string, refundedTotalCents?: number | null, refundPending?: boolean) => send({ eventId, type: 'charge.refunded', providerChargeId: charge.providerChargeId, occurredAt: AT,
      ...(refundedTotalCents === undefined ? {} : { refundedTotalCents }), ...(refundPending === undefined ? {} : { refundPending }) } as PaymentWebhookEvent),
    breakOnce: () => vi.spyOn(h.repository, 'insertUnapplied').mockRejectedValueOnce(Object.assign(new Error('fora do ar'), { code: '57P01' })),
    refunds: () => h.repository.allUnapplied().filter((row) => row.reason === 'estorno_no_provedor').map((row) => row.amountCents),
    stopped: () => h.service.listRefundNotices(h.scopes.a),
    retry: (id: string, scope = h.scopes.a, checked = false) => h.service.retryRefundNotice({ actorId: 'user-fin', audit: async (event) => { person.push(event); } }, scope, id, { checked }),
    due: (days: number) => { clock = new Date(WEBHOOK_NOW.getTime() + days * 24 * HOUR); return h.service.reapplyRefundNotices(h.scopes.a); },
  };
}

describe('aviso de estorno na fila (REQ-F3-020/022)', () => {
  it('estorno que falhou ao ser registrado fica à vista e a rotina registra uma vez; o reenvio do provedor não repete', async () => {
    const f = await fixture();
    await f.pay();
    f.breakOnce();
    await expect(f.refund('evt_estorno', 40_000)).rejects.toThrow();
    expect(f.refunds()).toEqual([]);
    expect(await f.stopped()).toMatchObject([{ chargeId: f.charge.id, reason: 'falha', amountCents: 40_000, attempts: 1 }]);
    expect(f.h.events.events.get('parceiro_asaas\u0000evt_estorno')).toMatchObject({ status: 'falhou' });
    f.at(HOUR);
    expect(await f.h.service.reapplyRefundNotices(f.h.scopes.a)).toMatchObject({ checked: 1, applied: 1, failed: 0 });
    expect(f.h.events.events.get('parceiro_asaas\u0000evt_estorno')).toMatchObject({ status: 'processado' });
    expect(await f.refund('evt_estorno', 40_000)).toEqual({ status: 'duplicado' });
    expect(await f.h.service.reapplyRefundNotices(f.h.scopes.a)).toMatchObject({ checked: 0 });
    expect(f.refunds()).toEqual([40_000]);
    expect(await f.stopped()).toEqual([]);
    expect(f.h.audits.filter((event) => event.action === 'charge.refunded')).toHaveLength(1);
  });

  it('o provedor reenvia antes da rotina: registra no reenvio e a fila fecha', async () => {
    const f = await fixture();
    await f.pay();
    f.breakOnce();
    await f.refund('evt_estorno', 40_000).catch(() => undefined);
    expect(await f.refund('evt_estorno', 40_000)).toEqual({ status: 'processado' });
    f.at(HOUR);
    expect(await f.h.service.reapplyRefundNotices(f.h.scopes.a)).toMatchObject({ checked: 0 });
    expect(f.refunds()).toEqual([40_000]);
  });

  it('continua na fila por mais que falhe: nunca sai sozinho sem registro', async () => {
    const f = await fixture();
    await f.pay();
    const broken = vi.spyOn(f.h.repository, 'insertUnapplied').mockRejectedValue(new Error('fora do ar'));
    await f.refund('evt_estorno', 40_000).catch(() => undefined);
    for (const day of [1, 31, 400]) {
      f.at(day * 24 * HOUR);
      expect(await f.h.service.reapplyRefundNotices(f.h.scopes.a)).toMatchObject({ failed: 1 });
    }
    expect(await f.stopped()).toMatchObject([{ attempts: 4, reason: 'falha' }]);
    broken.mockRestore();
    f.at(401 * 24 * HOUR);
    expect(await f.h.service.reapplyRefundNotices(f.h.scopes.a)).toMatchObject({ applied: 1 });
    expect(f.refunds()).toEqual([40_000]);
  });

  it('dois estornos parciais da mesma cobrança: cada um entra com o seu valor; repetido e fora de ordem não somam', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    await f.refund('evt_2', 25_000);
    await f.refund('evt_1_de_novo', 10_000);
    await f.refund('evt_2_de_novo', 25_000);
    expect(f.refunds()).toEqual([10_000, 15_000]);
    await f.refund('evt_total');
    expect(f.refunds()).toEqual([10_000, 15_000, 15_000]);
    expect(f.h.audits.filter((event) => event.action === 'charge.refunded')).toHaveLength(3);
  });

  it('o segundo estorno parcial chega enquanto o primeiro está na fila: a soma é a que o provedor informou', async () => {
    const f = await fixture();
    await f.pay();
    f.breakOnce();
    await f.refund('evt_1', 10_000).catch(() => undefined);
    await f.refund('evt_2', 25_000);
    f.at(HOUR);
    await f.h.service.reapplyRefundNotices(f.h.scopes.a);
    expect(f.refunds()).toEqual([25_000]);
    expect(await f.stopped()).toEqual([]);
  });

  it('estorno antes da baixa: fica registrado e, quando o pagamento entra com multa, completa até o que foi pago', async () => {
    const f = await fixture();
    await f.refund('evt_estorno');
    expect(f.refunds()).toEqual([40_000]);
    await f.pay(40_800);
    expect(f.refunds()).toEqual([40_000, 800]);
    await f.refund('evt_estorno_2');
    expect(f.refunds()).toEqual([40_000, 800]);
  });

  it('estorno parcial antes da baixa fica só com a parte informada', async () => {
    const f = await fixture();
    await f.refund('evt_parcial', 5_000);
    await f.pay();
    expect(f.refunds()).toEqual([5_000]);
    expect(await f.h.settlements(f.h.scopes.a, f.installmentId)).toHaveLength(1);
  });

  it('parcial sem o valor: fica à vista; tentar de novo pergunta ao provedor e registra só o que ele informar', async () => {
    const f = await fixture();
    await f.pay();
    expect(await f.refund('evt_sem_valor', null)).toEqual({ status: 'processado' });
    expect(f.refunds()).toEqual([]);
    const [notice] = await f.stopped();
    expect(notice).toMatchObject({ reason: 'sem_valor', amountCents: null, chargeAmountCents: 40_000 });
    f.h.provider.remote.delete(f.charge.providerChargeId);
    expect(await f.retry(notice!.id)).toEqual({ state: 'pendente', reason: 'sem_resposta' });
    f.remote({ refundedCents: 0 });
    expect(await f.retry(notice!.id)).toEqual({ state: 'pendente', reason: 'sem_valor' });
    f.remote({ refundedCents: 7_000 });
    expect(await f.retry(notice!.id)).toEqual({ state: 'registrado', reason: null });
    expect(f.refunds()).toEqual([7_000]);
    // Já registrado: devolve a situação, sem perguntar de novo nem gravar outro pedido.
    const calls = f.h.provider.getChargeCalls.length;
    expect(await f.retry(notice!.id)).toEqual({ state: 'registrado', reason: null });
    expect(f.h.provider.getChargeCalls).toHaveLength(calls);
    expect(f.person.map((event) => event.action)).toEqual(Array(3).fill('charge.refund_notice_retried'));
  });

  it('segundo estorno parcial em processamento: o concluído entra já, o aviso continua aberto e a diferença entra quando o provedor concluir', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    expect(await f.refund('evt_2', 10_000, true)).toEqual({ status: 'processado' });
    expect(f.refunds()).toEqual([10_000]);
    expect(await f.stopped()).toMatchObject([{ reason: 'em_processamento', amountCents: null, overdue: false }]);
    f.remote({ refundedCents: 10_000, refundPending: true });
    expect(await f.due(1)).toMatchObject({ checked: 1, applied: 0, failed: 0 });
    expect(await f.stopped()).toMatchObject([{ reason: 'em_processamento' }]);
    f.remote({ refundedCents: 15_000, refundPending: false });
    expect(await f.due(2)).toMatchObject({ applied: 1 });
    expect(f.refunds()).toEqual([10_000, 5_000]);
    expect(await f.stopped()).toEqual([]);
  });

  it('primeiro aviso já com um concluído e um em processamento: registra o concluído na hora', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000, true);
    expect(f.refunds()).toEqual([10_000]);
    f.remote({ refundedCents: 15_000, refundPending: false });
    await f.due(1);
    expect(f.refunds()).toEqual([10_000, 5_000]);
    expect(await f.stopped()).toEqual([]);
  });

  it('estorno em processamento que o provedor cancelou: o aviso fecha sem valor a mais', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', null, true);
    f.remote({ refundPending: false });
    expect(await f.due(1)).toMatchObject({ applied: 1 });
    expect(f.refunds()).toEqual([]);
    expect(await f.stopped()).toEqual([]);
  });

  it('o provedor deixa de listar os estornos: sem resposta clara, o aviso não fecha', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000, true);
    f.remote({});
    await f.due(1);
    expect(await f.stopped()).toHaveLength(1);
  });

  it('aviso sem valor com outro estorno já registrado: não fecha com o total antigo; a diferença entra quando o provedor informar, mesmo meses depois', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    await f.refund('evt_2', null);
    f.remote({ refundedCents: 10_000, refundPending: false });
    for (const day of [1, 30]) expect(await f.due(day)).toMatchObject({ checked: 1, applied: 0, failed: 0 });
    expect(await f.stopped()).toMatchObject([{ reason: 'sem_valor', overdue: true }]);
    f.remote({ refundedCents: 25_000, refundPending: false });
    await f.due(90);
    expect(f.refunds()).toEqual([10_000, 15_000]);
    expect(await f.stopped()).toEqual([]);
  });

  it('passado o prazo, a pessoa que conferiu no provedor encerra; antes dele, ou com estorno ainda em processamento, não', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    await f.refund('evt_2', null);
    const [notice] = await f.stopped();
    await expect(f.retry(notice!.id, f.h.scopes.a, true)).rejects.toMatchObject({ statusCode: 409, code: 'REFUND_NOTICE_TOO_EARLY' });
    expect(f.person).toEqual([]);
    f.at(8 * 24 * HOUR);
    f.remote({ refundedCents: 10_000, refundPending: true });
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'pendente', reason: 'em_processamento' });
    // O que o provedor já informar entra antes de encerrar.
    f.remote({ refundedCents: 12_000 });
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'registrado', reason: null });
    expect(f.refunds()).toEqual([10_000, 2_000]);
    expect(f.person.map((event) => event.action)).toEqual(Array(2).fill('charge.refund_notice_checked'));
  });

  it('conexão desligada não prende o aviso: passado o prazo, quem conferiu encerra', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    await f.refund('evt_2', null);
    const [notice] = await f.stopped();
    f.at(8 * 24 * HOUR);
    f.h.provider.remote.delete(f.charge.providerChargeId);
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'registrado', reason: null });
    expect(f.refunds()).toEqual([10_000]);
  });

  it('total informado maior que o pago: nada entra até uma pessoa ver; com o valor corrigido no provedor, entra só ele', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    expect(await f.refund('evt_2', 99_999_999)).toEqual({ status: 'processado' });
    expect(f.refunds()).toEqual([10_000]);
    expect(await f.stopped()).toMatchObject([{ reason: 'valor_maior_que_o_pago', amountCents: 99_999_999, chargeAmountCents: 40_000 }]);
    // Sem resposta do provedor continua à vista com o mesmo motivo.
    f.h.provider.remote.delete(f.charge.providerChargeId);
    await f.due(1);
    f.remote({ refundedCents: 40_001 });
    await f.due(2);
    expect(await f.stopped()).toMatchObject([{ reason: 'valor_maior_que_o_pago', attempts: 3 }]);
    expect(f.refunds()).toEqual([10_000]);
    f.remote({ refundedCents: 12_000 });
    await f.due(3);
    expect(f.refunds()).toEqual([10_000, 2_000]);
    expect(await f.stopped()).toEqual([]);
  });

  it('total maior que o pago: a pessoa que conferiu encerra sem esperar o prazo, e entra no máximo o que foi pago', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 40_100);
    const [notice] = await f.stopped();
    f.remote({ refundedCents: 40_100 });
    expect(await f.retry(notice!.id)).toEqual({ state: 'pendente', reason: 'valor_maior_que_o_pago' });
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'registrado', reason: null });
    expect(f.refunds()).toEqual([40_000]);
    expect(f.person.at(-1)).toMatchObject({ action: 'charge.refund_notice_checked', summary: expect.stringContaining('maior que o pago'), before: { refundTotalCents: 40_100 } });
    const calls = f.h.provider.getChargeCalls.length;
    await f.due(60);
    expect(f.h.provider.getChargeCalls).toHaveLength(calls);
  });

  it('estorno com multa que chega antes da baixa: espera o pagamento e entra inteiro', async () => {
    const f = await fixture();
    await f.refund('evt_1', 40_800);
    expect(f.refunds()).toEqual([]);
    await f.pay(40_800);
    f.h.provider.remote.delete(f.charge.providerChargeId);
    await f.due(1);
    expect(f.refunds()).toEqual([40_800]);
    expect(await f.stopped()).toEqual([]);
  });

  it('aviso sem valor cujo total aparece maior que o pago: quem ia encerrar vê o motivo antes', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', null);
    const [notice] = await f.stopped();
    f.at(8 * 24 * HOUR);
    f.remote({ refundedCents: 50_000 });
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'pendente', reason: 'valor_maior_que_o_pago' });
    expect(f.refunds()).toEqual([]);
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'registrado', reason: null });
    expect(f.refunds()).toEqual([40_000]);
  });

  const closedByPerson = async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    await f.refund('evt_2', null);
    const [notice] = await f.stopped();
    f.at(8 * 24 * HOUR);
    f.remote({ refundedCents: 10_000, refundPending: false });
    expect(await f.retry(notice!.id, f.h.scopes.a, true)).toEqual({ state: 'registrado', reason: null });
    return { f, id: notice!.id, calls: () => f.h.provider.getChargeCalls.length };
  };

  it('aviso encerrado por pessoa: o provedor continua sendo perguntado, e o valor que aparecer depois entra uma vez, com trilha', async () => {
    const { f, calls } = await closedByPerson();
    const before = calls();
    f.at(8 * 24 * HOUR + HOUR);
    await f.h.service.reapplyRefundNotices(f.h.scopes.a);
    expect(calls()).toBe(before);
    expect(await f.due(9)).toMatchObject({ checked: 1, applied: 0, failed: 0 });
    f.remote({ refundedCents: 10_000, refundPending: true });
    await f.due(10);
    expect(await f.stopped()).toEqual([]);
    f.remote({ refundedCents: 25_000, refundPending: false });
    expect(await f.due(20)).toMatchObject({ checked: 1, applied: 1, failed: 0 });
    expect(f.refunds()).toEqual([10_000, 15_000]);
    expect(f.h.audits.filter((event) => event.action === 'charge.refund_notice_reopened')).toHaveLength(1);
    const after = calls();
    expect(await f.due(90)).toMatchObject({ checked: 0 });
    expect(calls()).toBe(after);
    expect(f.refunds()).toEqual([10_000, 15_000]);
  });

  it('aviso encerrado por pessoa: um total maior que o pago volta para a tela, sem entrar', async () => {
    const { f } = await closedByPerson();
    f.remote({ refundedCents: 70_000 });
    await f.due(9);
    expect(f.refunds()).toEqual([10_000]);
    expect(await f.stopped()).toMatchObject([{ reason: 'valor_maior_que_o_pago' }]);
  });

  it('aviso encerrado por pessoa: com o valor pago já todo devolvido, um total maior não abre o aviso de novo', async () => {
    const { f } = await closedByPerson();
    await f.refund('evt_total', 40_000);
    f.remote({ refundedCents: 70_000 });
    expect(await f.due(9)).toMatchObject({ checked: 1, applied: 0, failed: 0 });
    expect(f.refunds()).toEqual([10_000, 30_000]);
    expect(await f.stopped()).toEqual([]);
  });

  it('aviso encerrado por pessoa: pergunta cada vez mais espaçado, não para com o provedor fora e termina em 180 dias', async () => {
    const { f, calls } = await closedByPerson();
    const before = calls();
    f.h.provider.remote.delete(f.charge.providerChargeId);
    expect(await f.due(9)).toMatchObject({ failed: 1, errors: [expect.any(String)] });
    expect(await f.stopped()).toEqual([]);
    f.remote({ refundedCents: 10_000, refundPending: false });
    for (let day = 10; day <= 400; day += 1) await f.due(day);
    expect(calls() - before).toBe(11);
    expect(f.refunds()).toEqual([10_000]);
  });

  it('a trilha do estorno de parte do valor diz quanto voltou e não manda desfazer a baixa; a do valor todo manda', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_1', 10_000);
    await f.refund('evt_total');
    const [partial, whole] = f.h.audits.filter((event) => event.action === 'charge.refunded').map((event) => event.summary);
    expect(partial).toMatch(/R\$\s*100,00 de R\$\s*400,00.*A baixa continua/u);
    expect(partial).not.toMatch(/estorne a baixa/iu);
    expect(whole).toMatch(/R\$\s*300,00.*estorne a baixa no Financeiro/u);
  });

  it('estorno de cobrança que o DZ23 não conhece: guardado uma vez, com o código do provedor e o valor, para a administração', async () => {
    const f = await fixture();
    const event = { eventId: 'evt_x', type: 'charge.refunded', providerChargeId: 'pay_desconhecida', occurredAt: AT, refundedTotalCents: 5_000 } as PaymentWebhookEvent;
    expect(await f.send(event)).toEqual({ status: 'ignorado' });
    expect(await f.send(event)).toEqual({ status: 'duplicado' });
    expect(f.h.repository.unknownRefunds).toEqual([{ provider: 'parceiro_asaas', providerChargeId: 'pay_desconhecida', eventId: 'evt_x', refundTotalCents: 5_000 }]);
    await f.send({ eventId: 'evt_y', type: 'charge.cancelled', providerChargeId: 'pay_desconhecida', occurredAt: AT });
    expect(f.h.repository.unknownRefunds).toHaveLength(1);
  });

  it('aviso de outra empresa, inexistente ou malformado: a mesma resposta 404 e nada muda', async () => {
    const f = await fixture();
    await f.pay();
    await f.refund('evt_sem_valor', null);
    const [notice] = await f.stopped();
    expect(await f.h.service.listRefundNotices(f.h.scopes.b)).toEqual([]);
    for (const [id, scope] of [[notice!.id, f.h.scopes.b], ['99999999-9999-4999-8999-999999999999', f.h.scopes.a], ['x', f.h.scopes.a]] as const) {
      await expect(f.retry(id, scope)).rejects.toMatchObject({ statusCode: 404, code: 'PAYMENT_NOTICE_NOT_FOUND' });
    }
    expect(f.person).toEqual([]);
  });
});
