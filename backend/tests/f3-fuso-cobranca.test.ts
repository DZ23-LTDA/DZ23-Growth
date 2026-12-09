import { describe, expect, it } from 'vitest';

import { ChargesService, InMemoryChargesRepository } from '../api/src/payments/charges/index.js';
import { CHARGES_SCOPE, FakePaymentProvider, PARCELA_DO_VENDEDOR, chargeInstallment, fakePaymentRouter } from './helpers/charges-fixtures.js';

import type { ChargeContext } from '../api/src/payments/charges/index.js';

/*
 * F3-FUSO: a cobrança nova calcula "devido hoje" (multa e juros a partir do dia seguinte ao vencimento) no fuso da
 * EMPRESA. Relógio: 11/12/2026 04h30 UTC = 10/12 23h30 em Rio Branco = 11/12 01h30 em São Paulo. Parcela de R$ 400,00
 * vencendo em 10/12 (quinta, dia útil), multa 2 %, juros 1 % ao mês.
 */
const NOW = new Date('2026-12-11T04:30:00.000Z');

function service(timeZone: string | undefined) {
  const repository = new InMemoryChargesRepository({ now: () => NOW });
  repository.seedCompany(CHARGES_SCOPE, 'Empresa A Ltda');
  repository.seedInstallment(CHARGES_SCOPE, chargeInstallment(timeZone ? { timeZone } : {}));
  return new ChargesService({ backend: { repository, publicScope: repository, transaction: async (_scope, work) => work(undefined) },
    router: fakePaymentRouter(new FakePaymentProvider()), publicBaseUrl: 'https://app.dz23.test', tokenSecret: 's'.repeat(40), now: () => NOW });
}

const context: ChargeContext = { actorId: 'user-fin', audit: async () => undefined, authorize: () => undefined };

describe('F3-FUSO: cobrança no fuso da empresa', () => {
  it('Rio Branco às 23h30 do vencimento: boleto pelo valor em dia, sem multa nem juros, vencendo no próprio dia 10', async () => {
    const { charge } = await service('America/Rio_Branco').create(context, CHARGES_SCOPE, { installmentId: PARCELA_DO_VENDEDOR, kind: 'boleto_pix', idempotencyKey: 'fuso-0001' });
    expect(charge).toMatchObject({ amountCents: 40_000, dueDate: '2026-12-10' });
  });

  it('São Paulo no mesmo instante (já dia 11): vencido → multa de 2 % e juros de 1 dia', async () => {
    const { charge } = await service('America/Sao_Paulo').create(context, CHARGES_SCOPE, { installmentId: PARCELA_DO_VENDEDOR, kind: 'boleto_pix', idempotencyKey: 'fuso-0002' });
    expect(charge.amountCents).toBe(40_000 + 800 + 13);
    expect(charge.dueDate).toBe('2026-12-11');
  });

  it('sem fuso informado vale America/Sao_Paulo', async () => {
    const { charge } = await service(undefined).create(context, CHARGES_SCOPE, { installmentId: PARCELA_DO_VENDEDOR, kind: 'boleto_pix', idempotencyKey: 'fuso-0003' });
    expect(charge.amountCents).toBeGreaterThan(40_000);
  });
});
