import { describe, expect, it } from 'vitest';

import {
  BillingService,
  InMemoryBillingRepository,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { selectLicenseSubscription, subscriptionGrantsAccess } from '../api/src/billing/licenses/subscription-selection.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription, SubscriptionStatus } from '../api/src/billing/index.js';

/**
 * F0-G (B4 da revisão focada): a licença usava sempre a assinatura MAIS RECENTE. Um checkout novo
 * ainda `incomplete` (ou uma tentativa cancelada) escondia a `active` mais antiga e negava acesso
 * a quem já pagou. Vale a mais recente entre as que concedem acesso; sem nenhuma, a mais recente.
 */
const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-01T12:00:00.000Z');
const scope = { tenantId: 'tenant_b4', companyId: 'company_b4' };
const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
const plan = plans.find((item) => item.code === 'business')!;

function subscription(id: string, status: SubscriptionStatus, createdDaysAgo: number, extra: Partial<BillingSubscription> = {}): BillingSubscription {
  const createdAt = new Date(now.getTime() - createdDaysAgo * DAY).toISOString();
  return {
    id, ...scope, billingCustomerId: 'bc_b4', planId: plan.id, status, interval: 'monthly',
    cancelAtPeriodEnd: false, createdAt, updatedAt: createdAt, ...extra,
  };
}

async function license(subscriptions: BillingSubscription[]) {
  const service = new BillingService(new InMemoryBillingRepository({ plans, subscriptions }));
  return service.licenses.validateLicense({ ...scope, now });
}

describe('B4: assinatura que vale para a licença', () => {
  const paid = subscription('sub_paid', 'active', 20, { currentPeriodEnd: new Date(now.getTime() + 10 * DAY).toISOString() });

  it('um checkout novo incomplete não esconde a assinatura ativa paga', async () => {
    await expect(license([paid, subscription('sub_new_checkout', 'incomplete', 0)]))
      .resolves.toMatchObject({ allowed: true, status: 'active', planCode: 'business' });
  });

  it('uma tentativa nova cancelada ou vencida também não esconde a paga', async () => {
    await expect(license([paid, subscription('sub_canceled', 'canceled', 1), subscription('sub_expired', 'incomplete_expired', 2)]))
      .resolves.toMatchObject({ allowed: true, status: 'active' });
  });

  it('sem nenhuma que conceda acesso, vale a mais recente (a negação diz o motivo dela)', async () => {
    const oldCanceled = subscription('sub_old', 'canceled', 40);
    const newPastDue = subscription('sub_late', 'past_due', 5, { gracePeriodEndsAt: new Date(now.getTime() - DAY).toISOString() });
    expect(selectLicenseSubscription([oldCanceled, newPastDue], now)?.id).toBe('sub_late');
    await expect(license([oldCanceled, newPastDue])).resolves.toMatchObject({ allowed: false, status: 'past_due' });
  });

  it('entre duas que concedem, vale a mais recente', () => {
    const trial = subscription('sub_trial', 'trialing', 1, { trialEndsAt: new Date(now.getTime() + 13 * DAY).toISOString() });
    expect(selectLicenseSubscription([paid, trial], now)?.id).toBe('sub_trial');
    expect(selectLicenseSubscription([], now)).toBeUndefined();
    expect(selectLicenseSubscription([{ ...paid, deletedAt: now.toISOString() }], now)).toBeUndefined();
  });

  it('subscriptionGrantsAccess concorda com LicenseService.validateLicense em todos os status e prazos', async () => {
    const statuses: SubscriptionStatus[] = ['active', 'trialing', 'past_due', 'unpaid', 'canceled', 'paused', 'incomplete', 'incomplete_expired'];
    const dates = [undefined, new Date(now.getTime() - DAY).toISOString(), new Date(now.getTime() + DAY).toISOString()];
    let checked = 0;
    for (const status of statuses) {
      for (const currentPeriodEnd of dates) {
        for (const trialEndsAt of dates) {
          for (const gracePeriodEndsAt of dates) {
            const item = subscription(`sub_${checked}`, status, 1, {
              ...(currentPeriodEnd ? { currentPeriodEnd } : {}),
              ...(trialEndsAt ? { trialEndsAt } : {}),
              ...(gracePeriodEndsAt ? { gracePeriodEndsAt } : {}),
            });
            const result = await license([item]);
            expect(subscriptionGrantsAccess(item, now), `${status} ${currentPeriodEnd} ${trialEndsAt} ${gracePeriodEndsAt}`).toBe(result.allowed);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(statuses.length * 27);
  });
});
