import { describe, expect, it } from 'vitest';

import { MandateChargesScheduler, mandateChargeId } from '../api/src/payments/mandates/index.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { buildSchedulerStores, FakePixAutomatico, fakeMandateRouter, MANDATE_NOW, MANDATE_SCOPE, MANDATE_SECRET } from './helpers/pix-mandates-fixtures.js';

/*
 * F3-FIX7b, achado A (CRÍTICO, auditoria DeepSeek lote 7): Pix Automático com a sequência
 * "conexão com o PSP falhou (PSP_INDISPONIVEL)" → "nova tentativa SEM RESPOSTA (timeout)". A segunda tentativa
 * pode ter chegado ao PSP; antes, a marca PSP_INDISPONIVEL da primeira ficava gravada e, quando a parcela saía da
 * janela, a cobrança era encerrada como 'falhou' (e o aviso mandava gerar Pix/boleto → risco de cobrar em dobro).
 * Agora cada tentativa limpa a marca; só fica marcada (e só pode ser encerrada) a cobrança cujas tentativas
 * TODAS pararam na conexão.
 */
const PARCELA = '09090909-0909-4909-8909-090909090909';
const semResposta = async (): Promise<never> => { throw new PaymentProviderError('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta'); };

async function world(automatico: FakePixAutomatico) {
  let now = MANDATE_NOW;
  const stores = buildSchedulerStores(() => now);
  const mandateId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
  await stores.mandates.insert(undefined, MANDATE_SCOPE, { id: mandateId, contractId: '55555555-5555-4555-8555-555555555555', partyId: 'aaaaaaaa-0000-4000-8000-000000000001',
    provider: 'pix_bcb', simulated: true, frequency: 'mensal', startDate: '2026-12-03', endDate: null, fixedAmountCents: null, maxAmountCents: null,
    idempotencyKey: 'mandato-fix7b-a', createdBy: 'user-fin' });
  await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'criando', { status: 'aguardando_autorizacao', providerMandateId: 'RR12345678202612030001',
    authorizationPayload: '00020101BRCODE', updatedBy: 'user-fin' });
  await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'aguardando_autorizacao', { status: 'ativa', authorizedAt: MANDATE_NOW.toISOString(), updatedBy: 'sistema' });
  const scheduler = new MandateChargesScheduler<unknown>({
    mandates: stores.mandates, charges: stores.charges, transaction: stores.transaction, router: fakeMandateRouter(automatico),
    tokenSecret: MANDATE_SECRET, simulated: true, audit: async () => undefined, now: () => now,
  });
  stores.seedInstallment(PARCELA, '2026-12-12');
  return { ...stores, scheduler, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

describe('F3-FIX7b achado A: conexão falhou e depois a tentativa ficou SEM RESPOSTA', () => {
  it('a 2ª tentativa limpa a marca PSP_INDISPONIVEL; fora da janela a cobrança NÃO é encerrada como "falhou" (pode ter chegado ao PSP)', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    automatico.failNextSchedule('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
    const w = await world(automatico);
    await w.scheduler.run(MANDATE_SCOPE);
    expect(w.charges.all()[0]).toMatchObject({ id: mandateChargeId(PARCELA), status: 'criando', failureCode: 'PSP_INDISPONIVEL' });
    w.advance(3 * 60_000);
    await w.scheduler.run(MANDATE_SCOPE);
    expect(automatico.scheduled).toHaveLength(2);
    // F3-FIX9 (item 9): a dúvida da tentativa sem resposta é a AUSÊNCIA da marca PSP_INDISPONIVEL (o job do Pix
    // Automático não usa outcomeUncertain: fica false em toda gravação dele — conferido aqui para não mudar calado).
    expect(w.charges.all()[0]).toMatchObject({ status: 'criando', failureCode: null, outcomeUncertain: false });
    w.advance(8 * 24 * 3600_000); // vence amanhã: fora da janela
    // A mesma falha da última tentativa enfileirada, como no caso "todas AUTH": a diferença de desfecho vem da marca.
    automatico.failNextSchedule('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
    automatico.getCharge = semResposta; // F7: a rodada agora pergunta pela referência; aqui o PSP não responde
    await w.scheduler.run(MANDATE_SCOPE);
    // Fora da janela não há nova tentativa (a falha enfileirada fica sem uso): o desfecho vem só da marca.
    expect(automatico.scheduled).toHaveLength(2);
    expect(w.charges.all()[0]!.status).not.toBe('falhou');
    expect(w.charges.all()[0]).toMatchObject({ status: 'criando', failureCode: null });
  });

  it('todas as tentativas pararam na conexão (AUTH → AUTH): continua marcada e, fora da janela, é encerrada (sem dúvida) como antes', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    const w = await world(automatico);
    await w.scheduler.run(MANDATE_SCOPE);
    w.advance(3 * 60_000);
    await w.scheduler.run(MANDATE_SCOPE);
    expect(w.charges.all()[0]).toMatchObject({ status: 'criando', failureCode: 'PSP_INDISPONIVEL' });
    w.advance(8 * 24 * 3600_000);
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    await w.scheduler.run(MANDATE_SCOPE);
    expect(automatico.scheduled).toHaveLength(2);
    expect(w.charges.all()[0]).toMatchObject({ status: 'falhou', outcomeUncertain: false, failureCode: 'PSP_INDISPONIVEL' });
  });

  it('timeout primeiro e depois conexão recusada: a dúvida da 1ª continua (sem marca), nunca vira "falhou"', async () => {
    const automatico = new FakePixAutomatico();
    automatico.failNextSchedule('PAYMENT_PROVIDER_TIMEOUT', 504, 'sem resposta');
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    const w = await world(automatico);
    await w.scheduler.run(MANDATE_SCOPE);
    w.advance(3 * 60_000);
    await w.scheduler.run(MANDATE_SCOPE);
    expect(w.charges.all()[0]).toMatchObject({ status: 'criando', failureCode: null, outcomeUncertain: false });
    w.advance(8 * 24 * 3600_000);
    automatico.failNextSchedule('PAYMENT_PROVIDER_AUTH', 502, 'chave recusada');
    automatico.getCharge = semResposta;
    await w.scheduler.run(MANDATE_SCOPE);
    // Fora da janela não há nova tentativa (a falha enfileirada fica sem uso): o desfecho vem só da marca.
    expect(automatico.scheduled).toHaveLength(2);
    expect(w.charges.all()[0]).toMatchObject({ status: 'criando' });
    expect(w.charges.all()[0]!.status).not.toBe('falhou');
  });
});
