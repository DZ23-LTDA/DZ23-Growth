import { useEffect, useMemo, useState } from "react";
import { NavLink } from "react-router";
import {
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Lock,
  Search,
  Sparkles,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AppLogo } from "@/components/layout/AppLogo";
import { SofiaVisual } from "@/components/sofia/SofiaVisual";
import { useAuth } from "@/hooks/useAuth";
import { useModulesStore } from "@/stores/modulesStore";
import { useTenant } from "@/hooks/useTenant";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  getVisibleNavigationGroups,
  type VisibleGroup,
} from "@/lib/navigation";
import type { NavItem, NavBadge } from "@/config/navigation";
import { APP_ROLE_LABELS, APP_ROLES, type AppRole } from "@/types/auth";
import { FavoriteSidebarSection } from "@/components/workspace/FavoriteSidebarSection";
import { useSubscription } from "@/features/billing/useSubscription";
import { featureForNavItem } from "@/features/billing/licenseFeatures";
import { useTasks, useWhatsapp } from "@/services/hooks";
import { normalizeUnreadCount } from "@/stores/inboxUnread";
import { runtime } from "@/config/runtime";
import { useWorkspaceModulesState } from "@/features/modules/workspaceModulesApi";

const COLLAPSE_KEY = "dz23.sidebar.collapsed";
const OPEN_GROUPS_KEY = "dz23.sidebar.openGroups";

const BADGE_STYLES: Record<NavBadge, string> = {
  new: "bg-emerald-100 text-emerald-700",
  beta: "bg-violet-100 text-violet-700",
  premium: "bg-amber-100 text-amber-700",
  locked: "bg-slate-200 text-slate-600",
};

const BADGE_LABEL: Record<NavBadge, string> = {
  new: "Novo",
  beta: "Beta",
  premium: "Premium",
  locked: "Bloqueado",
};

function useCounters(): Record<string, number> {
  const { data: whatsappRecords = [] } = useWhatsapp() as {
    data: Array<{ unreadCount?: number; unread?: boolean }> | undefined;
  };
  const wa = whatsappRecords.reduce((acc, c) => acc + normalizeUnreadCount(c.unreadCount, Boolean(c.unread)), 0);
  const { data: taskRecords = [] } = useTasks() as {
    data: Array<{ status?: string }> | undefined;
  };
  const tasks = taskRecords.filter((t) => !["concluída", "concluida", "done", "closed"].includes((t.status ?? "").toLowerCase())).length;
  return { whatsapp: wa, tasks };
}

