import { describe, expect, it } from "vitest";

import {
  createBillingPlanFeatures,
  createBillingPlansFromEnv,
} from "../../../../backend/api/src/billing/plans/billing-plan.catalog";
import { PLAN_LIMITS } from "@matrix";
import { PLANS_CATALOG } from "../catalog";

/**
 * A página de checkout é o último texto que o cliente lê antes de pagar, e
 * mantinha a própria tabela de limites e a própria lista de recursos.
 *
 * Ela discordava do servidor em todas as linhas: anunciava 1 colaborador para o
 * Starter (o servidor concede 3), 20 GB para o Professional (são 50), 500
 * automações para o Business (são 10.000). E prometia "Sofia Assistente" no
 * Starter com `sofia.enabled: true`, enquanto o direito `sofia.ai` só vale do
 * Professional para cima — a mesma falha do WhatsApp, na tela que fecha a venda.
 */

const CODIGOS = ["starter", "professional", "business"] as const;

function direitos() {
  const plans = createBillingPlansFromEnv({} as Parameters<typeof createBillingPlansFromEnv>[0]);
  const byCode = new Map<string, ReturnType<typeof createBillingPlanFeatures>>(
    plans.map((plan) => [String(plan.code), createBillingPlanFeatures(plan)]),
  );
  return (code: string, featureKey: string): boolean =>
    byCode.get(code)?.find((feature) => feature.featureKey === featureKey)?.enabled === true;
}

describe("o que o checkout promete e o que o servidor concede", () => {
  it.each(CODIGOS)("anuncia para %s os mesmos limites que o servidor aplica", (code) => {
    const plano = PLANS_CATALOG.find((item) => item.id === code)!;
    const matriz = PLAN_LIMITS[code];

    expect(plano.limits.seats).toBe(matriz.users);
    expect(plano.limits.companies).toBe(matriz.companies);
    // D18: automações não têm limite no servidor; o catálogo não pode inventar um.
    expect(plano.limits.automations).toBeNull();
    expect(plano.limits.storageGb).toBe(matriz.storageGb);
  });

  it("não liga uma bandeira de recurso que o plano não comercializa", () => {
    const concede = direitos();
    const bandeiraParaDireito: Record<string, string> = {
      "sofia.enabled": "sofia.ai",
      "whatsapp.enabled": "whatsapp.evolution",
    };

    const divergencias: string[] = [];
    for (const code of CODIGOS) {
      const plano = PLANS_CATALOG.find((item) => item.id === code)!;
      for (const [bandeira, featureKey] of Object.entries(bandeiraParaDireito)) {
        const prometido = plano.flags[bandeira as keyof typeof plano.flags] === true;
        if (prometido && !concede(code, featureKey)) {
          divergencias.push(`${code}/${bandeira}: checkout promete, mas ${featureKey} está desligado`);
        }
      }
    }

    expect(divergencias).toEqual([]);
  });

  it("comparou planos de verdade, para um catálogo vazio não passar", () => {
    expect(PLANS_CATALOG.length).toBeGreaterThanOrEqual(3);
    expect(PLAN_LIMITS.starter.users).toBeGreaterThan(0);
    expect(direitos()("professional", "sofia.ai")).toBe(true);
  });
});
