import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAuthStore } from "@/stores/authStore";
import { expectNoAxeViolations } from "@/test/axe";
import type { User } from "@/types/auth";
import type { Tenant } from "@/types/tenant";

import { CompanySwitcher } from "./CompanySwitcher";
import { NEW_COMPANY_FLOW_AVAILABLE, NEW_COMPANY_ONBOARDING_PATH, canAddCompany } from "./company-switcher-model";

const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
  },
}));

const switchTenant = vi.fn<(companyId: string) => Promise<void>>();
let tenants: Tenant[] = [];
let current: Tenant;
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: current, tenants, switchTenant }),
}));

function makeTenant(id: string, name: string, businessBranch: string | null = null): Tenant {
  return {
    company: {
      id,
      name,
      slug: id,
      plan: "growth",
      branding: { brandName: name, accent: "#2563eb" },
      createdAt: null,
      businessBranch,
    },
    workspace: { id: `w-${id}`, companyId: id, name, slug: id },
    membership: { id: `m-${id}`, userId: "u1", companyId: id, workspaceId: `w-${id}`, role: "owner" },
  };
}

/** Papel do inquilino como o servidor manda no /me (effectiveRole → user.backendRole). */
function setBackendRole(role: string | null) {
  useAuthStore.setState({
    user: role ? ({ id: "u1", name: "Dona", email: "dona@example.com", role: "admin", backendRole: role } as User) : null,
  });
}

function LocationProbe() {
  const location = useLocation();
  return <p data-testid="local">{`${location.pathname}${location.search}`}</p>;
}

function renderSwitcher() {
  return render(
    <MemoryRouter initialEntries={["/contatos"]}>
      <CompanySwitcher />
      <Routes>
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  switchTenant.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  tenants = [makeTenant("empresa-a", "Alfa Comércio", "comercio"), makeTenant("empresa-b", "Beta Serviços", "servicos")];
  current = tenants[0];
  setBackendRole(null);
});

