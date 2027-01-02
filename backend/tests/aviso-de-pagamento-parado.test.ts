import { describe, expect, it } from 'vitest';

import { PAYMENT_RECHECK_MAX_AGE_MS } from '../api/src/payments/webhooks/payment-webhook.service.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';

/*
 * REQ-F3-020/022, sem banco e sem rede: o aviso "pago" que não virou baixa fica na fila de reconsulta, aparece como parado e uma pessoa
 * autorizada manda perguntar de novo ao provedor. A baixa é a de sempre (uma por cobrança), com a trilha de quem pediu.
 */
const DAY = 24 * 3600_000;
const paid = (providerChargeId: string): PaymentWebhookEvent => ({ eventId: 'evt_parado_1', type: 'charge.paid', providerChargeId, paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z' });

async function fixture() {
  let clock = WEBHOOK_NOW;
  const h = await buildWebhookHarness({ now: () => clock });
  const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
  const charge = h.charge(h.scopes.a, installmentId!);
  const person: Array<Omit<AuditEvent, 'scope'>> = [];
  const confirmed = () => h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z' });
  return {
    h, charge, installmentId: installmentId!, person, confirmed,
    at: (ms: number) => { clock = new Date(WEBHOOK_NOW.getTime() + ms); },
    notice: () => h.service.handle('parceiro', webhookBody([paid(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders),
    retry: (scope = h.scopes.a, id = charge.id) => h.service.retryStoppedNotice({ actorId: 'user-fin', audit: async (event) => { person.push(event); } }, scope, id),
  };
}

describe('aviso de pagamento parado (REQ-F3-020/022)', () => {
  it('aviso que falhou ao ser aplicado entra na fila de reconsulta; a rotina dá a baixa uma vez quando o provedor confirma', async () => {
    const f = await fixture();
    await expect(f.notice()).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    expect(f.h.repository.recheckState(f.h.scopes.a, f.charge.id)).toMatchObject({ attempts: 0, resolution: null });
    f.confirmed();
    f.at(3600_000);
    expect(await f.h.service.recheckPending(f.h.scopes.a)).toMatchObject({ settled: 1, failed: 0 });
    // O provedor repete o aviso depois: nada em dobro.
    await f.notice();
    expect(await f.h.settlements(f.h.scopes.a, f.installmentId)).toHaveLength(1);
  });

  it('o que falha aparece com o motivo; passado o prazo fica parado e só da própria empresa', async () => {
    const f = await fixture();
    await f.notice().catch(() => undefined);
    expect(await f.h.service.listStoppedNotices(f.h.scopes.a)).toEqual([]);
    f.at(3600_000);
    await f.h.service.recheckPending(f.h.scopes.a);
    expect(await f.h.service.listStoppedNotices(f.h.scopes.a)).toMatchObject([{ chargeId: f.charge.id, state: 'tentando', reason: 'sem_resposta', attempts: 1, amountCents: 40_000 }]);
    f.at(PAYMENT_RECHECK_MAX_AGE_MS + DAY);
    await f.h.service.recheckPending(f.h.scopes.a);
    expect(await f.h.service.listStoppedNotices(f.h.scopes.a)).toMatchObject([{ state: 'parado', reason: 'sem_resposta', attempts: 2, nextCheckAt: null }]);
    expect(await f.h.service.listStoppedNotices(f.h.scopes.b)).toEqual([]);
  });

  it('tentar de novo: pergunta ao provedor, dá a baixa uma vez, com a trilha de quem pediu; repetir não faz outra', async () => {
    const f = await fixture();
    await f.notice().catch(() => undefined);
    f.at(PAYMENT_RECHECK_MAX_AGE_MS + DAY);
    await f.h.service.recheckPending(f.h.scopes.a);
    f.confirmed();
    expect(await f.retry()).toEqual({ state: 'pago', reason: null });
    const calls = f.h.provider.getChargeCalls.length;
    expect(await f.retry()).toEqual({ state: 'pago', reason: null });
    expect(f.h.provider.getChargeCalls).toHaveLength(calls);
    expect(f.person).toHaveLength(1);
    expect(await f.h.settlements(f.h.scopes.a, f.installmentId)).toHaveLength(1);
    expect(f.h.audits.filter((event) => event.action === 'charge.paid')).toHaveLength(1);
    expect(f.person[0]).toMatchObject({ action: 'charge.payment_recheck_retried', recordId: f.charge.id, before: { state: 'parado', reason: 'sem_resposta' } });
    expect(await f.h.service.listStoppedNotices(f.h.scopes.a)).toEqual([]);
  });

  it('tentar de novo sem confirmação: nada de baixa, volta a ficar parado com o motivo novo', async () => {
    const f = await fixture();
    await f.notice().catch(() => undefined);
    f.at(PAYMENT_RECHECK_MAX_AGE_MS + DAY);
    await f.h.service.recheckPending(f.h.scopes.a);
    expect(await f.retry()).toEqual({ state: 'parado', reason: 'sem_resposta' });
    f.h.provider.remote.set(f.charge.providerChargeId, { providerChargeId: f.charge.providerChargeId, status: 'ativa' });
    expect(await f.retry()).toEqual({ state: 'parado', reason: 'nao_confirmado' });
    f.h.provider.remote.set(f.charge.providerChargeId, { providerChargeId: f.charge.providerChargeId, status: 'cancelada' });
    expect(await f.retry()).toEqual({ state: 'encerrado', reason: null });
    expect(await f.h.settlements(f.h.scopes.a, f.installmentId)).toHaveLength(0);
  });

  it('cobrança de outra empresa, sem aviso ou com id malformado → a mesma resposta 404', async () => {
    const f = await fixture();
    await f.notice().catch(() => undefined);
    for (const [scope, id] of [[f.h.scopes.b, f.charge.id], [f.h.scopes.a, '99999999-9999-4999-8999-999999999999'], [f.h.scopes.a, 'x']] as const) {
      await expect(f.retry(scope, id)).rejects.toMatchObject({ statusCode: 404, code: 'PAYMENT_NOTICE_NOT_FOUND' });
    }
    expect(f.person).toEqual([]);
  });
});
