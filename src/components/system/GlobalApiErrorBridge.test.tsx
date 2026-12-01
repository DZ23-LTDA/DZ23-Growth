import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { emitGlobalError } from "@/lib/http/errorEvents";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { GlobalApiErrorBridge } from "./GlobalApiErrorBridge";

/*
 * F1-FIX11: um 403 numa consulta auxiliar (GET) não pode cobrir a tela inteira com "Acesso restrito".
 * Cada tela trata o próprio "sem permissão"; 403 de gravação avisa por toast sem cobrir a tela;
 * 401 (sessão expirada) continua bloqueando como antes.
 */
const toastMock = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const forbiddenBody = {
  success: false,
  data: null,
  error: { code: "FORBIDDEN", message: "Você não tem permissão para esta ação." },
  requestId: "req_403",
};

function mockFetchByPath(routes: Record<string, () => Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) throw new Error(`rota não simulada: ${path}`);
    return route();
  });
}

/** Tela de Financeiro mínima: lista principal (com estado próprio) + consulta auxiliar de centros de custo. */
function FinanceiroScreen() {
  const main = useQuery({
    queryKey: ["invoices"],
    queryFn: () => api.get<{ data: { id: string }[] }>("/api/invoices", { retry: false }),
    retry: false,
  });
  useQuery({
    queryKey: ["cost-centers"],
    queryFn: () => api.get("/api/cost-centers", { retry: false }),
    retry: false,
  });
  const kind = useScreenState(main, { isEmpty: () => false });
  return (
    <main>
      <h1>Financeiro</h1>
      {kind === "ready" ? <p>Lista de lançamentos</p> : <ScreenState kind={kind} />}
    </main>
  );
}

function renderWithBridge(ui: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/financeiro"]}>
        {ui}
        <GlobalApiErrorBridge />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("GlobalApiErrorBridge — política de 403", () => {
  beforeEach(() => {
    toastMock.error.mockReset();
    toastMock.warning.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GET auxiliar com 403 não cobre a tela de Financeiro nem dispara aviso", async () => {
    const fetchMock = mockFetchByPath({
      "/api/invoices": () => jsonResponse(200, { data: [{ id: "inv-1" }] }),
      "/api/cost-centers": () => jsonResponse(403, forbiddenBody),
    });

    renderWithBridge(<FinanceiroScreen />);

    expect(await screen.findByText("Lista de lançamentos")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // Dá tempo para o evento global do 403 chegar ao bridge.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.queryByText("Acesso restrito")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Financeiro" })).toBeInTheDocument();
    expect(screen.getByText("Lista de lançamentos")).toBeVisible();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it("quando o recurso principal é negado, a tela mostra o próprio estado 'sem permissão', sem tela cheia", async () => {
    mockFetchByPath({
      "/api/invoices": () => jsonResponse(403, forbiddenBody),
      "/api/cost-centers": () => jsonResponse(200, { data: [] }),
    });

    renderWithBridge(<FinanceiroScreen />);

    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(screen.queryByText("Acesso restrito")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Financeiro" })).toBeInTheDocument();
  });

  it("403 numa gravação avisa com toast claro e não cobre a tela", async () => {
    mockFetchByPath({
      "/api/invoices": () => jsonResponse(403, forbiddenBody),
    });

    renderWithBridge(<h1>Financeiro</h1>);

    await act(async () => {
      await expect(api.post("/api/invoices", { amount: 10 }, { retry: false })).rejects.toBeInstanceOf(ApiError);
    });

    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(toastMock.error).toHaveBeenCalledWith("Você não tem permissão para esta ação.", expect.anything());
    expect(screen.queryByText("Acesso restrito")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Financeiro" })).toBeInTheDocument();
  });

  it("403 sem método conhecido avisa por toast, mas também não cobre a tela", () => {
    renderWithBridge(<h1>Financeiro</h1>);

    act(() => {
      emitGlobalError(new ApiError({ code: "forbidden", message: "Sem permissão.", httpStatus: 403 }));
    });

    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Acesso restrito")).not.toBeInTheDocument();
  });

  it("401 (sessão expirada) continua bloqueando a tela", () => {
    renderWithBridge(<h1>Financeiro</h1>);

    act(() => {
      emitGlobalError(new ApiError({ code: "unauthorized", message: "Sessão expirada.", httpStatus: 401 }), { method: "GET" });
    });

    expect(screen.getByText("Sessão expirada")).toBeInTheDocument();
  });
});
