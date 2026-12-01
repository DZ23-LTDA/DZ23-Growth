import { useEffect, useMemo } from "react";
import { useLocation } from "react-router";
import { useWorkspace } from "@/providers/useWorkspace";
import { getVisibleNavigationGroups } from "@/lib/navigation";
import { useAuth } from "@/hooks/useAuth";
import { useTenant } from "@/hooks/useTenant";
import { runtime } from "@/config/runtime";
import { useAccess } from "@/features/access/useAccess";

/**
 * Rastreia a rota atual em "Recentes" quando corresponde a um item da
 * navegação principal. Rotas fora do menu (auth, callbacks, drawers) são
 * ignoradas para não poluir a lista.
 */
export function useTrackRecent() {
  const { pathname } = useLocation();
  const { trackRecent } = useWorkspace();
  const { user } = useAuth();
  const { tenant } = useTenant();

  const { can } = useAccess();
  const navIndex = useMemo(() => {
    const groups = getVisibleNavigationGroups({
      user,
      plan: tenant?.company?.plan,
      apiMode: runtime.API_MODE,
      can,
    });
    const map = new Map<string, { label: string; path: string }>();
    groups.forEach((g) => g.items.forEach((i) => map.set(i.path, { label: i.label, path: i.path })));
    return map;
  }, [user, tenant?.company?.plan, can]);

  useEffect(() => {
    const match = navIndex.get(pathname);
    if (!match) return;
    trackRecent({ id: match.path, kind: "page", label: match.label, path: match.path });
  }, [pathname, navIndex, trackRecent]);
}
