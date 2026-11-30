import {
  BACKEND_CONTRACT_PENDING_NAV_IDS,
  NAVIGATION,
  NAV_GROUPS,
  type NavGroupId,
  type NavItem,
} from "@/config/navigation";
import type { ApiMode } from "@/config/runtime";
import type { Permission, User } from "@/types/auth";
import type { PlanTier } from "@/types/tenant";

export interface NavigationContext {
  user: User | null;
  /** Mapa de moduleId -> ativo. Ex.: `{ pos: true, fiscal: false }`. */
  activeModules: Record<string, boolean>;
  /** Permissões adicionais opcionais (sobrescreve as do papel). */
  permissionsOverride?: Permission[];
  /** Plano contratado pelo tenant (informativo). */
  plan?: PlanTier;
  /** Flags globais — se a flag estiver false, o item é escondido. */
  featureFlags?: Record<string, boolean>;
  /** Runtime mode used to hide modules whose production backend is pending. */
  apiMode?: ApiMode;
}

const PLAN_RANK: Record<PlanTier, number> = {
  unknown: -1,
  free: 0,
  starter: 1,
  growth: 2,
  enterprise: 3,
};

export function isBackendContractPendingNavigationId(itemId: string, apiMode?: ApiMode): boolean {
  return apiMode === "api" && (BACKEND_CONTRACT_PENDING_NAV_IDS as readonly string[]).includes(itemId);
}

export function isItemVisible(item: NavItem, ctx: NavigationContext): boolean {
  if (item.showInSidebar === false) return false;
  if (!ctx.user) return false;
  if (isBackendContractPendingNavigationId(item.id, ctx.apiMode)) {
    return false;
  }

  const role = ctx.user.role;
  // isPlatformAdmin não deve burlar a "Ver como (DEV)": só super_admin enxerga tudo.
  const isSuper = role === "super_admin";
  const isAdmin = isSuper || role === "admin";

  if (item.superAdminOnly && !isSuper) return false;
  if (item.adminOnly && !isAdmin) return false;

  if (item.requiredRoles && item.requiredRoles.length > 0) {
    if (!item.requiredRoles.includes(role)) return false;
  }

  if (item.requiredModule && !ctx.activeModules[item.requiredModule]) {
    // A função de plataforma ignora limites de licença, mas não a decisão da
    // empresa de instalar um módulo. O mesmo contrato é aplicado pelo
    // ModuleGuard e pelo backend; esconder o atalho evita rotas sem saída.
    return false;
  }

  if (item.requiredPermission) {
    const perms = ctx.permissionsOverride ?? ctx.user.permissions ?? [];
    if (!perms.includes(item.requiredPermission) && !isSuper) return false;
  }

  if (item.planRequired) {
    if (!ctx.plan || PLAN_RANK[ctx.plan] < PLAN_RANK[item.planRequired]) return false;
  }

  if (item.id && ctx.featureFlags && ctx.featureFlags[item.id] === false) return false;

  return true;
}

export function getVisibleNavigationItems(ctx: NavigationContext): NavItem[] {
  return NAVIGATION.filter((i) => isItemVisible(i, ctx));
}

export interface VisibleGroup {
  id: NavGroupId;
  label: string;
  items: NavItem[];
}

export function getVisibleNavigationGroups(ctx: NavigationContext): VisibleGroup[] {
  const visible = getVisibleNavigationItems(ctx);
  return NAV_GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    items: visible.filter((i) => i.group === g.id),
  })).filter((g) => g.items.length > 0);
}

/** Resolve o item de navegação responsável por uma rota. */
export function findNavItemByPath(path: string): NavItem | undefined {
  return NAVIGATION.find((i) => i.path === path);
}
