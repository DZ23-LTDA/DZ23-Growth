import { act, cleanup, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkspaceProvider } from "@/providers/WorkspaceProvider";
import { useWorkspace } from "@/providers/useWorkspace";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { useAuthStore } from "@/stores/authStore";
import type { Tenant } from "@/types/tenant";

const authState = vi.hoisted(() => ({
  loading: false,
  isAuthenticated: false,
}));

const workspaceServiceMock = vi.hoisted(() => ({
  load: vi.fn(),
  saveFavorites: vi.fn(),
  saveRecents: vi.fn(),
  savePreferences: vi.fn(),
}));

vi.mock("@/config/runtime", () => ({
  runtime: { USE_REST_API: true },
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/services/workspace/WorkspaceRepository", () => ({
  WorkspaceService: workspaceServiceMock,
}));

function TrackRecentOnMount() {
  const workspace = useWorkspace();
  const tracked = useRef(false);

  useEffect(() => {
    if (tracked.current) return;
    tracked.current = true;
    workspace.trackRecent({
      id: "/dashboard",
      kind: "page",
      label: "Dashboard",
      path: "/dashboard",
    });
  }, [workspace]);

  return null;
}

function TrackRecentSequence({ path }: { path: string }) {
  const workspace = useWorkspace();

  useEffect(() => {
    workspace.trackRecent({
      id: path,
      kind: "page",
      label: path === "/dashboard/agenda" ? "Agenda" : "Tarefas",
      path,
    });
  }, [path, workspace]);

  return null;
}

function FavoritePinHarness() {
  const workspace = useWorkspace();
  const tracked = useRef(false);

  useEffect(() => {
    if (tracked.current) return;
    tracked.current = true;
    workspace.addFavorite({
      id: "/finance",
      kind: "page",
      label: "Financeiro",
      path: "/finance",
    });
    workspace.addFavorite({
      id: "/dashboard",
      kind: "page",
      label: "Dashboard",
      path: "/dashboard",
    });
    workspace.setFavoritePinned("page", "/dashboard", true);
  }, [workspace]);

  return null;
}

