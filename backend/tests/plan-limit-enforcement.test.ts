import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  InMemoryBillingRepository,
  PlanLimitError,
  PlanLimitService,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { PLAN_LIMITS, UNLIMITED } from '../shared/src/plan-matrix.js';

import type { AppEnv } from '../api/src/config/env.js';
import type { BillingPlanCode, BillingSubscription } from '../api/src/billing/index.js';

/**
 * D6b item 6 — os limites da D18 aplicados de verdade, não só no papel.
 * No limite passa, acima recusa com 402 PLAN_LIMIT_REACHED e mensagem para
 * leigo; Enterprise -1 (sem limite) passa; o contador é por empresa.
 */

function repositoryWith(subscriptions: Array<{ tenantId: string; companyId: string; plan: BillingPlanCode; status?: BillingSubscription['status'] }>) {
  const plans = createBillingPlansFromEnv({} as AppEnv);
  const now = new Date().toISOString();
  return new InMemoryBillingRepository({
    plans,
    subscriptions: subscriptions.map((item) => ({
      id: randomUUID(),
      tenantId: item.tenantId,
      companyId: item.companyId,
      billingCustomerId: randomUUID(),
      planId: plans.find((plan) => plan.code === item.plan)!.id,
      status: item.status ?? 'active',
      interval: 'monthly',
      currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      cancelAtPeriodEnd: false,
      createdAt: now,
      updatedAt: now,
    })),
  });
}

const starter = { tenantId: 't1', companyId: 'c1' };
const starterOutra = { tenantId: 't1', companyId: 'c2' };
const enterprise = { tenantId: 't9', companyId: 'c9' };

function service() {
  return new PlanLimitService(repositoryWith([
    { ...starter, plan: 'starter' },
    { ...starterOutra, plan: 'starter' },
    { ...enterprise, plan: 'enterprise' },
  ]));
}

async function expectLimitError(promise: Promise<unknown>, text: RegExp) {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(PlanLimitError);
  expect(error).toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 402 });
  expect((error as Error).message).toMatch(text);
  expect((error as Error).message).toMatch(/Configurações > Plano/u);
}

