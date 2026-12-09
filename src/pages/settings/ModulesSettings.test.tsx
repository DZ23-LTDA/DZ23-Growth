import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BRANCH_PROFILES } from "@/app/modules/branch-profiles";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { ModulesSettings } from "./ModulesSettings";

const state = vi.hoisted(() => ({ access: null as unknown }));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => state.access,
}));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Dona", email: "d@a.test", role: "admin", permissions: [] }, setRole: vi.fn(), loading: false }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "A", plan: "growth" } }, tenants: [], switchTenant: vi.fn() }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES: profiles } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => profiles.servicos };
});

function renderIt(access = fakeAccess()) {
  state.access = access;
  return render(
    <MemoryRouter>
      <ModulesSettings />
    </MemoryRouter>,
  );
}

describe("Configurações > Menu principal", () => {
  beforeEach(() => localStorage.clear());

  it("oferece só itens fora do ramo e fixar/desafixar grava por empresa", async () => {
    const user = userEvent.setup();
    renderIt();
    expect(screen.queryByLabelText("Mostrar Agenda no menu principal")).toBeNull();
    const caixa = screen.getByLabelText("Mostrar Caixa no menu principal");
    await user.click(caixa);
    expect(JSON.parse(localStorage.getItem("dz23.menu.pins.v1:empresa-a") ?? "[]")).toEqual(["caixa"]);
    expect(screen.getByLabelText("Mostrar Caixa no menu principal")).toBeChecked();
    await user.click(screen.getByLabelText("Mostrar Caixa no menu principal"));
    expect(JSON.parse(localStorage.getItem("dz23.menu.pins.v1:empresa-a") ?? "[]")).toEqual([]);
  });

  it("não oferece item que a pessoa não pode ver", () => {
    renderIt(fakeAccess({ deny: ["pos"] }));
    expect(screen.queryByLabelText("Mostrar Caixa no menu principal")).toBeNull();
  });

  it("lista o que já está no menu do ramo e passa no axe", async () => {
    const { container } = renderIt();
    const lista = screen.getByRole("list");
    expect(within(lista).getByText("Agenda")).toBeInTheDocument();
    expect(BRANCH_PROFILES.servicos.mainMenu).toContain("agenda");
    await expectNoAxeViolations(container);
  });
});
