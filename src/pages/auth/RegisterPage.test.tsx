import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RegisterPage } from "./RegisterPage";

const listPlansMock = vi.fn();

vi.mock("@/services/billing/billing-api-client", () => ({
  BillingApiClient: {
    listPlans: (...args: unknown[]) => listPlansMock(...args),
  },
}));

describe("RegisterPage self-service plan selector", () => {
  beforeEach(() => {
    listPlansMock.mockReset();
  });

  it("routes configured paid plans to checkout and keeps unavailable Enterprise blocked", async () => {
    listPlansMock.mockResolvedValue([
      {
        code: "starter",
        name: "Starter",
        checkout: { provider: "stripe", monthly: true, yearly: true },
      },
      {
        code: "professional",
        name: "Professional",
        checkout: { provider: "stripe", monthly: true, yearly: true },
      },
      {
        code: "business",
        name: "Business",
        checkout: { provider: "stripe", monthly: true, yearly: false },
      },
      {
        code: "enterprise",
        name: "Enterprise",
        checkout: { provider: "stripe", monthly: false, yearly: false },
      },
    ]);

    render(
      <MemoryRouter>
        <RegisterPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("link", { name: /essencial/i })).toHaveAttribute(
      "href",
      "/checkout?plan=starter&cycle=monthly",
    );
    expect(await screen.findByRole("link", { name: /controle/i })).toHaveAttribute(
      "href",
      "/checkout?plan=professional&cycle=monthly",
    );
    expect(screen.getByRole("link", { name: /avançado/i })).toHaveAttribute(
      "href",
      "/checkout?plan=business&cycle=monthly",
    );
    expect(screen.queryByRole("link", { name: /performance/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/ativar com vendas|falar com vendas|falar com vendedor|contato comercial/i)).not.toBeInTheDocument();
  });

  it("blocks Starter and Enterprise when their provider prices are unavailable", async () => {
    listPlansMock.mockResolvedValue([
      {
        code: "starter",
        name: "Starter",
        checkout: { provider: "none", monthly: false, yearly: false },
      },
      {
        code: "enterprise",
        name: "Enterprise",
        checkout: { provider: "stripe", monthly: false, yearly: false },
      },
    ]);

    render(
      <MemoryRouter>
        <RegisterPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/checkout automático aguardando valor interno aprovado/i).length).toBeGreaterThan(0);
    });

    expect(screen.queryByRole("link", { name: /essencial/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /performance/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/ativar com vendas|falar com vendas|falar com vendedor/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /vendedor|vendas|contato comercial/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /vendedor|vendas|contato comercial/i })).not.toBeInTheDocument();
  });

  it("fails Starter closed when checkout availability cannot be loaded", async () => {
    listPlansMock.mockRejectedValue(new Error("plans unavailable"));

    render(
      <MemoryRouter>
        <RegisterPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/não foi possível confirmar este checkout agora/i).length).toBeGreaterThan(0);
    });

    expect(screen.queryByRole("link", { name: /essencial/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/ativar com vendas|falar com vendas|falar com vendedor|contato comercial/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /vendedor|vendas|contato comercial/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /vendedor|vendas|contato comercial/i })).not.toBeInTheDocument();
  });
});
