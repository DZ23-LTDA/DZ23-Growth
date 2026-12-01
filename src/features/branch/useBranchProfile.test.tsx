import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BRANCH_PROFILES } from "@/app/modules/branch-profiles";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { useBranchProfile } from "@/features/branch/useBranchProfile";
import { useTerm } from "@/features/branch/useTerm";
import { CompanySettingsApiClient } from "@/services/company-settings.service";

vi.mock("@/services/company-settings.service", () => ({
  CompanySettingsApiClient: { get: vi.fn() },
}));

const getSettings = vi.mocked(CompanySettingsApiClient.get);

const tenantValue = {
  tenant: { company: { id: "empresa-a" } },
  tenants: [],
  switchTenant: vi.fn(),
} as unknown as TenantContextValue;

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>{children}</TenantContext.Provider>
    </QueryClientProvider>
  );
}

describe("useBranchProfile e useTerm", () => {
  beforeEach(() => {
    getSettings.mockReset();
  });

  it("lê o ramo das configurações da empresa atual", async () => {
    getSettings.mockResolvedValue({ tenantId: "t", companyId: "empresa-a", businessBranch: "servicos" });
    const { result } = renderHook(() => useBranchProfile(), { wrapper });

    await waitFor(() => expect(result.current).toBe(BRANCH_PROFILES.servicos));
    expect(getSettings).toHaveBeenCalledWith("empresa-a");
  });

  it("enquanto carrega ou se a leitura falha, usa o perfil sem ramo (nada some do menu)", async () => {
    getSettings.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useBranchProfile(), { wrapper });

    expect(result.current).toBe(BRANCH_PROFILES.nao_definido);
    await waitFor(() => expect(getSettings).toHaveBeenCalled());
    expect(result.current).toBe(BRANCH_PROFILES.nao_definido);
  });

  it("useTerm devolve o termo do ramo", async () => {
    getSettings.mockResolvedValue({ tenantId: "t", companyId: "empresa-a", businessBranch: "servicos" });
    const { result } = renderHook(() => useTerm("item"), { wrapper });

    await waitFor(() => expect(result.current).toBe("Serviço"));
  });
});
