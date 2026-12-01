import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { getVisibleNavigationItems } from "@/lib/navigation";
import { buildModuleRoutes } from "@/app/modules/routes";
import { canOpenModule, MODULE_REGISTRY } from "@/app/modules/registry";
import { emptyDraft, previewVisibleScreens, toggleAction } from "@/pages/settings/access-profiles-model";
import type { User } from "@/types/auth";

/*
 * F1-FIX7 item 8: o Financeiro aparece para quem vê contas a receber OU contas a pagar, igual ao
 * cartão do Início (`can("finance_receivables") || can("finance_payables")`). Antes, quem só via
 * contas a pagar não achava o Financeiro no menu e caía em "sem permissão" pelo endereço.
 */
const state = vi.hoisted(() => ({ allowed: [] as string[] }));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => ({ status: "ready", access: null, can: (resource: string) => state.allowed.includes(resource) }),
}));

const operator: User = { id: "u1", name: "Operador", email: "op@example.com", role: "employee", permissions: [] };
const only = (...resources: string[]) => (resource: string) => resources.includes(resource);
const financeiro = MODULE_REGISTRY.find((entry) => entry.id === "financeiro")!;

describe("Financeiro: receber OU pagar (F1-FIX7)", () => {
  it.each([
    [["finance_payables"], true],
    [["finance_receivables"], true],
    [["finance_receivables", "finance_payables"], true],
    [["customers"], false],
  ] as const)("menu com %j: Financeiro visível = %s", (resources, visible) => {
    const ids = getVisibleNavigationItems({ user: operator, apiMode: "api", can: only(...resources) }).map((item) => item.id);
    expect(ids.includes("financeiro")).toBe(visible);
    expect(canOpenModule(financeiro, only(...resources))).toBe(visible);
  });

  it("a rota do Financeiro abre para quem só vê contas a pagar", async () => {
    state.allowed = ["finance_payables"];
    const route = buildModuleRoutes().find((candidate) => candidate.path === "dashboard/financeiro")!;
    render(<MemoryRouter>{route.element}</MemoryRouter>);
    expect(screen.queryByText("Sem permissão para ver esta tela")).toBeNull();
  });

  it("a rota do Financeiro nega quem não vê nem receber nem pagar", () => {
    state.allowed = ["customers"];
    const route = buildModuleRoutes().find((candidate) => candidate.path === "dashboard/financeiro")!;
    render(<MemoryRouter>{route.element}</MemoryRouter>);
    expect(screen.getByRole("heading", { name: "Sem permissão para ver esta tela" })).toBeInTheDocument();
  });

  it("a prévia do perfil mostra o Financeiro para quem só vê contas a pagar", () => {
    const draft = toggleAction(emptyDraft(), "finance_payables", "view", true);
    expect(previewVisibleScreens(draft).screens).toContain("Financeiro");
  });
});
