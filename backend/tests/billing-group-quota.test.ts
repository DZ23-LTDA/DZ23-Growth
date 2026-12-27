import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { InMemoryBillingRepository, LicenseService, PlanLimitService, createBillingPlansFromEnv } from '../api/src/billing/index.js';
import { PLAN_LIMITS } from '../shared/src/plan-matrix.js';

import type { BillingPlanCode, BillingSubscription } from '../api/src/billing/index.js';
import type { AppEnv } from '../api/src/config/env.js';

/*
 * Empresa adicional do grupo usa a assinatura de quem paga, e a cota do plano é uma só: somar empresas não multiplica o plano.
 * A soma de pessoas e números do grupo e a corrida pelo último lugar no Postgres estão em billing-movements-trial.integration.
 */
const HORA = 3_600_000;
const DIA = 24 * HORA;
const matriz = { tenantId: 't1', companyId: 'matriz' };
const filial = { tenantId: 't1', companyId: 'filial' };
const loja = { tenantId: 't1', companyId: 'loja' };
const alheia = { tenantId: 't2', companyId: 'alheia' };

type Assinatura = Partial<BillingSubscription> & { companyId: string; plan?: BillingPlanCode };
function grupo(...assinaturas: Assinatura[]) {
  const plans = createBillingPlansFromEnv({} as AppEnv);
  const now = new Date().toISOString();
  const repository = new InMemoryBillingRepository({
    plans,
    subscriptions: assinaturas.map(({ plan = 'starter', ...item }) => ({
      id: randomUUID(), tenantId: 't1', billingCustomerId: randomUUID(), planId: plans.find((each) => each.code === plan)!.id, status: 'active',
      interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 25 * DIA).toISOString(), cancelAtPeriodEnd: false, createdAt: now, updatedAt: now, ...item,
    })),
  });
  return { repository, limits: new PlanLimitService(repository), licenses: new LicenseService(repository) };
}
const notas = 'fiscalDocumentsPerMonth' as const;
const maximo = PLAN_LIMITS.starter[notas];
const cheia = { code: 'PLAN_LIMIT_REACHED', statusCode: 402 };
const semLicenca = { code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 };