describe("WorkspaceProvider", () => {
  beforeEach(() => {
    authState.loading = false;
    authState.isAuthenticated = false;
    workspaceServiceMock.load.mockReset();
    workspaceServiceMock.saveFavorites.mockReset();
    workspaceServiceMock.saveRecents.mockReset();
    workspaceServiceMock.savePreferences.mockReset();
    workspaceServiceMock.load.mockResolvedValue({
      favorites: [],
      recents: [],
      preferences: {},
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not call workspace API while the user is unauthenticated", async () => {
    render(
      <WorkspaceProvider>
        <TrackRecentOnMount />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(workspaceServiceMock.load).not.toHaveBeenCalled();
    expect(workspaceServiceMock.saveRecents).not.toHaveBeenCalled();
  });

  it("loads and persists recents when the user is authenticated", async () => {
    authState.isAuthenticated = true;

    render(
      <WorkspaceProvider>
        <TrackRecentOnMount />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(workspaceServiceMock.load).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_250);
    });

    expect(workspaceServiceMock.saveRecents).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "/dashboard",
        kind: "page",
        path: "/dashboard",
        visits: 1,
      }),
    ]);
  });

  it("does not flush a pending recent after authentication is lost", async () => {
    authState.isAuthenticated = true;

    const { rerender } = render(
      <WorkspaceProvider>
        <TrackRecentOnMount />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    authState.isAuthenticated = false;
    rerender(
      <WorkspaceProvider>
        <TrackRecentOnMount />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_250);
    });

    expect(workspaceServiceMock.saveRecents).not.toHaveBeenCalled();
  });

  it("coalesces fast route tracking into one recents persistence call", async () => {
    authState.isAuthenticated = true;

    const { rerender } = render(
      <WorkspaceProvider>
        <TrackRecentSequence path="/dashboard/agenda" />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });

    rerender(
      <WorkspaceProvider>
        <TrackRecentSequence path="/dashboard/tarefas" />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_000);
    });

    expect(workspaceServiceMock.saveRecents).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_250);
    });

    expect(workspaceServiceMock.saveRecents).toHaveBeenCalledTimes(1);
    expect(workspaceServiceMock.saveRecents).toHaveBeenCalledWith([
      expect.objectContaining({
        id: "/dashboard/tarefas",
        kind: "page",
        path: "/dashboard/tarefas",
        visits: 1,
      }),
    ]);
  });

  describe("J2-D3: atalhos por pessoa e empresa", () => {
    const visit = (path: string, label: string) => ({ id: path, kind: "page", label, path, lastVisitedAt: "2026-12-22T10:00:00.000Z", visits: 1 });
    const inCompany = (id: string) => ({ tenant: { company: { id } } as Tenant, tenants: [], switchTenant: async () => undefined }) satisfies TenantContextValue;
    function Shortcuts() {
      const { recents, favorites } = useWorkspace();
      return <p data-testid="atalhos">{[...recents, ...favorites].map((item) => item.label).join(", ")}</p>;
    }
    const tree = (company: string) => <TenantContext.Provider value={inCompany(company)}><WorkspaceProvider><Shortcuts /></WorkspaceProvider></TenantContext.Provider>;
    const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

    beforeEach(() => {
      authState.isAuthenticated = true;
      useAuthStore.setState({ ready: true, selectedCompanyId: "empresa-1", accessCompanyId: "empresa-1", tenant: null, access: {
        profileId: "p", profileName: "Vendedora", isOwner: false, scopes: { bankAccountIds: "all", costCenterIds: "all" }, grants: [{ resource: "sales", actions: ["view"], ownOnly: true }],
      } });
    });
    // A tela sai antes de o acesso ser limpo: limpar com ela montada muda o estado fora do act.
    afterEach(() => { cleanup(); useAuthStore.getState().clear(); });

    it("atalho para tela que a pessoa não pode abrir não aparece; o resto continua, inclusive a subpágina", async () => {
      workspaceServiceMock.load.mockResolvedValue({
        recents: [visit("/dashboard/relatorios", "Relatórios"), visit("/dashboard/vendas", "Vendas"), visit("/dashboard", "Início")],
        favorites: [{ ...visit("/dashboard/estoque/lotes", "Lotes"), order: 0, favoritedAt: "2026-12-22T10:00:00.000Z" }, "vendas"], preferences: {},
      });
      const { getByTestId } = render(tree("empresa-1"));
      await flush();
      expect(getByTestId("atalhos")).toHaveTextContent(/^Vendas, Início$/u);
    });

    it("trocar de empresa lê os atalhos da nova e não leva os da anterior", async () => {
      workspaceServiceMock.load.mockResolvedValueOnce({ favorites: [], recents: [visit("/dashboard/vendas", "Vendas")], preferences: {} });
      const { getByTestId, rerender } = render(tree("empresa-1"));
      await flush();
      expect(getByTestId("atalhos")).toHaveTextContent("Vendas");
      rerender(tree("empresa-2"));
      await flush();
      expect(workspaceServiceMock.load).toHaveBeenCalledTimes(2);
      expect(getByTestId("atalhos")).toBeEmptyDOMElement();
    });
  });

  it("pins favorites to the top and persists the new order", async () => {
    authState.isAuthenticated = true;

    render(
      <WorkspaceProvider>
        <FavoritePinHarness />
      </WorkspaceProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const latestFavorites = workspaceServiceMock.saveFavorites.mock.calls.at(-1)?.[0];
    expect(latestFavorites).toEqual([
      expect.objectContaining({ id: "/dashboard", pinned: true, order: 0 }),
      expect.objectContaining({ id: "/finance", pinned: false, order: 1 }),
    ]);
  });
});
