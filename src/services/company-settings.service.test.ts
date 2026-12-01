import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { CompanySettingsApiClient } from "./company-settings.service";

import type { CompanySettingsDto, CompanySettingsPatch } from "./company-settings.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    patch: vi.fn(),
  },
}));

describe("CompanySettingsApiClient — ramo da empresa (F1-A4)", () => {
  beforeEach(() => {
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.get).mockReset();
  });

  it("envia ramo, subtipo e origem no PATCH das configurações e devolve o que o servidor gravou", async () => {
    const saved: CompanySettingsDto = {
      tenantId: "t1",
      companyId: "c1",
      businessBranch: "comercio",
      businessSubtype: "varejo",
      branchSource: "cnae",
      branchConfirmedAt: "2026-12-01T12:00:00.000Z",
      cnaeSecondary: ["9511800"],
      onboardingState: { dismissedMissions: [], demoBatchId: null },
    };
    vi.mocked(api.patch).mockResolvedValue({ success: true, data: saved });
    const patch: CompanySettingsPatch = { businessBranch: "comercio", businessSubtype: "varejo", branchSource: "cnae" };

    const result = await CompanySettingsApiClient.update("c1", patch);

    expect(api.patch).toHaveBeenCalledWith(
      "/api/companies/c1/settings",
      { businessBranch: "comercio", businessSubtype: "varejo", branchSource: "cnae" },
      { retry: false, skipGlobalErrorHandler: true },
    );
    expect(result.businessBranch).toBe("comercio");
    expect(result.branchConfirmedAt).toBe("2026-12-01T12:00:00.000Z");
    expect(result.onboardingState?.demoBatchId).toBeNull();
  });

  it("aceita null para limpar o subtipo", async () => {
    vi.mocked(api.patch).mockResolvedValue({ success: true, data: { tenantId: "t1", companyId: "c1", businessBranch: "misto" } });

    await CompanySettingsApiClient.update("c1", { businessSubtype: null });

    expect(vi.mocked(api.patch).mock.calls[0]?.[1]).toEqual({ businessSubtype: null });
  });
});
