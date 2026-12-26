import { afterEach, describe, expect, it } from 'vitest';

import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { DIA, HORA, assinaturaEvento, avisar, contestacao, estorno, faturaPaga, segBilling } from './helpers/billing-stripe-events.js';

/*
 * O acesso depende da situação do pagamento. Tudo pela rota HTTP real do aviso (POST /api/webhooks/stripe) e lido pela licença do servidor
 * (GET /api/license/status), com a MESMA sessão aberta o tempo todo.
 */
type Context = Awaited<ReturnType<typeof buildTestApp>>;
let context: Context | undefined;
const PERIODO_ATUAL = { stripeSubscriptionId: 'sub_seg_1', invoiceId: 'in_0', periodEnd: new Date(Date.now() + 25 * DIA).toISOString() };

async function abrir(options: Parameters<typeof segBilling>[0] = {}) {
  const seg = segBilling({ payments: { pi_1: PERIODO_ATUAL }, ...options });
  context = await buildTestApp({}, { billing: seg.billing, licenseGate: 'real', ...accessTestMemberData() });
  return { app: context.app, ...seg };
}
async function licenca(app: Context['app']) {
  const response = await sendAs(app, 'dono-1', { method: 'GET', url: '/api/license/status' });
  expect(response.statusCode).toBe(200);
  return (response.json() as { data: { allowed: boolean; reasonCode: string } }).data;
}
afterEach(async () => { await context?.close(); context = undefined; });

