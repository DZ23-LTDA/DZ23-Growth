import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MissionsResponse } from "@/app/modules/missions";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import { MissionsPanel } from "./MissionsPanel";

vi.mock("@/lib/api", () => ({
  api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

const getMock = vi.mocked(api.get);
const postMock = vi.mocked(api.post);

const tenantValue = {
  tenant: { company: { id: "empresa-a" } },
  tenants: [],
  switchTenant: vi.fn(),
} as unknown as TenantContextValue;

const IDS = ["empresa", "equipe", "primeiro_cliente", "whatsapp", "primeiro_produto", "primeira_venda_caixa"] as const;

function missions(status: "feita" | "a_fazer"): MissionsResponse {
  const items = IDS.map((id) => ({ id, status }));
  return { missions: items, done: status === "feita" ? 6 : 0, total: 6 };
}

type DemoStatus = { loaded: boolean; records: number; canManage: boolean };

function serve(missionsResponse: MissionsResponse, demo: DemoStatus[]) {
  const queue = [...demo];
  getMock.mockImplementation(async (path: string) => {
    if (path === "/api/demo-data") return { data: queue.length > 1 ? queue.shift() : queue[0] };
    return { data: missionsResponse };
  });
}

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>
        <MemoryRouter>{children}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>
  );
  return render(<Wrapper><MissionsPanel /></Wrapper>);
}

describe("MissionsPanel — dados de demonstração (F1-F3)", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  it("quem pode vê \"Ver com dados de exemplo\"; carregar chama o servidor e a faixa aparece", async () => {
    serve(missions("a_fazer"), [
      { loaded: false, records: 0, canManage: true },
      { loaded: true, records: 18, canManage: true },
    ]);
    postMock.mockResolvedValue({ data: { created: 18, branch: "comercio" } });
    const { container } = renderPanel();

    const button = await screen.findByRole("button", { name: "Ver com dados de exemplo" });
    await expectNoAxeViolations(container);
    await userEvent.click(button);
    expect(postMock).toHaveBeenCalledWith("/api/demo-data", undefined, expect.anything());
    expect(await screen.findByText(/você está vendo dados de demonstração/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ver com dados de exemplo" })).not.toBeInTheDocument();
  });

  it("sem settings.edit: não oferece carregar", async () => {
    serve(missions("a_fazer"), [{ loaded: false, records: 0, canManage: false }]);
    renderPanel();
    expect(await screen.findByText("0 de 6")).toBeInTheDocument();
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/demo-data", expect.anything()));
    expect(screen.queryByRole("button", { name: "Ver com dados de exemplo" })).not.toBeInTheDocument();
  });

  it("falha ao carregar: aviso com a próxima ação", async () => {
    serve(missions("a_fazer"), [{ loaded: false, records: 0, canManage: true }]);
    postMock.mockRejectedValue(new Error("offline"));
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Ver com dados de exemplo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/não foi possível carregar os dados de exemplo.*tente de novo/i);
  });

  it("com as missões concluídas o painel some, mas a faixa de demonstração continua no Início", async () => {
    serve(missions("feita"), [{ loaded: true, records: 18, canManage: true }]);
    renderPanel();
    expect(await screen.findByText(/você está vendo dados de demonstração/i)).toBeInTheDocument();
    expect(screen.queryByText("Primeiros passos")).not.toBeInTheDocument();
  });
});
