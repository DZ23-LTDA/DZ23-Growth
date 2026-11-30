import { createContext } from "react";

import type {
  WorkspaceEntityKind,
  WorkspaceFavorite,
  WorkspaceItem,
  WorkspaceLayout,
  WorkspacePreferences,
  WorkspaceRecentItem,
} from "@/types/workspace";

export interface WorkspaceContextValue {
  ready: boolean;
  layout: WorkspaceLayout;
  favorites: WorkspaceFavorite[];
  recents: WorkspaceRecentItem[];
  preferences: WorkspacePreferences;
  isFavorite: (kind: WorkspaceEntityKind, id: string) => boolean;
  toggleFavorite: (item: WorkspaceItem, pinned?: boolean) => void;
  addFavorite: (item: WorkspaceItem, pinned?: boolean) => void;
  removeFavorite: (kind: WorkspaceEntityKind, id: string) => void;
  setFavoritePinned: (kind: WorkspaceEntityKind, id: string, pinned: boolean) => void;
  reorderFavorites: (orderedIds: string[]) => void;
  trackRecent: (item: WorkspaceItem) => void;
  clearRecents: () => void;
  updatePreferences: (patch: Partial<WorkspacePreferences>) => void;
}

export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);
