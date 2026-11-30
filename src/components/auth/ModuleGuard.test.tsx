import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ModuleGuard } from "./ModuleGuard";

const state = vi.hoisted(() => ({
  useRestApi: true,
  localActive: {} as Record<string, boolean>,
  workspaceActiveMap: {} as Record<string, boolean>,
  workspaceLoading: false,
  currentUser: { role: "admin" } as { role: string; isPlatformAdmin?: boolean } | null,
  subscriptionLoading: false,
  featureAllowed: true,
}));

vi.mock("@/config/runtime", () => ({
  runtime: {
    get USE_REST_API() {
      return state.useRestApi;
    },
  },
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: state.currentUser }),
}));

vi.mock("@/features/billing/useSubscription", () => ({
  useSubscription: () => ({
    loading: state.subscriptionLoading,
    hasFeature: () => state.featureAllowed,
  }),
}));

vi.mock("@/features/modules/workspaceModulesApi", () => ({
  useWorkspaceModulesState: () => ({
    activeMap: state.workspaceActiveMap,
    isLoading: state.workspaceLoading,
  }),
}));

vi.mock("@/stores/modulesStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/modulesStore")>();

  return {
    ...actual,
    useModulesStore: (selector: (state: { active: Record<string, boolean> }) => unknown) =>
      selector({ active: state.localActive }),
  };
});

function renderGuard(moduleId = "inventory") {
  render(
    <MemoryRouter>
      <ModuleGuard moduleId={moduleId}>
        <div>module content</div>
      </ModuleGuard>
    </MemoryRouter>,
  );
}

describe("ModuleGuard", () => {
  beforeEach(() => {
    state.useRestApi = true;
    state.localActive = {};
    state.workspaceActiveMap = {};
    state.workspaceLoading = false;
    state.currentUser = { role: "admin" };
    state.subscriptionLoading = false;
    state.featureAllowed = true;
  });

  it("uses backend workspace module state in API mode instead of local store state", () => {
    state.localActive = { inventory: true };
    state.workspaceActiveMap = { inventory: false };

    renderGuard("inventory");

    expect(screen.queryByText("module content")).not.toBeInTheDocument();
    expect(screen.getByText("Módulo não instalado")).toBeInTheDocument();
  });

  it("keeps local module state available in mock mode", () => {
    state.useRestApi = false;
    state.localActive = { inventory: true };
    state.workspaceActiveMap = { inventory: false };

    renderGuard("inventory");

    expect(screen.getByText("module content")).toBeInTheDocument();
  });

  it("allows platform owner to bypass licensing but not workspace installation", () => {
    state.currentUser = { role: "platform_owner" };
    state.workspaceActiveMap = { whatsapp: false };
    state.featureAllowed = false;

    renderGuard("whatsapp");

    expect(screen.queryByText("module content")).not.toBeInTheDocument();
    expect(screen.getByText("Módulo não instalado")).toBeInTheDocument();
  });

  it("allows platform owner into an explicitly installed workspace module", () => {
    state.currentUser = { role: "platform_owner" };
    state.workspaceActiveMap = { whatsapp: true };
    state.featureAllowed = false;

    renderGuard("whatsapp");

    expect(screen.getByText("module content")).toBeInTheDocument();
  });
});