describe('estorno, contestação e cancelamento tiram o acesso', () => {
  it('estorno total → a mesma sessão perde o acesso no pedido seguinte', async () => {
    const { app } = await abrir();
    expect((await licenca(app)).allowed).toBe(true);
    const aviso = await avisar(app, estorno({}));
    expect(aviso.statusCode).toBe(200);
    expect(await licenca(app)).toMatchObject({ allowed: false, reasonCode: 'BILLING_LICENSE_PAYMENT_REVERSED' });
  });

  it('contestação no cartão → revoga na abertura; ganha pela empresa do DZ23, volta; perdida, continua sem acesso', async () => {
    const { app } = await abrir();
    const t0 = Date.now() - HORA;
    await avisar(app, contestacao({ at: t0 }));
    expect((await licenca(app)).allowed).toBe(false);
    await avisar(app, contestacao({ type: 'charge.dispute.closed', status: 'won', at: t0 + 60_000 }));
    expect((await licenca(app)).allowed).toBe(true);
    // A abertura atrasada (mais antiga que o encerramento) não muda o resultado.
    await avisar(app, contestacao({ at: t0 }));
    expect((await licenca(app)).allowed).toBe(true);
    await avisar(app, contestacao({ type: 'charge.dispute.closed', status: 'lost', at: t0 + 120_000 }));
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('pagamento ANTIGO que chega depois do estorno não devolve o acesso; nem o "active" da Stripe', async () => {
    const { app } = await abrir();
    const refundAt = Date.now() - HORA;
    await avisar(app, estorno({ at: refundAt }));
    await avisar(app, faturaPaga({ invoice: 'in_0', at: refundAt - DIA }));
    expect((await licenca(app)).allowed).toBe(false);
    // Aviso novo de uma fatura paga ANTES do estorno: vale o instante do pagamento, não o do aviso.
    await avisar(app, faturaPaga({ invoice: 'in_velha', at: Date.now(), paidAt: refundAt - DIA, periodEnd: Date.now() + 20 * DIA }));
    expect((await licenca(app)).allowed).toBe(false);
    await avisar(app, assinaturaEvento({ status: 'active' }));
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('aviso fora de ordem — o estorno chega ANTES do aviso do pagamento estornado', async () => {
    const { app } = await abrir({ status: 'past_due' });
    const refundAt = Date.now() - HORA;
    await avisar(app, estorno({ at: refundAt }));
    await avisar(app, faturaPaga({ invoice: 'in_0', at: refundAt - 60_000 }));
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('estornar o valor cheio e pagar uma fatura avulsa pequena não devolve o acesso', async () => {
    const { app } = await abrir();
    await avisar(app, estorno({ at: Date.now() - HORA }));
    await avisar(app, faturaPaga({ invoice: 'in_pequena', amount: 100, reason: 'subscription_update' }));
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('quem volta a pagar de verdade recupera o acesso', async () => {
    const { app } = await abrir();
    await avisar(app, estorno({ at: Date.now() - HORA }));
    expect((await licenca(app)).allowed).toBe(false);
    await avisar(app, faturaPaga({ invoice: 'in_nova' }));
    expect((await licenca(app)).allowed).toBe(true);
  });

  it('estorno parcial mantém o acesso; parciais que somam o total revogam', async () => {
    const { app } = await abrir();
    const t0 = Date.now() - HORA;
    await avisar(app, estorno({ at: t0, refunded: 3_000 }));
    expect((await licenca(app)).allowed).toBe(true);
    await avisar(app, estorno({ at: t0 + 60_000, refunded: 7_990 }));
    expect((await licenca(app)).allowed).toBe(false);
    // O parcial antigo reenviado com outro id não "diminui" o estorno.
    await avisar(app, estorno({ at: t0, refunded: 3_000 }));
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('estorno total de fatura já substituída por outra paga: não tira o acesso, não mexe na renovação e fica registrado', async () => {
    const paradas: string[] = [];
    const { app, repository } = await abrir({ paradas });
    // A fatura nova (período que termina depois) foi paga ANTES do estorno da antiga.
    await avisar(app, faturaPaga({ invoice: 'in_1', at: Date.now() - DIA, periodEnd: Date.now() + 55 * DIA }));
    expect((await avisar(app, estorno({}))).statusCode).toBe(200);
    expect((await licenca(app)).allowed).toBe(true);
    expect(paradas).toEqual([]);
    expect(await repository.listPaymentMovements('sub_seg_1')).toContainEqual(expect.objectContaining({ kind: 'refund', blocks: true, invoiceId: 'in_0' }));
  });

  it('se a fatura que substituiu também for estornada, o acesso cai', async () => {
    const { app } = await abrir({ payments: { pi_1: PERIODO_ATUAL, pi_2: { ...PERIODO_ATUAL, invoiceId: 'in_1', periodEnd: new Date(Date.now() + 55 * DIA).toISOString() } } });
    await avisar(app, faturaPaga({ invoice: 'in_1', at: Date.now() - DIA, periodEnd: Date.now() + 55 * DIA }));
    await avisar(app, estorno({}));
    await avisar(app, estorno({ charge: 'ch_2', intent: 'pi_2' }));
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('a renovação na Stripe para no estorno total e na contestação perdida; parcial e contestação aberta não param', async () => {
    const paradas: string[] = [];
    const { app } = await abrir({ paradas });
    const t0 = Date.now() - HORA;
    await avisar(app, estorno({ at: t0, refunded: 3_000 }));
    await avisar(app, contestacao({ at: t0 + 1_000 }));
    expect(paradas).toEqual([]);
    await avisar(app, contestacao({ type: 'charge.dispute.closed', status: 'lost', at: t0 + 2_000 }));
    expect(paradas).toEqual(['sub_seg_1']);
    await context?.close();
    const outra: string[] = [];
    const total = await abrir({ paradas: outra });
    await avisar(total.app, estorno({}));
    expect(outra).toEqual(['sub_seg_1']);
  });

  it('volta a pagar de verdade na mesma assinatura: o servidor pede para renovar de novo; pagamento antigo não pede', async () => {
    const retomadas: string[] = [];
    const { app } = await abrir({ retomadas });
    const at = Date.now() - HORA;
    await avisar(app, estorno({ at }));
    await avisar(app, faturaPaga({ invoice: 'in_0', at: at - DIA }));
    expect(retomadas).toEqual([]);
    await avisar(app, faturaPaga({ invoice: 'in_nova' }));
    expect((await licenca(app)).allowed).toBe(true);
    expect(retomadas).toEqual(['sub_seg_1']);
  });

  it('estorno e pagamento novo ao mesmo tempo: quem pagou termina com a renovação ligada', async () => {
    const ordem: string[] = [];
    let pagamento: Promise<unknown> | undefined;
    const { app } = await abrir({
      paradas: { push: () => ordem.push('parou') } as unknown as string[],
      retomadas: { push: () => ordem.push('retomou') } as unknown as string[],
      // O pagamento chega enquanto o pedido de parar ainda não foi atendido.
      aoParar: async () => {
        pagamento = avisar(app, faturaPaga({ invoice: 'in_nova' })).then((resposta) => { expect(resposta.statusCode).toBe(200); });
        await Promise.race([pagamento, new Promise((resolve) => { setTimeout(resolve, 150); })]);
      },
    });
    expect((await avisar(app, estorno({ at: Date.now() - HORA }))).statusCode).toBe(200);
    await pagamento;
    expect((await licenca(app)).allowed).toBe(true);
    expect(ordem).toEqual(['parou', 'retomou']);
  });

  it('refund.failed que chega antes do estorno: 503 (a Stripe reenvia) e, depois do estorno, o acesso volta', async () => {
    const { app } = await abrir();
    const t0 = Date.now() - HORA;
    const devolvido = {
      id: 'evt_refund_failed_cedo', type: 'refund.failed', created: Math.floor((t0 + 60_000) / 1000),
      data: { object: { id: 're_1', object: 'refund', amount: 7_990, currency: 'brl', charge: 'ch_1', payment_intent: 'pi_1', status: 'failed', metadata: {} } },
    };
    expect((await avisar(app, devolvido)).statusCode).toBe(503);
    await avisar(app, estorno({ at: t0 }));
    expect((await licenca(app)).allowed).toBe(false);
    expect((await avisar(app, devolvido)).statusCode).toBe(200);
    expect((await licenca(app)).allowed).toBe(true);
  });

  it.each([['encerrada primeiro', true], ['encerrada depois', false]])('contestação ganha no mesmo segundo de outra atualização (%s): vale o encerramento', async (_nome, primeiro) => {
    const { app } = await abrir();
    const at = Date.now() - HORA;
    const ganha = contestacao({ type: 'charge.dispute.closed', status: 'won', at });
    const aberta = contestacao({ type: 'charge.dispute.updated', status: 'under_review', at });
    for (const aviso of primeiro ? [ganha, aberta] : [aberta, ganha]) expect((await avisar(app, aviso)).statusCode).toBe(200);
    expect((await licenca(app)).allowed).toBe(true);
  });

  it('sem estorno nem contestação, o pagamento do mês não pergunta nada à Stripe', async () => {
    const retomadas: string[] = [];
    const { app } = await abrir({ retomadas });
    await avisar(app, faturaPaga({ invoice: 'in_1' }));
    expect(retomadas).toEqual([]);
  });

  it('a Stripe não responde ao pedido de parar: o acesso cai assim mesmo, 503, e o reenvio para a cobrança', async () => {
    const paradas: string[] = [];
    let fora = true;
    const { app } = await abrir({ paradas, paradaFora: () => fora });
    const event = estorno({ id: 'evt_parada' });
    expect((await avisar(app, event)).statusCode).toBe(503);
    expect((await licenca(app)).allowed).toBe(false);
    fora = false;
    expect((await avisar(app, event)).statusCode).toBe(200);
    expect(paradas).toEqual(['sub_seg_1']);
  });

  it('estorno de cortesia de um mês que já acabou não tira o mês pago em curso', async () => {
    const { app } = await abrir({ payments: { pi_1: { ...PERIODO_ATUAL, periodEnd: new Date(Date.now() - 5 * DIA).toISOString() } } });
    await avisar(app, estorno({}));
    expect((await licenca(app)).allowed).toBe(true);
  });

  it('aviso repetido (mesmo id) não aplica de novo; estorno que o banco devolveu (refund.failed) libera', async () => {
    const { app } = await abrir();
    const t0 = Date.now() - HORA;
    const event = estorno({ id: 'evt_repetido', at: t0 });
    expect((await avisar(app, event)).json()).toMatchObject({ data: { status: 'processed' } });
    expect((await avisar(app, event)).json()).toMatchObject({ data: { status: 'duplicate' } });
    expect((await licenca(app)).allowed).toBe(false);
    await avisar(app, {
      id: 'evt_refund_failed', type: 'refund.failed', created: Math.floor((t0 + 60_000) / 1000),
      data: { object: { id: 're_1', object: 'refund', amount: 7_990, currency: 'brl', charge: 'ch_1', payment_intent: 'pi_1', status: 'failed', metadata: {} } },
    });
    expect((await licenca(app)).allowed).toBe(true);
  });

  it('assinatura errada → 400 e nada muda; aviso de outra conta (Connect) → não processa', async () => {
    const { app } = await abrir();
    const falso = await avisar(app, estorno({}), 'whsec_outro');
    expect(falso.statusCode).toBe(400);
    expect((await licenca(app)).allowed).toBe(true);
    const outraConta = await avisar(app, { ...estorno({}), account: 'acct_de_outro' });
    expect(outraConta.json()).toMatchObject({ data: { processed: false, reasonCode: 'STRIPE_WEBHOOK_OTHER_ACCOUNT' } });
    expect((await licenca(app)).allowed).toBe(true);
    // E uma fatura "paga" vinda de outra conta não promove ninguém.
    await avisar(app, estorno({ at: Date.now() - HORA }));
    await avisar(app, { ...faturaPaga({ invoice: 'in_x' }), account: 'acct_de_outro' });
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('a Stripe fora do ar na hora de achar a assinatura: 503 (a Stripe reenvia) e o reenvio revoga', async () => {
    let fora = true;
    const { app } = await abrir({ leitorFora: () => fora });
    const event = estorno({ id: 'evt_503' });
    expect((await avisar(app, event)).statusCode).toBe(503);
    fora = false;
    expect((await avisar(app, event)).statusCode).toBe(200);
    expect((await licenca(app)).allowed).toBe(false);
  });

  it('cobrança que não é de assinatura do DZ23 não mexe em ninguém e fica registrada', async () => {
    const { app } = await abrir();
    const aviso = await avisar(app, estorno({ intent: 'pi_desconhecido' }));
    expect(aviso.json()).toMatchObject({ data: { processed: false, reasonCode: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' } });
    expect((await licenca(app)).allowed).toBe(true);
  });

  it('estorno sem ligação com assinatura fica pendente e o reenvio, já com a ligação, tira o acesso', async () => {
    const payments: Record<string, typeof PERIODO_ATUAL> = {};
    const { app, repository } = await abrir({ payments });
    const event = estorno({ id: 'evt_sem_ligacao', intent: 'pi_atrasado' });
    const pendencia = () => repository.getWebhookEvent('evt_sem_ligacao');
    for (let vez = 0; vez < 2; vez += 1) {
      expect((await avisar(app, event)).json()).toMatchObject({ data: { processed: false, status: 'failed', reasonCode: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' } });
      expect(await pendencia()).toMatchObject({ status: 'received', errorCode: 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' });
    }
    expect((await licenca(app)).allowed).toBe(true);
    payments.pi_atrasado = PERIODO_ATUAL;
    expect((await avisar(app, event)).json()).toMatchObject({ data: { processed: true } });
    expect((await licenca(app)).allowed).toBe(false);
    expect((await pendencia())?.status).toBe('processed');
    expect((await pendencia())?.errorCode).toBeUndefined();
  });

  it('cancelamento revoga na hora e um "updated" antigo não reabre; atraso só vale pela carência', async () => {
    const { app } = await abrir();
    await avisar(app, assinaturaEvento({ type: 'customer.subscription.deleted', status: 'canceled' }));
    expect(await licenca(app)).toMatchObject({ allowed: false, reasonCode: 'BILLING_LICENSE_CANCELED' });
    await avisar(app, assinaturaEvento({ status: 'active', at: Date.now() - HORA }));
    expect((await licenca(app)).allowed).toBe(false);
    await context?.close();
    const atrasada = await abrir({ status: 'past_due', extra: { gracePeriodEndsAt: new Date(Date.now() - 1_000).toISOString() } });
    expect(await licenca(atrasada.app)).toMatchObject({ allowed: false, reasonCode: 'BILLING_LICENSE_PAST_DUE' });
  });

  it('quem perdeu a assinatura lê e exporta os próprios dados, mas não grava', async () => {
    const { app } = await abrir();
    await avisar(app, estorno({}));
    const ler = await sendAs(app, 'dono-1', { method: 'GET', url: '/api/parties?role=customer' });
    expect(ler.statusCode).toBe(200);
    const gravar = await sendAs(app, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Pessoa Teste' } });
    expect(gravar.statusCode).toBe(402);
    expect(errorCode(gravar.body)).toBe('BILLING_LICENSE_REQUIRED');
    const exportar = await sendAs(app, 'dono-1', { method: 'POST', url: '/api/reports/exports', payload: {} });
    expect(exportar.statusCode).not.toBe(402);
    expect([ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY]).toEqual(['tenant_1', 'company-1']);
  });
});
