import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BRANCH_PROFILES } from "@/app/modules/branch-profiles";
import { useAuthStore } from "@/stores/authStore";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { ModulesSettings } from "./ModulesSettings";

const state = vi.hoisted(() => ({ access: null as unknown, pinned: [] as string[], get: vi.fn(), update: vi.fn() }));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => state.access,
}));
vi.mock("@/services/company-settings.service", () => ({
  CompanySettingsApiClient: { get: state.get, update: state.update },
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), message: vi.fn(), success: vi.fn() }) }));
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
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <MemoryRouter>
        <ModulesSettings />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Configurações > Menu principal", () => {
  beforeEach(() => {
    localStorage.clear();
    state.pinned = [];
    // FIX-TELAS3 item 4: a lista fixada vem da sessão (`/api/auth/me` → `company.menuPinned`).
    useAuthStore.setState({
      companies: [{ id: "empresa-a", name: "A", slug: "a", plan: "growth", branding: { brandName: "A", accent: "#2563eb" }, createdAt: null, businessBranch: null, menuPinned: [] }],
      tenant: null,
    } as never);
    state.get.mockReset();
    state.update.mockReset();
    state.get.mockImplementation(async () => ({ tenantId: "t", companyId: "empresa-a", menuPinned: state.pinned }));
    state.update.mockImplementation(async (_id: string, patch: { menuPinned: string[] }) => {
      state.pinned = patch.menuPinned;
      return { tenantId: "t", companyId: "empresa-a", menuPinned: state.pinned };
    });
  });

  it("oferece só itens fora do ramo e fixar/desafixar grava no servidor, por empresa", async () => {
    const user = userEvent.setup();
    renderIt();
    expect(screen.queryByLabelText("Mostrar Agenda no menu principal")).toBeNull();
    expect(state.get).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText("Mostrar Caixa no menu principal"));
    await waitFor(() => expect(state.update).toHaveBeenCalledWith("empresa-a", { menuPinned: ["caixa"] }));
    expect(screen.getByLabelText("Mostrar Caixa no menu principal")).toBeChecked();
    await user.click(screen.getByLabelText("Mostrar Caixa no menu principal"));
    await waitFor(() => expect(state.update).toHaveBeenLastCalledWith("empresa-a", { menuPinned: [] }));
    expect(localStorage.getItem("dz23.menu.pins.v1:empresa-a")).toBeNull();
  });

  it("sem settings.edit as opções ficam desabilitadas, com a dica, e nada é enviado", async () => {
    const user = userEvent.setup();
    renderIt(fakeAccess({ denyActions: [["settings", "edit"]] }));
    const caixa = screen.getByLabelText("Mostrar Caixa no menu principal");
    expect(caixa).toBeDisabled();
    expect(screen.getByText("Só quem edita as configurações da empresa fixa itens no menu.")).toBeInTheDocument();
    await user.click(caixa);
    expect(state.update).not.toHaveBeenCalled();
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