export function Sidebar({ mobile = false, onNavigate }: { mobile?: boolean; onNavigate?: () => void } = {}) {
  const { user, setRole } = useAuth();
  const { tenant } = useTenant();
  const { loading: licenseLoading, hasFeature } = useSubscription();
  const localActiveModules = useModulesStore((s) => s.active);
  const workspaceModules = useWorkspaceModulesState({ enabled: runtime.USE_REST_API });
  const activeModules = runtime.USE_REST_API
    ? workspaceModules.activeMap
    : localActiveModules;
  const counters = useCounters();

  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem(OPEN_GROUPS_KEY);
      if (raw) return JSON.parse(raw) as Record<string, boolean>;
    } catch {
      // ignore
    }
    return { main: true, sales: true, operations: true, intelligence: true, platform: true, super_admin: true };
  });
  const [search, setSearch] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
    } catch {
      // ignore
    }
  }, [collapsed]);
  useEffect(() => {
    try {
      localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(openGroups));
    } catch {
      // ignore
    }
  }, [openGroups]);

  const groups: VisibleGroup[] = useMemo(
    () =>
      getVisibleNavigationGroups({
        user,
        activeModules,
        plan: tenant?.company?.plan,
        apiMode: runtime.API_MODE,
      }),
    [user, activeModules, tenant?.company?.plan],
  );

  const filtered: VisibleGroup[] = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((g) => ({ ...g, items: g.items.filter((i) => i.label.toLowerCase().includes(q)) }))
      .filter((g) => g.items.length > 0);
  }, [groups, search]);

  const isSuper = import.meta.env.DEV && user?.isPlatformAdmin === true;

  const effectiveCollapsed = mobile ? false : collapsed;
  const widthClass = effectiveCollapsed ? "w-16" : "w-64";

  return (
    <TooltipProvider delayDuration={250}>
      <aside
        className={cn(
          "h-screen shrink-0 border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200",
          mobile ? "block w-full" : "hidden lg:sticky lg:top-0 lg:block",
          !mobile && widthClass,
        )}
      >
        <div className="flex h-full flex-col">
          <div className="flex items-center justify-between gap-2 px-3 py-3">
            <div className={cn("flex items-center gap-2 overflow-hidden", effectiveCollapsed && "justify-center")}>
              <AppLogo variant={effectiveCollapsed ? "icon" : "full"} size={32} />
            </div>
            {!mobile && <button
              type="button"
              onClick={() => setCollapsed((c) => !c)}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              aria-label={collapsed ? "Expandir menu" : "Recolher menu"}
            >
              {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
            </button>}
          </div>

          {!effectiveCollapsed && (
            <div className="px-3 pb-2">
              <div className="relative">
                <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Buscar no menu"
                  // A placeholder is not a name: it disappears the moment the
                  // field is typed into, and a screen reader announced only
                  // "edit box".
                  aria-label="Buscar no menu"
                  className="w-full rounded-md border border-sidebar-border bg-background/60 py-1.5 pl-7 pr-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring focus:border-primary"
                />
              </div>
            </div>
          )}

          <nav className="flex-1 space-y-2 overflow-y-auto px-2 pb-4">
            <FavoriteSidebarSection collapsed={effectiveCollapsed} />
            {filtered.map((group) => {
              const open = openGroups[group.id] !== false;
              return (
                <div key={group.id}>
                  {!effectiveCollapsed && (
                    <button
                      type="button"
                      onClick={() => setOpenGroups((s) => ({ ...s, [group.id]: !open }))}
                      className="mt-1 flex min-h-[24px] w-full items-center justify-between rounded px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                    >
                      <span className="flex items-center gap-1.5">
                        {group.id === "super_admin" && <Sparkles className="h-3 w-3 text-amber-500" />}
                        {group.label}
                      </span>
                      <ChevronDown
                        className={cn("h-3 w-3 transition-transform", !open && "-rotate-90")}
                      />
                    </button>
                  )}
                  {(effectiveCollapsed || open) && (
                    <div className="mt-0.5 flex flex-col gap-0.5">
                      {group.items.map((item) => (
                        <SidebarLink
                          key={item.id}
                          item={item}
                          counter={item.counter ? counters[item.counter] : undefined}
                          collapsed={effectiveCollapsed}
                          onNavigate={onNavigate}
                          locked={!licenseLoading && !hasFeature(featureForNavItem(item))}
                          lockedFeature={featureForNavItem(item)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>

          {isSuper && !effectiveCollapsed && (
            <div className="border-t border-sidebar-border px-3 py-2">
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Ver como (dev)
              </label>
              <select
                value={user?.role}
                onChange={(e) => setRole(e.target.value as AppRole)}
                className="mt-1 w-full rounded-md border border-sidebar-border bg-background/60 px-2 py-1 text-xs outline-none focus:border-primary"
              >
                {APP_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {APP_ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
            </div>
          )}

          {!effectiveCollapsed && (
            <div className="border-t border-sidebar-border p-3">
              <NavLink
                to="/sofia"
                onClick={onNavigate}
                className={({ isActive }) =>
                  cn(
                    "flex min-w-0 items-center gap-2 rounded-md border border-sidebar-border px-2 py-1.5 text-xs",
                    isActive ? "bg-sidebar-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                  )
                }
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-sidebar-accent ring-1 ring-sidebar-border">
                  <SofiaVisual state="happy" pixelSize={32} motion="none" alt="Sofia" />
                </span>
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500 ring-2 ring-background"
                  aria-hidden="true"
                />
                <span className="min-w-0 whitespace-nowrap font-medium">Assistente Sofia</span>
                <span className="sr-only">Sofia está online</span>
              </NavLink>
            </div>
          )}
        </div>
      </aside>
    </TooltipProvider>
  );
}

function SidebarLink({
  item,
  counter,
  collapsed,
  locked,
  lockedFeature,
  onNavigate,
}: {
  item: NavItem;
  counter?: number;
  collapsed: boolean;
  locked: boolean;
  lockedFeature?: string;
  onNavigate?: () => void;
}) {
  const Icon = item.icon;
  const target = locked && lockedFeature ? `/planos?feature=${encodeURIComponent(lockedFeature)}` : item.path;
  const badge = locked ? "locked" : item.badge;
  const link = (
    <NavLink
      to={target}
      onClick={onNavigate}
      aria-disabled={locked}
      className={({ isActive }) =>
        cn(
          "group relative flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
          isActive && !locked
            ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
            : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
          locked && "border border-amber-200/70 bg-amber-50/60 text-amber-800 hover:bg-amber-100 hover:text-amber-900",
          collapsed && "justify-center px-2",
        )
      }
    >
      <Icon className="h-4 w-4 shrink-0" />
      {!collapsed && <span className="flex-1 truncate">{item.label}</span>}
      {!collapsed && badge && (
        <span
          className={cn(
            "rounded-full px-1.5 py-0.5 text-[10px] font-semibold",
            BADGE_STYLES[badge],
          )}
        >
          {badge === "locked" ? <Lock className="h-2.5 w-2.5" /> : BADGE_LABEL[badge]}
        </span>
      )}
      {!collapsed && counter !== undefined && counter > 0 && (
        <Badge variant="secondary" className="h-5 min-w-[20px] justify-center px-1.5 text-[10px]">
          {counter > 99 ? "99+" : counter}
        </Badge>
      )}
    </NavLink>
  );

  if (!collapsed) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right" className="flex items-center gap-2">
        <span>{item.label}</span>
        {locked && <Badge variant="secondary">Bloqueado</Badge>}
        {counter !== undefined && counter > 0 && (
          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
            {counter > 99 ? "99+" : counter}
          </Badge>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
