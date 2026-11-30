/**
 * WorkspaceRepository - persistence contract for Meu Workspace.
 *
 * Local mode is kept only for non-API development. Production/API mode uses
 * the canonical backend endpoints and never silently drops user changes.
 */

import { runtime } from "@/config/runtime";
import { api } from "@/lib/api";
import { getActiveTenantId } from "@/lib/tenantStorage";
import {
  EMPTY_WORKSPACE_LAYOUT,
  type WorkspaceFavorite,
  type WorkspaceLayout,
  type WorkspacePreferences,
  type WorkspaceRecentItem,
} from "@/types/workspace";

export interface WorkspaceRepository {
  load(): Promise<WorkspaceLayout>;
  saveFavorites(favorites: WorkspaceFavorite[]): Promise<void>;
  saveRecents(recents: WorkspaceRecentItem[]): Promise<void>;
  savePreferences(prefs: WorkspacePreferences): Promise<void>;
}

const STORAGE_PREFIX = "dz23.workspace";

function storageKey(): string {
  return `${STORAGE_PREFIX}::${getActiveTenantId()}`;
}

function readLocal(): WorkspaceLayout {
  if (typeof window === "undefined") return EMPTY_WORKSPACE_LAYOUT;
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return EMPTY_WORKSPACE_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<WorkspaceLayout>;
    return normalizeWorkspaceLayout(parsed);
  } catch {
    return EMPTY_WORKSPACE_LAYOUT;
  }
}

function writeLocal(patch: Partial<WorkspaceLayout>): void {
  if (typeof window === "undefined") return;
  try {
    const current = readLocal();
    const next = normalizeWorkspaceLayout({
      ...current,
      ...patch,
      preferences: patch.preferences ?? current.preferences,
    });
    window.localStorage.setItem(storageKey(), JSON.stringify(next));
  } catch {
    // Local cache quota failures must not break navigation.
  }
}

export class LocalWorkspaceRepository implements WorkspaceRepository {
  async load(): Promise<WorkspaceLayout> {
    return readLocal();
  }

  async saveFavorites(favorites: WorkspaceFavorite[]): Promise<void> {
    writeLocal({ favorites });
  }

  async saveRecents(recents: WorkspaceRecentItem[]): Promise<void> {
    writeLocal({ recents });
  }

  async savePreferences(preferences: WorkspacePreferences): Promise<void> {
    writeLocal({ preferences });
  }
}

export class RestWorkspaceRepository implements WorkspaceRepository {
  async load(): Promise<WorkspaceLayout> {
    const response = await api.get<unknown>("/api/workspace");
    return normalizeWorkspaceLayout(unwrapEnvelope(response));
  }

  async saveFavorites(favorites: WorkspaceFavorite[]): Promise<void> {
    await api.put<unknown>("/api/workspace/favorites", favorites, {
      idempotencyKey: workspaceIdempotencyKey("favorites"),
    });
  }

  async saveRecents(recents: WorkspaceRecentItem[]): Promise<void> {
    await api.put<unknown>("/api/workspace/recents", recents, {
      idempotencyKey: workspaceIdempotencyKey("recents"),
    });
  }

  async savePreferences(preferences: WorkspacePreferences): Promise<void> {
    await api.put<unknown>("/api/workspace/preferences", preferences, {
      idempotencyKey: workspaceIdempotencyKey("preferences"),
    });
  }
}

let singleton: WorkspaceRepository | null = null;

export function getWorkspaceRepository(): WorkspaceRepository {
  if (singleton) return singleton;
  singleton = runtime.USE_REST_API
    ? new RestWorkspaceRepository()
    : new LocalWorkspaceRepository();
  return singleton;
}

export const WorkspaceService = {
  load: () => getWorkspaceRepository().load(),
  saveFavorites: (favorites: WorkspaceFavorite[]) => getWorkspaceRepository().saveFavorites(favorites),
  saveRecents: (recents: WorkspaceRecentItem[]) => getWorkspaceRepository().saveRecents(recents),
  savePreferences: (preferences: WorkspacePreferences) => getWorkspaceRepository().savePreferences(preferences),
};

function unwrapEnvelope(payload: unknown): unknown {
  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as { data?: unknown }).data;
  }

  return payload;
}

function normalizeWorkspaceLayout(payload: unknown): WorkspaceLayout {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return EMPTY_WORKSPACE_LAYOUT;
  }

  const value = payload as Partial<WorkspaceLayout>;
  return {
    favorites: Array.isArray(value.favorites) ? value.favorites : [],
    recents: Array.isArray(value.recents) ? value.recents : [],
    preferences: {
      ...EMPTY_WORKSPACE_LAYOUT.preferences,
      ...(value.preferences ?? {}),
    },
  };
}

function workspaceIdempotencyKey(kind: string): string {
  return `workspace:${getActiveTenantId()}:${kind}:${Date.now()}`;
}
