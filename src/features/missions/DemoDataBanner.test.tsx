import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import { DemoDataBanner } from "./DemoDataBanner";
import { demoDataQueryKey } from "./useDemoData";

vi.mock("@/lib/api", () => ({
  api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

const getMock = vi.mocked(api.get);
const deleteMock = vi.mocked(api.delete);

const tenantValue = {
  tenant: { company: { id: "empresa-a" } },
  tenants: [],
  switchTenant: vi.fn(),
} as unknown as TenantContextValue;

function renderBanner(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>{children}</TenantContext.Provider>
    </QueryClientProvider>
  );
  const view = render(<Wrapper><DemoDataBanner /></Wrapper>);
  return { ...view, client };
}

describe("DemoDataBanner (F1-F3)", () => {
  beforeEach(() => {
    getMock.mockReset();
    deleteMock.mockReset();
  });

  it("sem demonstração carregada: não mostra nada", async () => {
    getMock.mockResolvedValue({ data: { loaded: false, records: 0, canManage: true } });
    const { container } = renderBanner();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/demo-data", expect.anything()));
    expect(container).toBeEmptyDOMElement();
  });

  it("com demonstração: mostra a faixa e \"Remover demonstração\" tira tudo com um clique e atualiza as telas", async () => {
    getMock
      .mockResolvedValueOnce({ data: { loaded: true, records: 18, canManage: true } })
      .mockResolvedValue({ data: { loaded: false, records: 0, canManage: true } });
    deleteMock.mockResolvedValue({ data: { removed: 18 } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Uma lista já em cache (ex.: clientes) precisa ser recarregada depois da remoção.
    client.setQueryData(["contacts", "empresa-a"], [{ id: "c1", __demo: true }]);
    const { container } = renderBanner(client);

    expect(await screen.findByText(/você está vendo dados de demonstração/i)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole("button", { name: "Remover demonstração" }));

    expect(deleteMock).toHaveBeenCalledWith("/api/demo-data", expect.anything());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(client.getQueryState(["contacts", "empresa-a"])?.isInvalidated).toBe(true);
  });

  it("quem não pode remover vê a faixa sem o botão, com quem procurar", async () => {
    getMock.mockResolvedValue({ data: { loaded: true, records: 18, canManage: false } });
    renderBanner();
    expect(await screen.findByText(/você está vendo dados de demonstração/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remover demonstração" })).not.toBeInTheDocument();
    expect(screen.getByText(/peça ao dono ou a um administrador/i)).toBeInTheDocument();
  });

  it("falha ao remover: avisa com a próxima ação e mantém a faixa", async () => {
    getMock.mockResolvedValue({ data: { loaded: true, records: 18, canManage: true } });
    deleteMock.mockRejectedValue(new Error("offline"));
    renderBanner();
    await userEvent.click(await screen.findByRole("button", { name: "Remover demonstração" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/não foi possível remover.*tente de novo/i);
    expect(screen.getByText(/você está vendo dados de demonstração/i)).toBeInTheDocument();
  });

  it("resposta inesperada do servidor conta como sem demonstração", async () => {
    getMock.mockResolvedValue({ data: { missions: [] } });
    const { container } = renderBanner();
    await waitFor(() => expect(getMock).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("o cache é por empresa", () => {
    expect(demoDataQueryKey("empresa-a")).not.toEqual(demoDataQueryKey("empresa-b"));
  });
});