describe("CompanySwitcher (F1-E2)", () => {
  it("mostra a empresa atual e, ao abrir, cada empresa com o ramo", async () => {
    const user = userEvent.setup();
    renderSwitcher();

    const trigger = screen.getByRole("button", { name: /Empresa atual: Alfa Comércio/u });
    await user.click(trigger);

    const list = await screen.findByRole("list", { name: "Suas empresas" });
    const items = within(list).getAllByRole("button");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("Alfa Comércio"),
      expect.stringContaining("Beta Serviços"),
    ]);
    expect(items[0]).toHaveTextContent("Comércio");
    expect(items[1]).toHaveTextContent("Serviços");
    expect(items[0]).toHaveAttribute("aria-current", "true");
    expect(items[1]).not.toHaveAttribute("aria-current");
  });

  it("empresa sem ramo definido diz isso em vez de inventar um", async () => {
    tenants = [makeTenant("empresa-a", "Alfa Comércio", null), makeTenant("empresa-b", "Beta Serviços", null)];
    current = tenants[0];
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    const list = await screen.findByRole("list", { name: "Suas empresas" });
    expect(within(list).getAllByText("Ramo não definido")).toHaveLength(2);
  });

  it("escolher outra empresa troca a sessão e avisa", async () => {
    switchTenant.mockResolvedValue();
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    await user.click(await screen.findByRole("button", { name: /Beta Serviços/u }));

    expect(switchTenant).toHaveBeenCalledWith("empresa-b");
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Agora você está em Beta Serviços."));
  });

  it("escolher a empresa atual só fecha a lista", async () => {
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    const list = await screen.findByRole("list", { name: "Suas empresas" });
    await user.click(within(list).getByRole("button", { name: /Alfa Comércio/u }));

    expect(switchTenant).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("list", { name: "Suas empresas" })).not.toBeInTheDocument());
  });

  it("se a troca falha, mostra o motivo e a próxima ação", async () => {
    switchTenant.mockRejectedValue(new Error("Esta empresa está suspensa. Fale com o administrador dela ou escolha outra empresa."));
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    await user.click(await screen.findByRole("button", { name: /Beta Serviços/u }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Não foi possível trocar de empresa.", {
        description: "Esta empresa está suspensa. Fale com o administrador dela ou escolha outra empresa.",
      }),
    );
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it("até 7 empresas não mostra busca; com mais de 7 busca por nome, sem ligar para acento", async () => {
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    await screen.findByRole("list", { name: "Suas empresas" });
    expect(screen.queryByRole("searchbox", { name: "Buscar empresa" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    tenants = [
      makeTenant("e1", "Alfa Comércio"),
      makeTenant("e2", "Beta Serviços"),
      makeTenant("e3", "Café da Praça"),
      makeTenant("e4", "Delta Indústria"),
      makeTenant("e5", "Eco Mercado"),
      makeTenant("e6", "Farmácia Central"),
      makeTenant("e7", "Gama Oficina"),
      makeTenant("e8", "Hotel Horizonte"),
    ];
    current = tenants[0];
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    const search = await screen.findByRole("searchbox", { name: "Buscar empresa" });
    await user.type(search, "cafe");

    const list = screen.getByRole("list", { name: "Suas empresas" });
    expect(within(list).getAllByRole("button").map((b) => b.textContent)).toEqual([expect.stringContaining("Café da Praça")]);

    await user.clear(search);
    await user.type(search, "zzz");
    expect(screen.getByText("Nenhuma empresa com esse nome.")).toBeInTheDocument();
  });

  it("F2-H1: dono do inquilino vê \"Adicionar empresa\" e vai ao cadastro em modo nova empresa", async () => {
    setBackendRole("tenant_owner");
    const user = userEvent.setup();
    renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    await user.click(await screen.findByRole("button", { name: "Adicionar empresa" }));

    expect(NEW_COMPANY_FLOW_AVAILABLE).toBe(true);
    expect(NEW_COMPANY_ONBOARDING_PATH).toBe("/onboarding?modo=nova-empresa");
    expect(screen.getByTestId("local")).toHaveTextContent("/onboarding?modo=nova-empresa");
  });

  it("F2-H1: administrador do inquilino e dono da plataforma também veem o botão", async () => {
    for (const role of ["tenant_admin", "platform_owner"]) {
      setBackendRole(role);
      const user = userEvent.setup();
      const { unmount } = renderSwitcher();
      await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
      expect(await screen.findByRole("button", { name: "Adicionar empresa" })).toBeInTheDocument();
      unmount();
    }
  });

  it("F2-H1: operador (e dono só da empresa) não vê \"Adicionar empresa\"", async () => {
    for (const role of ["operator", "company_owner", null]) {
      setBackendRole(role);
      const user = userEvent.setup();
      const { unmount } = renderSwitcher();
      await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
      await screen.findByRole("list", { name: "Suas empresas" });
      expect(screen.queryByRole("button", { name: "Adicionar empresa" })).toBeNull();
      unmount();
    }
  });

  it("F2-H1: quem pode adicionar empresa (papel do inquilino vindo do servidor)", () => {
    expect(canAddCompany("tenant_owner")).toBe(true);
    expect(canAddCompany("tenant_admin")).toBe(true);
    expect(canAddCompany("platform_owner")).toBe(true);
    for (const role of ["company_owner", "company_admin", "manager", "operator", "viewer", "", null, undefined]) {
      expect(canAddCompany(role)).toBe(false);
    }
  });

  it("sem violações de acessibilidade com a lista aberta", async () => {
    const user = userEvent.setup();
    const { baseElement } = renderSwitcher();
    await user.click(screen.getByRole("button", { name: /Empresa atual/u }));
    await screen.findByRole("list", { name: "Suas empresas" });
    await expectNoAxeViolations(baseElement);
  });
});