describe('empresa adicional usa a assinatura do grupo', () => {
  it('a licença vale para ela em qualquer conferência, e a de outro grupo não', async () => {
    const { licenses } = grupo({ companyId: 'matriz', plan: 'business' });
    expect(await licenses.validateLicense(filial)).toMatchObject({ allowed: true, planCode: 'business' });
    expect(await licenses.validateLicense(alheia)).toMatchObject({ allowed: false, reasonCode: 'BILLING_LICENSE_NOT_FOUND' });
  });

  it('quem tem assinatura própria responde por ela: cancelada, não usa a do grupo', async () => {
    const { licenses, limits } = grupo({ companyId: 'matriz', plan: 'business' }, { companyId: 'filial', status: 'canceled' });
    expect(await licenses.validateLicense(filial)).toMatchObject({ allowed: false, reasonCode: 'BILLING_LICENSE_CANCELED' });
    expect((await licenses.evaluateWriteAccess(filial)).allowed).toBe(false);
    await expect(limits.consume({ ...filial, key: notas })).rejects.toMatchObject(semLicenca);
    // A outra adicional, que nunca teve assinatura própria, continua coberta.
    expect((await licenses.evaluateWriteAccess(loja)).allowed).toBe(true);
  });

  it('a soma das empresas do grupo bate no limite do plano; a devolução volta para a conta do grupo', async () => {
    const { limits } = grupo({ companyId: 'matriz' });
    await limits.consume({ ...matriz, key: notas, amount: maximo - 2 });
    await limits.consume({ ...filial, key: notas });
    await limits.consume({ ...loja, key: notas });
    for (const scope of [matriz, filial, loja]) {
      expect(await limits.monthlyUsage({ ...scope, key: notas })).toBe(maximo);
      await expect(limits.assertMonthlyAvailable({ ...scope, key: notas })).rejects.toMatchObject(cheia);
      await expect(limits.consume({ ...scope, key: notas })).rejects.toMatchObject(cheia);
    }
    await limits.refund({ ...filial, key: notas });
    await limits.consume({ ...loja, key: notas });
    await expect(limits.consume({ ...filial, key: notas })).rejects.toMatchObject(cheia);
  });

  it('último lugar da cota disputado por duas empresas ao mesmo tempo: só uma passa', async () => {
    const { limits } = grupo({ companyId: 'matriz' });
    await limits.consume({ ...matriz, key: notas, amount: maximo - 1 });
    const saidas = await Promise.allSettled([filial, loja].map((scope) => limits.consume({ ...scope, key: notas })));
    expect(saidas.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('o armazenamento também é um só, e apagar o arquivo devolve o espaço do grupo', async () => {
    const { limits } = grupo({ companyId: 'matriz' });
    const bytes = PLAN_LIMITS.starter.storageGb * 1024 ** 3;
    const expiresAt = new Date(Date.now() + HORA);
    await limits.reserveStorage({ ...filial, resourceKey: 'asset:1', bytes, expiresAt });
    await expect(limits.reserveStorage({ ...matriz, resourceKey: 'asset:2', bytes: 1024, expiresAt })).rejects.toMatchObject(cheia);
    await limits.releaseStorage({ ...filial, resourceKey: 'asset:1' });
    await limits.reserveStorage({ ...matriz, resourceKey: 'asset:2', bytes: 1024, expiresAt });
    expect(await limits.storageUsageKib(loja)).toBe(1);
  });

  it('usuários: a vaga ocupada em outra empresa do grupo conta', async () => {
    const { limits, repository } = grupo({ companyId: 'matriz', plan: 'professional' });
    const vagas = PLAN_LIMITS.professional.users;
    vi.spyOn(repository, 'groupUsage').mockResolvedValue(vagas - 1);
    await limits.withCountedLimit({ ...filial, key: 'users' }, async (assertRoom) => {
      await expect(assertRoom(0)).resolves.toBeUndefined();
      await expect(assertRoom(1)).rejects.toMatchObject(cheia);
    });
    await expect(limits.assertCanAdd({ ...filial, key: 'users', current: 1 })).rejects.toMatchObject(cheia);
    expect(repository.groupUsage).toHaveBeenCalledWith(expect.objectContaining({ ...filial, payerCompanyId: 'matriz', kind: 'users', exemptRoles: ['accountant'] }));
  });

  it('empresa com assinatura própria não divide a cota, e a adicional pesa só na que a cobre', async () => {
    const { limits, repository } = grupo({ companyId: 'loja' }, { companyId: 'matriz' });
    await limits.consume({ ...matriz, key: notas, amount: maximo });
    await limits.consume({ ...loja, key: notas, amount: maximo - 1 });
    await limits.consume({ ...filial, key: notas });
    expect(await limits.monthlyUsage({ ...loja, key: notas })).toBe(maximo);
    vi.spyOn(repository, 'groupUsage').mockResolvedValue(99);
    await expect(limits.assertCanAdd({ ...matriz, key: 'users', current: 0 })).resolves.toBeUndefined();
    await expect(limits.assertCanAdd({ ...loja, key: 'users', current: 0 })).rejects.toMatchObject(cheia);
  });
});

describe('sem assinatura: concluir o que existe segue; emitir de novo não', () => {
  it('devolução e nova tentativa passam, dentro da cota do plano que a empresa tinha', async () => {
    const { limits } = grupo({ companyId: 'matriz', status: 'canceled', canceledAt: new Date(Date.now() - DIA).toISOString() });
    for (const scope of [matriz, filial]) {
      await expect(limits.consume({ ...scope, key: notas })).rejects.toMatchObject(semLicenca);
      await expect(limits.assertMonthlyAvailable({ ...scope, key: notas })).rejects.toMatchObject(semLicenca);
      await expect(limits.assertMonthlyAvailable({ ...scope, key: notas, concludesExisting: true })).resolves.toBeUndefined();
    }
    await limits.consume({ ...matriz, key: notas, amount: maximo, concludesExisting: true });
    await expect(limits.consume({ ...filial, key: notas, concludesExisting: true })).rejects.toMatchObject(cheia);
    await expect(grupo().limits.consume({ ...matriz, key: notas, concludesExisting: true })).rejects.toMatchObject(semLicenca);
  });

  it('quando o acesso acabou, em cada situação', async () => {
    const now = new Date('2026-12-20T12:00:00.000Z');
    const em = (dias: number) => new Date(now.getTime() + dias * DIA).toISOString();
    const casos: Array<[string, Partial<BillingSubscription>, string | undefined]> = [
      ['em dia', { currentPeriodEnd: em(5) }, undefined],
      ['cancelada na hora', { status: 'canceled', canceledAt: em(-2), currentPeriodEnd: em(5) }, em(-2)],
      ['cancelada no fim do período', { status: 'canceled', cancelAtPeriodEnd: true, canceledAt: em(-20), currentPeriodEnd: em(-1), lastStripeEventAt: em(-0.5) }, em(-1)],
      ['pagamento estornado', { paymentReversedAt: em(-3), currentPeriodEnd: em(5) }, em(-3)],
      ['teste vencido', { status: 'trialing', trialEndsAt: em(-4), currentPeriodEnd: em(5) }, em(-4)],
      ['período vencido', { currentPeriodEnd: em(-6) }, em(-6)],
      ['carência vencida', { status: 'past_due', gracePeriodEndsAt: em(-1), currentPeriodEnd: em(5) }, em(-1)],
      ['cancelada sem data nenhuma', { status: 'canceled', currentPeriodEnd: em(5) }, undefined],
    ];
    for (const [nome, extra, esperado] of casos) {
      const { licenses } = grupo({ companyId: 'matriz', ...extra });
      expect(await licenses.accessLostAt({ ...matriz, now }), nome).toBe(esperado);
      expect(await licenses.accessLostAt({ ...filial, now }), `${nome} (adicional)`).toBe(esperado);
    }
    expect(await grupo().licenses.accessLostAt({ ...matriz, now })).toBeUndefined();
  });
});
