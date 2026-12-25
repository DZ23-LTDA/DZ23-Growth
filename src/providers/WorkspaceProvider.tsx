/**
 * WorkspaceProvider — estado global do Meu Workspace (Favoritos + Recentes).
 *
 * Fonte de verdade: WorkspaceService (backend-ready). Estado local só espelha
 * o repositório. Nunca use localStorage direto — sempre passe pelo service.
 */

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { runtime } from "@/config/runtime";
import { TenantContext } from "@/contexts/tenant-context";
import { useAccess } from "@/features/access/useAccess";
import { useAuth } from "@/hooks/useAuth";
import {
  DEFAULT_WORKSPACE_PREFERENCES,
  EMPTY_WORKSPACE_LAYOUT,
  type WorkspaceEntityKind,
  type WorkspaceFavorite,
  type WorkspaceItem,
  type WorkspaceLayout,
  type WorkspacePreferences,
  type WorkspaceRecentItem,
} from "@/types/workspace";
import { WorkspaceService } from "@/services/workspace/WorkspaceRepository";
import { visibleShortcuts } from "@/providers/visible-shortcuts";
import { WorkspaceContext, type WorkspaceContextValue } from "@/providers/workspace-context";

const RECENTS_PERSIST_DEBOUNCE_MS = 15_000;

function keyOf(kind: WorkspaceEntityKind, id: string): string {
  return `${kind}::${id}`;
}

