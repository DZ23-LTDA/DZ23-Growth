import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { serve } from "@/features/finance-reports/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";

import CashFlowDrePage, { CashFlowDrePage as Named } from "./CashFlowDrePage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

beforeEach(() => {
  accessState.options = {};
});

describe("CashFlowDrePage", () => {
  it("exporta a página como padrão e como nome", () => {
    expect(CashFlowDrePage).toBe(Named);
  });

  it("abre no fluxo de caixa; a aba DRE gerencial troca a tela e o endereço guarda a escolha", async () => {
    serve(api);
    renderWithClient(<CashFlowDrePage />, "/dashboard/fluxo-e-dre");
    expect(await screen.findByRole("heading", { level: 1, name: "Fluxo de caixa e DRE" })).toBeInTheDocument();
    expect(await screen.findByRole("table", { name: /fluxo de caixa/i })).toBeInTheDocument();
    const tabs = screen.getByRole("tablist");
    expect(within(tabs).getByRole("tab", { name: "Fluxo de caixa" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(within(tabs).getByRole("tab", { name: "DRE gerencial" }));
    expect(await screen.findByRole("heading", { level: 2, name: "DRE gerencial" })).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: /fluxo de caixa/i })).toBeNull();
  });

  it("?aba=dre abre direto no DRE gerencial", async () => {
    serve(api);
    renderWithClient(<CashFlowDrePage />, "/dashboard/fluxo-e-dre?aba=dre");
    expect(await screen.findByRole("heading", { level: 2, name: "DRE gerencial" })).toBeInTheDocument();
  });

  it("sem relatórios.ver: tela de acesso negado, sem chamar o servidor", async () => {
    accessState.options = { deny: ["reports"] };
    const calls = serve(api);
    renderWithClient(<CashFlowDrePage />, "/dashboard/fluxo-e-dre");
    expect(await screen.findByText(/o seu perfil de acesso não inclui esta tela/i)).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it("sem violações de acessibilidade (axe)", async () => {
    serve(api);
    const { container } = renderWithClient(<CashFlowDrePage />, "/dashboard/fluxo-e-dre");
    await screen.findByRole("table", { name: /fluxo de caixa/i });
    await expectNoAxeViolations(container);
  });
});
