import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ModuleNotInstalledPage } from "./ModuleNotInstalledPage";

const state = vi.hoisted(() => ({
  activeMap: { products: false, finance: true } as Record<string, boolean>,
  activate: vi.fn<(moduleId: string) => Promise<unknown>>(),
}));

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { role: "admin" } }),
}));

vi.mock("@/features/modules/workspaceModulesApi", () => ({
  useWorkspaceModulesState: () => ({
    activeMap: state.activeMap,
    activate: state.activate,
  }),
}));

vi.mock("@/components/sofia/SofiaMascot", () => ({
  SofiaMascot: () => <span data-testid="sofia" />,
}));

describe("ModuleNotInstalledPage", () => {
  beforeEach(() => {
    state.activeMap = { products: false, finance: true };
    state.activate.mockReset();
    state.activate.mockResolvedValue(undefined);
  });

  it("installs missing dependencies and then the requested module", async () => {
    render(
      <MemoryRouter>
        <ModuleNotInstalledPage moduleId="fiscal" />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Instalar Fiscal / Notas Fiscais" }));

    await waitFor(() => expect(state.activate).toHaveBeenCalledTimes(2));
    expect(state.activate).toHaveBeenNthCalledWith(1, "products");
    expect(state.activate).toHaveBeenNthCalledWith(2, "fiscal");
  });

  it("does not reinstall dependencies already active for the company", async () => {
    state.activeMap = { products: true, finance: true };

    render(
      <MemoryRouter>
        <ModuleNotInstalledPage moduleId="fiscal" />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Instalar Fiscal / Notas Fiscais" }));

    await waitFor(() => expect(state.activate).toHaveBeenCalledTimes(1));
    expect(state.activate).toHaveBeenCalledWith("fiscal");
  });
});
