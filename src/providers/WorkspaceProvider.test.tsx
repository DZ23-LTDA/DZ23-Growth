import { act, render } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkspaceProvider } from "@/providers/WorkspaceProvider";
import { useWorkspace } from "@/providers/useWorkspace";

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
