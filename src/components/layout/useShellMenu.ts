import { useMemo, useSyncExternalStore } from "react";

import { orderMenuEntries, type BranchProfile, type OrderedMenuEntry } from "@/app/modules/branch-profiles";
import { menuEntries } from "@/app/modules/registry";
import type { ModuleEntry, NavSection } from "@/app/modules/types";
import { NAV_GROUPS, type NavItem } from "@/config/navigation";
import { runtime } from "@/config/runtime";
import { useAccess } from "@/features/access/useAccess";
import { useBranchProfile } from "@/features/branch/useBranchProfile";
import { useAuth } from "@/hooks/useAuth";
import { getVisibleNavigationItems } from "@/lib/navigation";

/**
 * Menu do shell (F1-B4), montado a partir do registro único (A1) e do perfil do ramo (A5).
 *
 * - O conjunto de itens é o do registro; quem tira um item é só a permissão de ver (DEC-63, D18),
 *   lida do acesso efetivo do servidor (`useAccess`, F1-C5).
 * - O Início fica sempre no topo, fora das seções. As seções seguem a ordem do ramo: vem antes a
 *   seção do item mais bem colocado no perfil, e dentro de cada seção os itens também seguem o perfil.
 *   Assim o primeiro item depois do Início é sempre o primeiro do ramo (Caixa no comércio, Agenda
 *   nos serviços).
 */

export interface ShellMenuSection {
  id: NavSection;
  label: string;
  items: OrderedMenuEntry[];
}

export interface ShellMenu {
  /** Início, quando a pessoa pode vê-lo. */
  home: OrderedMenuEntry | null;
  sections: ShellMenuSection[];
  /** Todos os itens na ordem pura do ramo (sem agrupar por seção): base dos atalhos móveis. */
  ordered: OrderedMenuEntry[];
}

const HOME_ID = "inicio";

const SECTION_LABELS = new Map<string, string>(NAV_GROUPS.map((group) => [group.id, group.label]));

/** Monta o menu: puro, para testar sem React. `entries` já vem filtrado por permissão. */
export function buildShellMenu(entries: readonly ModuleEntry[], profile: BranchProfile): ShellMenu {
  const ordered = orderMenuEntries(entries, profile);
  const home = ordered.find((item) => item.entry.id === HOME_ID) ?? null;

  const sections: ShellMenuSection[] = [];
  const bySection = new Map<NavSection, ShellMenuSection>();
  for (const item of ordered) {
    if (item === home) continue;
    let section = bySection.get(item.entry.section);
    if (!section) {
      section = {
        id: item.entry.section,
        label: SECTION_LABELS.get(item.entry.section) ?? item.entry.section,
        items: [],
      };
      bySection.set(item.entry.section, section);
      sections.push(section);
    }
    section.items.push(item);
  }

  return { home, sections, ordered };
}

/** Telas que a pessoa pode ver, pelo acesso efetivo que veio do servidor (F1-C5). */
function useVisibleNavItems(): NavItem[] {
  const { user } = useAuth();
  const { can } = useAccess();
  return useMemo(() => getVisibleNavigationItems({ user, apiMode: runtime.API_MODE, can }), [user, can]);
}

/** Menu do app de empresa para a pessoa e a empresa atuais. */
export function useShellMenu(): ShellMenu {
  const visible = useVisibleNavItems();
  const profile = useBranchProfile();
  return useMemo(() => {
    const allowed = new Set(visible.map((item) => item.id));
    return buildShellMenu(
      menuEntries().filter((entry) => allowed.has(entry.id)),
      profile,
    );
  }, [visible, profile]);
}

/** Área da plataforma (Admin Master), só para o super admin. */
export function usePlatformAdminItems(): NavItem[] {
  const visible = useVisibleNavItems();
  return useMemo(() => visible.filter((item) => item.group === "super_admin"), [visible]);
}

/** A partir de 768 px o menu fica na lateral; abaixo vira gaveta + barra fixa embaixo. */
export const SHELL_WIDE_QUERY = "(min-width: 768px)";

function subscribeWide(onChange: () => void) {
  if (typeof window.matchMedia !== "function") return () => {};
  const mql = window.matchMedia(SHELL_WIDE_QUERY);
  mql.addEventListener?.("change", onChange);
  return () => mql.removeEventListener?.("change", onChange);
}

function getWide() {
  return typeof window.matchMedia === "function" ? window.matchMedia(SHELL_WIDE_QUERY).matches : true;
}

export function useIsWideShell(): boolean {
  return useSyncExternalStore(subscribeWide, getWide, () => true);
}
