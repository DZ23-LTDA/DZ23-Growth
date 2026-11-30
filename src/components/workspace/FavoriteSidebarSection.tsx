import { ChevronDown, Clock, Star } from "lucide-react";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/providers/useWorkspace";
import { WorkspaceFavorites } from "./WorkspaceFavorites";
import { WorkspaceRecent } from "./WorkspaceRecent";
import { WorkspaceSkeleton } from "./WorkspaceSkeleton";

/**
 * Bloco topo do sidebar: ⭐ Meu Workspace + 🕓 Recentes.
 * Colapsa junto do sidebar (modo `collapsed`).
 */
export function FavoriteSidebarSection({ collapsed = false }: { collapsed?: boolean }) {
  const { ready, preferences, updatePreferences, favorites, recents } = useWorkspace();

  if (!ready) return <WorkspaceSkeleton rows={2} />;

  const hasNothing = favorites.length === 0 && recents.length === 0;
  if (collapsed && hasNothing) return null;

  return (
    <div className="space-y-2">
      {preferences.showFavorites && (
        <div>
          {!collapsed && (
            <button
              type="button"
              onClick={() => updatePreferences({ favoritesCollapsed: !preferences.favoritesCollapsed })}
              className="mt-1 flex min-h-[24px] w-full items-center justify-between rounded px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <Star className="h-3 w-3 text-amber-500" fill="currentColor" />
                Meu Workspace
              </span>
              <ChevronDown
                className={cn(
                  "h-3 w-3 transition-transform",
                  preferences.favoritesCollapsed && "-rotate-90",
                )}
              />
            </button>
          )}
          {(collapsed || !preferences.favoritesCollapsed) && (
            <div className="mt-0.5">
              <WorkspaceFavorites collapsed={collapsed} />
            </div>
          )}
        </div>
      )}

      {preferences.showRecents && recents.length > 0 && (
        <div>
          {!collapsed && (
            <button
              type="button"
              onClick={() => updatePreferences({ recentsCollapsed: !preferences.recentsCollapsed })}
              className="mt-1 flex min-h-[24px] w-full items-center justify-between rounded px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <Clock className="h-3 w-3" />
                Recentes
              </span>
              <ChevronDown
                className={cn(
                  "h-3 w-3 transition-transform",
                  preferences.recentsCollapsed && "-rotate-90",
                )}
              />
            </button>
          )}
          {(collapsed || !preferences.recentsCollapsed) && (
            <div className="mt-0.5">
              <WorkspaceRecent collapsed={collapsed} />
            </div>
          )}
        </div>
      )}

      {!collapsed && (
        <div className="mx-2 border-b border-sidebar-border/60" aria-hidden />
      )}
    </div>
  );
}
