import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Tenant } from "@/types/tenant";

import { SelectCompanyPage } from "./SelectCompanyPage";

const switchTenant = vi.fn<(companyId: string) => Promise<void>>();
let tenants: Tenant[] = [];
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: tenants[0], tenants, switchTenant }),
}));

function makeTenant(id: string, name: string, businessBranch: string | null): Tenant {
  return {
    company: { id, name, slug: id, plan: "growth", branding: { brandName: name, accent: "#2563eb" }, createdAt: null, businessBranch },
    workspace: { id: `w-${id}`, companyId: id, name, slug: id },
    membership: { id: `m-${id}`, userId: "u1", companyId: id, workspaceId: `w-${id}`, role: "owner" },
  };
}

function Where() {
  const location = useLocation();
  return <p data-testid="local">{location.pathname}</p>;
}

function renderPage() {
  render(
    <MemoryRouter initialEntries={["/select-company"]}>
      <Routes>
        <Route path="/select-company" element={<SelectCompanyPage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  switchTenant.mockReset();
  tenants = [makeTenant("empresa-a", "Alfa Comércio", "comercio"), makeTenant("empresa-b", "Beta Serviços", null)];
});

describe("SelectCompanyPage (F1-E2)", () => {
  it("mostra o ramo e o papel em português, sem código interno", () => {
    renderPage();
    expect(screen.getByText("Comércio · Proprietário")).toBeInTheDocument();
    expect(screen.getByText("Ramo não definido · Proprietário")).toBeInTheDocument();
    expect(screen.queryByText(/owner/u)).not.toBeInTheDocument();
  });

  it("acessar outra empresa usa a troca no servidor (que já leva ao Início)", async () => {
    switchTenant.mockResolvedValue();
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Acessar Beta Serviços" }));
    expect(switchTenant).toHaveBeenCalledWith("empresa-b");
  });

  it("a empresa em uso só abre o Início", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Continuar em Alfa Comércio" }));
    expect(switchTenant).not.toHaveBeenCalled();
    expect(screen.getByTestId("local")).toHaveTextContent("/dashboard");
  });

  it("se a troca falha, explica e deixa tentar outra", async () => {
    switchTenant.mockRejectedValue(new Error("Esta empresa está suspensa. Fale com o administrador dela ou escolha outra empresa."));
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "Acessar Beta Serviços" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Esta empresa está suspensa. Fale com o administrador dela ou escolha outra empresa."),
    );
    expect(screen.getByRole("button", { name: "Acessar Beta Serviços" })).toBeEnabled();
  });
});
