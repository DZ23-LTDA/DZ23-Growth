import { describe, expect, it, vi } from "vitest";

import { RestWorkspaceRepository } from "./WorkspaceRepository";
import type { WorkspaceLayout } from "@/types/workspace";

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  api: apiMock,
}));

vi.mock("@/lib/tenantStorage", () => ({
  getActiveTenantId: () => "tenant_1",
}));

describe("RestWorkspaceRepository", () => {
  it("loads workspace layout from the backend envelope", async () => {
    const layout: WorkspaceLayout = {
      favorites: [{
        id: "/dashboard",
        kind: "page",
        label: "Dashboard",
        path: "/dashboard",
        order: 1,
        favoritedAt: "2026-07-05T00:00:00.000Z",
      }],
      recents: [],
      preferences: {
        showFavorites: true,
        showRecents: false,
        recentsLimit: 4,
        favoritesCollapsed: false,
        recentsCollapsed: true,
      },
    };
    apiMock.get.mockResolvedValueOnce({ success: true, data: layout });

    await expect(new RestWorkspaceRepository().load()).resolves.toEqual(layout);
    expect(apiMock.get).toHaveBeenCalledWith("/api/workspace");
  });

  it("persists workspace sections through real backend endpoints", async () => {
    apiMock.put.mockResolvedValue({});
    const repository = new RestWorkspaceRepository();

    await repository.saveFavorites([]);
    await repository.saveRecents([]);
    await repository.savePreferences({
      showFavorites: false,
      showRecents: true,
      recentsLimit: 6,
      favoritesCollapsed: true,
      recentsCollapsed: false,
      initialOnboarding: {
        completedAt: "2026-07-05T00:00:00.000Z",
        company: {
          name: "DZ23",
          segment: "",
          phone: "",
          site: "",
          cnpj: "",
          cep: "",
        },
        modules: ["CRM", "WhatsApp"],
        skill: "Serviços",
        attendance: "hibrido",
        hours: "Seg-Sex 09h-18h",
      },
    });

    expect(apiMock.put).toHaveBeenNthCalledWith(
      1,
      "/api/workspace/favorites",
      [],
      expect.objectContaining({ idempotencyKey: expect.stringContaining("workspace:tenant_1:favorites:") }),
    );
    expect(apiMock.put).toHaveBeenNthCalledWith(
      2,
      "/api/workspace/recents",
      [],
      expect.objectContaining({ idempotencyKey: expect.stringContaining("workspace:tenant_1:recents:") }),
    );
    expect(apiMock.put).toHaveBeenNthCalledWith(
      3,
      "/api/workspace/preferences",
      expect.objectContaining({
        initialOnboarding: expect.objectContaining({
          skill: "Serviços",
          modules: ["CRM", "WhatsApp"],
        }),
        recentsLimit: 6,
      }),
      expect.objectContaining({ idempotencyKey: expect.stringContaining("workspace:tenant_1:preferences:") }),
    );
  });
});
