import { randomUUID } from 'node:crypto';

import { FEATURE_MATRIX, PLAN_DISPLAY_NAMES, PLAN_LIMITS, planSellsFeature } from '../../../../shared/src/plan-matrix.js';

import type { AppEnv } from '../../config/env.js';
import type { BillingPlan, PlanFeature } from '../billing.types.js';

export function createBillingPlansFromEnv(env: AppEnv): BillingPlan[] {
  const now = new Date().toISOString();
  return [
    plan('starter', PLAN_DISPLAY_NAMES.starter, now, {
      ...stripeIds(
        env.STRIPE_PRODUCT_STARTER,
        env.STRIPE_PRICE_STARTER_MONTHLY,
        env.STRIPE_PRICE_STARTER_SIX_MONTH,
        env.STRIPE_PRICE_STARTER_YEARLY,
      ),
      // Nome exibido vem da matriz (DEC-67: Essencial, Controle, Avançado, Performance).
      // whatsappConversations = 1: o Starter é anunciado com WhatsApp
      // Multiatendimento e antes recebia 0, o que desligava o direito
      // whatsapp.evolution — o cliente pagava pelo recurso e o encontrava
      // bloqueado. A diferenciação entre planos fica nos limites explícitos
      // (usuários, empresas, armazenamento, automações, mensagens da Sofia),
      // não em desligar em silêncio algo que a tabela de preços promete.
      limits: { ...PLAN_LIMITS.starter },
    }),
    plan('professional', PLAN_DISPLAY_NAMES.professional, now, {
      ...stripeIds(
        env.STRIPE_PRODUCT_PROFESSIONAL,
        env.STRIPE_PRICE_PROFESSIONAL_MONTHLY,
        env.STRIPE_PRICE_PROFESSIONAL_SIX_MONTH,
        env.STRIPE_PRICE_PROFESSIONAL_YEARLY,
      ),
      limits: { ...PLAN_LIMITS.professional },
    }),
    plan('business', PLAN_DISPLAY_NAMES.business, now, {
      ...stripeIds(
        env.STRIPE_PRODUCT_BUSINESS,
        env.STRIPE_PRICE_BUSINESS_MONTHLY,
        env.STRIPE_PRICE_BUSINESS_SIX_MONTH,
        env.STRIPE_PRICE_BUSINESS_YEARLY,
      ),
      limits: { ...PLAN_LIMITS.business },
    }),
    plan('enterprise', PLAN_DISPLAY_NAMES.enterprise, now, {
      ...stripeIds(
        env.STRIPE_PRODUCT_ENTERPRISE,
        env.STRIPE_PRICE_ENTERPRISE_MONTHLY,
        env.STRIPE_PRICE_ENTERPRISE_SIX_MONTH,
        env.STRIPE_PRICE_ENTERPRISE_YEARLY,
      ),
      limits: { ...PLAN_LIMITS.enterprise },
    }),
  ];
}

export function createBillingPlanFeatures(plan: BillingPlan): PlanFeature[] {
  const now = new Date().toISOString();

  // Derivado da matriz comercial única. Estas regras já foram escritas à mão em
  // dois arquivos e discordavam entre si e da tabela de preços.
  return FEATURE_MATRIX.map((feature) => {
    const sold = planSellsFeature(plan.code, feature.key);
    const limitValue = feature.limitKey
      ? plan.limits[feature.limitKey]
      : feature.unitLimit !== undefined ? (sold ? feature.unitLimit : 0) : undefined;
    return {
      id: randomUUID(),
      planId: plan.id,
      featureKey: feature.key,
      enabled: sold,
      ...(typeof limitValue === 'number' ? { limitValue } : {}),
      createdAt: now,
      updatedAt: now,
    };
  });
}


function stripeIds(productId?: string, monthlyPriceId?: string, sixMonthPriceId?: string, yearlyPriceId?: string) {
  return {
    ...(productId ? { productId } : {}),
    ...(monthlyPriceId ? { monthlyPriceId } : {}),
    ...(sixMonthPriceId ? { sixMonthPriceId } : {}),
    ...(yearlyPriceId ? { yearlyPriceId } : {}),
  };
}

function plan(
  code: BillingPlan['code'],
  name: string,
  createdAt: string,
  input: {
    productId?: string;
    monthlyPriceId?: string;
    sixMonthPriceId?: string;
    yearlyPriceId?: string;
    limits: Record<string, number>;
  },
): BillingPlan {
  return {
    id: randomUUID(),
    code,
    name,
    status: 'active',
    ...(input.productId ? { stripeProductId: input.productId } : {}),
    ...(input.monthlyPriceId ? { stripeMonthlyPriceId: input.monthlyPriceId } : {}),
    ...(input.sixMonthPriceId ? { stripeSixMonthPriceId: input.sixMonthPriceId } : {}),
    ...(input.yearlyPriceId ? { stripeYearlyPriceId: input.yearlyPriceId } : {}),
    limits: input.limits,
    permissions: [],
    createdAt,
    updatedAt: createdAt,
  };
}
