import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { PlanCard } from "./PlanCard";
import type { SubscriptionPlan } from "@/types/subscription";

const enterprisePlan: SubscriptionPlan = {
  id: "enterprise",
  name: "Enterprise",
  tagline: "Operacao avancada para times maiores.",
  emoji: "ENT",
  price: {
    monthly: null,
    yearlyMonthly: null,
    yearlyTotal: null,
    sixMonthTotal: null,
    sixMonthMonthly: null,
    sixMonthDiscount: 0,
    yearlyDiscount: 0,
  },
  highlights: ["Multiempresa", "Sofia Enterprise"],
  modules: ["crm"],
  limits: {
    seats: null,
    companies: null,
    contacts: null,
    automations: null,
    apiCallsPerMonth: null,
    storageGb: null,
  },
  flags: {},
  recommendedSeats: { min: 20, max: 999 },
  cta: "Assinar Enterprise",
};

const starterPlan: SubscriptionPlan = {
  id: "starter",
  name: "Starter",
  tagline: "14 dias grátis, sem cartão.",
  emoji: "ST",
  price: {
    monthly: 79.9,
    yearlyMonthly: 950 / 12,
    yearlyTotal: 950,
    sixMonthTotal: 0,
    sixMonthMonthly: 0,
    sixMonthDiscount: 0.15,
    yearlyDiscount: 1 - 950 / 1188,
  },
  highlights: ["14 dias grátis"],
  modules: ["crm"],
  limits: {
    seats: 1,
    companies: 1,
    contacts: 500,
    automations: 0,
    apiCallsPerMonth: 0,
    storageGb: 1,
  },
  flags: {},
  recommendedSeats: { min: 1, max: 1 },
  cta: "Testar grátis por 14 dias",
};

describe("PlanCard", () => {
  it("does not show coming soon when external checkout is available without a local price", () => {
    render(<PlanCard plan={enterprisePlan} cycle="monthly" checkoutState="available" />);

    expect(screen.getByText("Checkout online")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assinar Enterprise" })).toBeEnabled();
    expect(screen.queryByText("Em breve")).not.toBeInTheDocument();
  });

  it("fails closed when the Starter checkout is unavailable", () => {
    render(<PlanCard plan={starterPlan} cycle="monthly" checkoutState="unavailable" />);

    expect(screen.getByText("R$ 79,90")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Testar grátis por 14 dias" })).toBeDisabled();
    expect(screen.getByText(/14 dias grátis, sem cartão; cobrança somente após o teste/i)).toBeInTheDocument();
  });

  it("marks Enterprise without provider price as unavailable without human handoff CTA", () => {
    render(
      <PlanCard
        plan={enterprisePlan}
        cycle="monthly"
        checkoutState="unavailable"
        unavailableReason="Este plano ainda não tem preço ativo no provedor de pagamento para este ciclo."
      />,
    );

    expect(screen.getByText("Preço não definido")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pagamento indisponível" })).toBeDisabled();
    expect(screen.getByText("Este plano ainda não tem preço ativo no provedor de pagamento para este ciclo.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assinar Enterprise" })).not.toBeInTheDocument();
    expect(screen.queryByText(/vendas|vendedor|contato comercial|falar com/i)).not.toBeInTheDocument();
  });
});
