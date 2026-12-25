import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { useDemoData } from "@/features/missions/useDemoData";
import { useMissions } from "@/features/missions/useMissions";
import { useMetricCatalog, useOperationalSummary, useReportLibrary } from "@/features/reports/hooks";
import { CompanyZoneProvider } from "@/providers/CompanyZoneProvider";
import { useAuthStore } from "@/stores/authStore";
import type { Tenant } from "@/types/tenant";

/**
 * FIX-J2 (J2-D2): ao sair, `authStore.clear()` tira a sessão e o cache é limpo, mas a empresa continua no provedor por um instante.
 * Quem ainda está na tela pedia tudo de novo SEM sessão (400 no console). O pedido não pode sair.
 */
const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const settings = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: settings }));

const TENANT: TenantContextValue = {
  tenant: { company: { id: "empresa-1" }, workspace: { id: "ws-1" }, membership: { userId: "usuario-1" } } as Tenant, tenants: [], switchTenant: async () => undefined,
};

function Readers() {
  useMissions();
  useDemoData();
  useReportLibrary();
  useMetricCatalog();
  useOperationalSummary("mes_atual");
  return null;
}

function mount(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = () => <QueryClientProvider client={client}><TenantContext.Provider value={{ ...TENANT }}><CompanyZoneProvider>{children}</CompanyZoneProvider></TenantContext.Provider></QueryClientProvider>;
  const view = render(tree());
  return { client, redraw: () => view.rerender(tree()) };
}

describe("J2-D2: depois de sair a tela não pede mais nada", () => {
  beforeEach(() => {
    http.get.mockReset().mockResolvedValue({ data: {} });
    settings.get.mockReset().mockResolvedValue({ businessTimezone: "America/Manaus" });
    useAuthStore.getState().clear();
  });

  it("com sessão pede o fuso e as leituras; ao sair, com o cache limpo, nenhum pedido novo", async () => {
    useAuthStore.getState().setSession({ accessToken: "token-sintetico" });
    const { client, redraw } = mount(<Readers />);
    await waitFor(() => expect(settings.get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(http.get).toHaveBeenCalledTimes(5));

    await act(async () => {
      client.clear();
      useAuthStore.getState().clear();
      redraw();
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(settings.get).toHaveBeenCalledTimes(1);
    expect(http.get).toHaveBeenCalledTimes(5);
  });

  it("ao entrar de novo volta a pedir", async () => {
    mount(<Readers />);
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(settings.get).not.toHaveBeenCalled();
    expect(http.get).not.toHaveBeenCalled();
    act(() => useAuthStore.getState().setSession({ accessToken: "token-sintetico" }));
    await waitFor(() => expect(settings.get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(http.get).toHaveBeenCalledTimes(5));
  });
});