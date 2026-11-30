import { useContext } from "react";

import { WorkspaceContext, type WorkspaceContextValue } from "@/providers/workspace-context";

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace deve ser usado dentro de <WorkspaceProvider>");
  return ctx;
}

export function useFavorites() {
  const { favorites, isFavorite, toggleFavorite, addFavorite, removeFavorite, setFavoritePinned, reorderFavorites } =
    useWorkspace();
  return { favorites, isFavorite, toggleFavorite, addFavorite, removeFavorite, setFavoritePinned, reorderFavorites };
}

export function useRecents() {
  const { recents, trackRecent, clearRecents } = useWorkspace();
  return { recents, trackRecent, clearRecents };
}