describe('limites contáveis (usuários, empresas, números de WhatsApp)', () => {
  it.each([
    ['users', PLAN_LIMITS.starter.users, /até 1 usuário \(o contador/u],
    ['companies', PLAN_LIMITS.starter.companies, /até 1 empresa/u],
    ['whatsappNumbers', PLAN_LIMITS.starter.whatsappNumbers, /até 1 número de WhatsApp/u],
  ] as const)('%s: no limite passa, acima recusa', async (key, limit, text) => {
    const limits = service();
    await expect(limits.assertCanAdd({ ...starter, key, current: limit - 1 })).resolves.toBeUndefined();
    await expectLimitError(limits.assertCanAdd({ ...starter, key, current: limit }), text);
  });

  it('Enterprise (Performance) tem usuários contados (15, DEC-67) e não recusa antes disso', async () => {
    const limits = service();
    await expect(limits.assertCanAdd({ ...enterprise, key: 'users', current: 14 })).resolves.toBeUndefined();
    await expectLimitError(limits.assertCanAdd({ ...enterprise, key: 'users', current: 15 }), /até 15 usuários/u);
  });

  it('o contador não conta no limite de usuários (countUsersTowardLimit)', async () => {
    const { countUsersTowardLimit } = await import('../api/src/billing/index.js');
    expect(countUsersTowardLimit([
      { role: 'company_owner', status: 'active' },
      { role: 'accountant', status: 'active' },
      { role: 'operator', status: 'invited' },
      { role: 'operator', status: 'revoked' },
      { role: 'operator', status: 'disabled' },
    ])).toBe(2);
  });

  it('assinatura cancelada não libera nada: recusa com licença exigida', async () => {
    const limits = new PlanLimitService(repositoryWith([{ ...starter, plan: 'starter', status: 'canceled' }]));
    await expect(limits.assertCanAdd({ ...starter, key: 'users', current: 0 }))
      .rejects.toMatchObject({ code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 });
  });
});

describe('cotas por mês (notas fiscais, mensagens da Sofia) e armazenamento', () => {
  it('notas fiscais: Starter emite 50 no mês e recusa a 51ª', async () => {
    const limits = service();
    for (let index = 0; index < PLAN_LIMITS.starter.fiscalDocumentsPerMonth; index += 1) {
      await limits.consume({ ...starter, key: 'fiscalDocumentsPerMonth' });
    }
    await expectLimitError(limits.consume({ ...starter, key: 'fiscalDocumentsPerMonth' }), /até 50 notas fiscais por mês/u);
  });

  it('Sofia: Starter manda 100 mensagens no mês e recusa a 101ª; no mês seguinte zera', async () => {
    const limits = service();
    const novembro = new Date('2026-11-15T12:00:00.000Z');
    for (let index = 0; index < PLAN_LIMITS.starter.sofiaMessagesPerMonth; index += 1) {
      await limits.consume({ ...starter, key: 'sofiaMessagesPerMonth', now: novembro });
    }
    await expectLimitError(
      limits.consume({ ...starter, key: 'sofiaMessagesPerMonth', now: novembro }),
      /até 100 mensagens da Sofia por mês/u,
    );
    await expect(limits.consume({ ...starter, key: 'sofiaMessagesPerMonth', now: new Date('2026-12-01T00:00:01.000Z') }))
      .resolves.toMatchObject({ used: 1, limit: 100 });
  });

  it('Enterprise -1: notas fiscais sem limite (uso justo) passam', async () => {
    const limits = service();
    expect(PLAN_LIMITS.enterprise.fiscalDocumentsPerMonth).toBe(UNLIMITED);
    for (let index = 0; index < 120; index += 1) {
      await limits.consume({ ...enterprise, key: 'fiscalDocumentsPerMonth' });
    }
    await expect(limits.consume({ ...enterprise, key: 'fiscalDocumentsPerMonth' })).resolves.toMatchObject({ limit: UNLIMITED });
  });

  it('o contador é por empresa: esgotar uma empresa não afeta a outra do mesmo tenant', async () => {
    const limits = service();
    for (let index = 0; index < PLAN_LIMITS.starter.fiscalDocumentsPerMonth; index += 1) {
      await limits.consume({ ...starter, key: 'fiscalDocumentsPerMonth' });
    }
    await expect(limits.consume({ ...starter, key: 'fiscalDocumentsPerMonth' })).rejects.toBeInstanceOf(PlanLimitError);
    await expect(limits.consume({ ...starterOutra, key: 'fiscalDocumentsPerMonth' })).resolves.toMatchObject({ used: 1 });
  });

  it('armazenamento: Starter guarda até 5 GB e recusa o que passar', async () => {
    const limits = service();
    const gb = 1024 * 1024 * 1024;
    const expiresAt = new Date(Date.now() + 60_000);
    await expect(limits.reserveStorage({ ...starter, resourceKey: 'asset:cheio', bytes: 5 * gb, expiresAt })).resolves.toBeDefined();
    await expectLimitError(limits.reserveStorage({ ...starter, resourceKey: 'asset:mais', bytes: 1, expiresAt }), /até 5 GB de armazenamento/u);
    await expect(limits.reserveStorage({ ...starterOutra, resourceKey: 'asset:outra', bytes: gb, expiresAt })).resolves.toBeDefined();
  });
});

describe('limite aplicado no ponto de entrada (rota de convite)', () => {
  it('Starter: convites de usuário param no limite com 402; o contador continua entrando', async () => {
    const { SignJWT } = await import('jose');
    const { buildTestApp } = await import('./helpers/app.js');
    const { cobrancaComPlano } = await import('./helpers/entitlements.js');
    const context = await buildTestApp({}, { billing: cobrancaComPlano('starter', 'tenant_1', 'company-1') });
    const now = Math.floor(Date.now() / 1000);
    const signed = await new SignJWT({
      tenantId: 'tenant_1', role: 'platform_owner', allowedRoles: ['platform_owner'],
      allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], isPlatformActor: true,
    }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject('platform_owner-1').setIssuedAt(now).setExpirationTime(now + 600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    const invite = (email: string, role: string) => context.app.inject({
      method: 'POST', url: '/api/users/invitations', headers: { authorization: `Bearer ${signed}` },
      payload: { email, name: 'Pessoa Teste', role },
    });
    try {
      let refused: Awaited<ReturnType<typeof invite>> | undefined;
      let accepted = 0;
      for (let index = 0; index < 5 && !refused; index += 1) {
        const response = await invite(`operador${index}@example.com`, 'operator');
        if (response.statusCode === 402) refused = response;
        else { expect(response.statusCode).toBe(200); accepted += 1; }
      }
      expect(refused, `o Starter precisa recusar ao passar de ${PLAN_LIMITS.starter.users} usuário(s) (o ${PLAN_LIMITS.starter.users + 1}º convite)`).toBeDefined();
      expect(accepted).toBeLessThanOrEqual(PLAN_LIMITS.starter.users);
      expect(refused!.json()).toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
      expect(JSON.stringify(refused!.json())).toMatch(/até 1 usuário \(o contador/u);

      const accountant = await invite('contador@example.com', 'accountant');
      expect(accountant.statusCode).toBe(200);
    } finally {
      await context.close();
    }
  });
});
