import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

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
