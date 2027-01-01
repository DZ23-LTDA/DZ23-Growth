import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { queryClient as appQueryClient } from "@/lib/query-client";

const mocks = vi.hoisted(() => ({
  signOut: vi.fn().mockResolvedValue(undefined),
  getOverview: vi.fn().mockResolvedValue({
    activeTenants: 0,
    activeCompanies: 0,
    activeUsers: 0,
    monthlyRevenue: 0,
    monthlyRevenueAvailable: false,
    criticalErrors: 0,
    webhooksFailing: 0,
    servicesOffline: 0,
    sofiaUsage: 0,
    storageUsageMb: 0,
    automationsRun: 0,
    topPlan: "none",
    recentAudit: [],
  }),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ signOut: mocks.signOut }),
}));

vi.mock("./PlatformGate", () => ({
  PlatformGate: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/features/platform-admin/PlatformAdminRepository", () => ({
  getPlatformAdminRepository: () => ({
    getOverview: mocks.getOverview,
    listWebhooks: async () => [],
    listServices: async () => [],
  }),
}));

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

describe("Admin Master shell", () => {
  it("offers an accessible logout action and navigates to login after sign-out", async () => {
    const { AdminMasterPlatformShell } = await import("./PlatformShell");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/visao-geral"]}>
          <Routes>
            <Route path="*" element={<><AdminMasterPlatformShell /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Sair da conta" }));

    await waitFor(() => expect(mocks.signOut).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/auth/login"));
  });

  it.each([
    ["restaurado", /ainda não liberado/u], ["conferindo", /ainda não liberado/u], [null, /Não foi possível ver se o banco/u], ["liberado", null],
  ])("mostra em todas as páginas que o banco ainda não está liberado (%s)", async (databaseRecovery, text) => {
    const { AdminMasterPlatformShell } = await import("./PlatformShell");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mocks.getOverview.mockResolvedValueOnce({ criticalErrors: 0, databaseRecovery });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/clientes"]}><AdminMasterPlatformShell /></MemoryRouter>
      </QueryClientProvider>,
    );
    if (text) expect(await screen.findByText(text)).toBeInTheDocument();
    else {
      await waitFor(() => expect(queryClient.getQueryData(["admin-master", "overview"])).toBeDefined());
      expect(screen.queryByText(/banco/u)).not.toBeInTheDocument();
    }
  });

  it("painel já aberto: o aviso do banco aparece sozinho, ao voltar para a janela também, fica se a rede falhar e sai quando o banco é liberado", async () => {
    const { AdminMasterPlatformShell } = await import("./PlatformShell");
    const { OverviewPage } = await import("@/pages/admin-master/pages");
    const healthy = await mocks.getOverview();
    const state = (databaseRecovery: string) => ({ ...healthy, databaseRecovery });
    // As mesmas opções do sistema, que não buscam de novo por conta própria.
    const queryClient = new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() });
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const show = (value: DocumentVisibilityState) => act(async () => { visible.mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); await vi.advanceTimersByTimeAsync(10); });
    const wait = (minutes: number) => act(async () => { await vi.advanceTimersByTimeAsync(minutes * 60_000); });
    const waiting = () => screen.queryByText("Banco vindo de uma cópia, ainda não liberado");
    vi.useFakeTimers();
    try {
      mocks.getOverview.mockReset().mockResolvedValue(state("liberado"));
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/visao-geral"]}>
            <Routes><Route element={<AdminMasterPlatformShell />}><Route path="*" element={<OverviewPage />} /></Route></Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await wait(1);
      expect(waiting()).not.toBeInTheDocument();
      expect(mocks.getOverview).toHaveBeenCalledTimes(1);
      mocks.getOverview.mockResolvedValue(state("restaurado"));
      await wait(5);
      expect(waiting()).toBeInTheDocument();
      expect(mocks.getOverview).toHaveBeenCalledTimes(2);
      mocks.getOverview.mockRejectedValue(new Error("sem rede"));
      await wait(10);
      expect(mocks.getOverview).toHaveBeenCalledTimes(4);
      expect(waiting()).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("Crítico: o banco veio de uma cópia");
      mocks.getOverview.mockResolvedValue(state("liberado"));
      await wait(5);
      expect(waiting()).not.toBeInTheDocument();
      // Janela escondida não busca; ao voltar, busca na hora.
      await show("hidden");
      mocks.getOverview.mockClear().mockResolvedValue(state("conferindo"));
      await wait(30);
      expect(mocks.getOverview).not.toHaveBeenCalled();
      await show("visible");
      expect(mocks.getOverview).toHaveBeenCalledTimes(1);
      expect(waiting()).toBeInTheDocument();
      await show("hidden");
      await show("visible");
      expect(mocks.getOverview).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      visible.mockRestore();
      queryClient.clear();
      mocks.getOverview.mockReset().mockResolvedValue(healthy);
    }
  });

  it("shares the overview request with the overview page", async () => {
    mocks.getOverview.mockClear();
    const { AdminMasterPlatformShell } = await import("./PlatformShell");
    const { OverviewPage } = await import("@/pages/admin-master/pages");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/visao-geral"]}>
          <Routes>
            <Route path="/" element={<AdminMasterPlatformShell />}>
              <Route path="visao-geral" element={<OverviewPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText("Visão geral da plataforma");
    expect(mocks.getOverview).toHaveBeenCalledOnce();
  });
});