function orderFavorites(favorites: WorkspaceFavorite[]): WorkspaceFavorite[] {
  return [...favorites]
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return a.order - b.order;
    })
    .map((favorite, order) => ({ ...favorite, order }));
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const { can } = useAccess();
  // Os atalhos são da pessoa NESTA empresa: trocou uma das duas, lê de novo e não grava nada da anterior.
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  const personId = auth.user?.id ?? "";
  const canUseWorkspaceApi = !runtime.USE_REST_API || (!auth.loading && auth.isAuthenticated);
  const [ready, setReady] = useState(false);
  const [layout, setLayout] = useState<WorkspaceLayout>(EMPTY_WORKSPACE_LAYOUT);
  const trackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canUseWorkspaceApiRef = useRef(canUseWorkspaceApi);
  canUseWorkspaceApiRef.current = canUseWorkspaceApi;

  // Carrega layout do repositório na montagem
  useEffect(() => {
    let alive = true;
    if (!canUseWorkspaceApi) {
      setLayout(EMPTY_WORKSPACE_LAYOUT);
      setReady(!auth.loading);
      return () => {
        alive = false;
      };
    }

    setReady(false);
    setLayout(EMPTY_WORKSPACE_LAYOUT);
    WorkspaceService.load()
      .then((data) => {
        if (!alive) return;
        setLayout({
          favorites: orderFavorites(data.favorites),
          recents: [...data.recents].sort(
            (a, b) => new Date(b.lastVisitedAt).getTime() - new Date(a.lastVisitedAt).getTime(),
          ),
          preferences: { ...DEFAULT_WORKSPACE_PREFERENCES, ...data.preferences },
        });
        setReady(true);
      })
      .catch(() => setReady(true));
    return () => {
      alive = false;
    };
  }, [auth.loading, canUseWorkspaceApi, companyId, personId]);

  const isFavorite = useCallback(
    (kind: WorkspaceEntityKind, id: string) =>
      layout.favorites.some((f) => f.kind === kind && f.id === id),
    [layout.favorites],
  );

  useEffect(() => () => {
    if (trackTimer.current) clearTimeout(trackTimer.current);
  }, [canUseWorkspaceApi, companyId, personId]);

  const persistFavorites = useCallback((next: WorkspaceFavorite[]) => {
    setLayout((prev) => ({ ...prev, favorites: next }));
    if (canUseWorkspaceApi) void WorkspaceService.saveFavorites(next);
  }, [canUseWorkspaceApi]);

  const persistRecents = useCallback((next: WorkspaceRecentItem[]) => {
    setLayout((prev) => ({ ...prev, recents: next }));
    if (canUseWorkspaceApi) void WorkspaceService.saveRecents(next);
  }, [canUseWorkspaceApi]);

  const addFavorite = useCallback(
    (item: WorkspaceItem, pinned = false) => {
      setLayout((prev) => {
        if (prev.favorites.some((f) => f.kind === item.kind && f.id === item.id)) return prev;
        const nextOrder =
          prev.favorites.reduce((max, f) => Math.max(max, f.order), -1) + 1;
        const fav: WorkspaceFavorite = {
          ...item,
          order: nextOrder,
          favoritedAt: new Date().toISOString(),
          pinned,
        };
        const next = orderFavorites([...prev.favorites, fav]);
        if (canUseWorkspaceApi) void WorkspaceService.saveFavorites(next);
        return { ...prev, favorites: next };
      });
    },
    [canUseWorkspaceApi],
  );

  const removeFavorite = useCallback((kind: WorkspaceEntityKind, id: string) => {
    setLayout((prev) => {
      const next = prev.favorites.filter((f) => !(f.kind === kind && f.id === id));
      if (canUseWorkspaceApi) void WorkspaceService.saveFavorites(next);
      return { ...prev, favorites: next };
    });
  }, [canUseWorkspaceApi]);

  const setFavoritePinned = useCallback((kind: WorkspaceEntityKind, id: string, pinned: boolean) => {
    setLayout((prev) => {
      const next = orderFavorites(
        prev.favorites.map((favorite) =>
          favorite.kind === kind && favorite.id === id ? { ...favorite, pinned } : favorite,
        ),
      );
      if (canUseWorkspaceApi) void WorkspaceService.saveFavorites(next);
      return { ...prev, favorites: next };
    });
  }, [canUseWorkspaceApi]);

  const toggleFavorite = useCallback(
    (item: WorkspaceItem, pinned = false) => {
      if (isFavorite(item.kind, item.id)) removeFavorite(item.kind, item.id);
      else addFavorite(item, pinned);
    },
    [isFavorite, addFavorite, removeFavorite],
  );

  const reorderFavorites = useCallback(
    (orderedKeys: string[]) => {
      setLayout((prev) => {
        const byKey = new Map(prev.favorites.map((f) => [keyOf(f.kind, f.id), f]));
        const reordered: WorkspaceFavorite[] = [];
        orderedKeys.forEach((k, idx) => {
          const fav = byKey.get(k);
          if (fav) reordered.push({ ...fav, order: idx });
        });
        // Anexa quaisquer favoritos ausentes na lista ordenada
        prev.favorites.forEach((f) => {
          if (!orderedKeys.includes(keyOf(f.kind, f.id))) {
            reordered.push({ ...f, order: reordered.length });
          }
        });
        const next = orderFavorites(reordered);
        if (canUseWorkspaceApi) void WorkspaceService.saveFavorites(next);
        return { ...prev, favorites: next };
      });
    },
    [canUseWorkspaceApi],
  );

  const trackRecent = useCallback((item: WorkspaceItem) => {
    if (!canUseWorkspaceApi) return;
    if (trackTimer.current) clearTimeout(trackTimer.current);
    // Recentes sao estado auxiliar; grave apenas quando a navegacao estabilizar.
    trackTimer.current = setTimeout(() => {
      if (!canUseWorkspaceApiRef.current) return;
      setLayout((prev) => {
        if (!canUseWorkspaceApiRef.current) return prev;
        const now = new Date().toISOString();
        const existing = prev.recents.find((r) => r.kind === item.kind && r.id === item.id);
        const updated: WorkspaceRecentItem = existing
          ? { ...existing, ...item, lastVisitedAt: now, visits: existing.visits + 1 }
          : { ...item, lastVisitedAt: now, visits: 1 };
        const filtered = prev.recents.filter((r) => !(r.kind === item.kind && r.id === item.id));
        const next = [updated, ...filtered].slice(0, Math.max(1, prev.preferences.recentsLimit));
        void Promise.resolve(WorkspaceService.saveRecents(next)).catch(() => undefined);
        return { ...prev, recents: next };
      });
    }, RECENTS_PERSIST_DEBOUNCE_MS);
  }, [canUseWorkspaceApi]);

  const clearRecents = useCallback(() => persistRecents([]), [persistRecents]);

  const updatePreferences = useCallback((patch: Partial<WorkspacePreferences>) => {
    setLayout((prev) => {
      const next = { ...prev.preferences, ...patch };
      if (canUseWorkspaceApi) void WorkspaceService.savePreferences(next);
      return { ...prev, preferences: next };
    });
  }, [canUseWorkspaceApi]);

  const favorites = useMemo(() => visibleShortcuts(layout.favorites, can), [layout.favorites, can]);
  const recents = useMemo(() => visibleShortcuts(layout.recents, can), [layout.recents, can]);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      ready,
      layout,
      favorites,
      recents,
      preferences: layout.preferences,
      isFavorite,
      toggleFavorite,
      addFavorite,
      removeFavorite,
      setFavoritePinned,
      reorderFavorites,
      trackRecent,
      clearRecents,
      updatePreferences,
    }),
    [
      ready,
      layout,
      favorites,
      recents,
      isFavorite,
      toggleFavorite,
      addFavorite,
      removeFavorite,
      setFavoritePinned,
      reorderFavorites,
      trackRecent,
      clearRecents,
      updatePreferences,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}
