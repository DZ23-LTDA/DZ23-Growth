import { useEffect, useMemo } from "react";
import { useLocation } from "react-router";
import { useWorkspace } from "@/providers/useWorkspace";
import { getVisibleNavigationGroups } from "@/lib/navigation";
import { useAuth } from "@/hooks/useAuth";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { useTenant } from "@/hooks/useTenant";
import { runtime } from "@/config/runtime";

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
  const activeModules = useEffectiveModuleActiveMap();

  const navIndex = useMemo(() => {
    const groups = getVisibleNavigationGroups({
      user,
      activeModules,
      plan: tenant?.company?.plan,
      apiMode: runtime.API_MODE,
    });
    const map = new Map<string, { label: string; path: string }>();
    groups.forEach((g) => g.items.forEach((i) => map.set(i.path, { label: i.label, path: i.path })));
    return map;
  }, [user, activeModules, tenant?.company?.plan]);

  useEffect(() => {
    const match = navIndex.get(pathname);
    if (!match) return;
    trackRecent({ id: match.path, kind: "page", label: match.label, path: match.path });
  }, [pathname, navIndex, trackRecent]);
}
