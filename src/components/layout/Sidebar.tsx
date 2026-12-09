import { useEffect, useMemo, useState } from "react";
import { NavLink } from "react-router";
import { ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal, Pin, PinOff, Search } from "lucide-react";

import type { OrderedMenuEntry } from "@/app/modules/branch-profiles";
import type { ModuleId } from "@/app/modules/types";
import { AppLogo } from "@/components/layout/AppLogo";
import { useShellMenu, type ShellMenuSection } from "@/components/layout/useShellMenu";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { FavoriteSidebarSection } from "@/components/workspace/FavoriteSidebarSection";
import { useMenuPins } from "@/features/modules/menu-pins";
import { useAccess } from "@/features/access/useAccess";
import { useAuth } from "@/hooks/useAuth";
import { cn } from "@/lib/utils";
import { useTasks, useWhatsapp } from "@/services/hooks";
import { normalizeUnreadCount } from "@/stores/inboxUnread";
import { APP_ROLE_LABELS, TENANT_SELECTABLE_ROLES, isPlatformRole, type AppRole } from "@/types/auth";

const COLLAPSE_KEY = "dz23.sidebar.collapsed";
const OPEN_GROUPS_KEY = "dz23.sidebar.openGroups";

/** Texto do selo dos itens em destaque no ramo da empresa (A5). */
export const BRANCH_HIGHLIGHT_LABEL = "Para o seu ramo";

type CounterKey = "whatsapp" | "tasks";

/** Contadores ao lado do item (não mudam ordem nem acesso). */
const COUNTER_OF: Partial<Record<ModuleId, CounterKey>> = {
  atendimento: "whatsapp",
  tarefas: "tasks",
};

function useCounters(): Record<CounterKey, number> {
  // F1-FIX9: só pede o que o perfil vê. O menu fica em toda tela: um 403 aqui (Contador e
  // Financeiro não veem atendimento nem tarefas) abria o aviso global de "sem permissão" por cima
  // de qualquer tela, inclusive Relatórios.
  const { can } = useAccess();
  const { data: whatsappRecords = [] } = useWhatsapp({ enabled: can("inbox") }) as {
    data: Array<{ unreadCount?: number; unread?: boolean }> | undefined;
  };
  const whatsapp = whatsappRecords.reduce(
    (acc, chat) => acc + normalizeUnreadCount(chat.unreadCount, Boolean(chat.unread)),
    0,
  );
  const { data: taskRecords = [] } = useTasks({ enabled: can("tasks") }) as { data: Array<{ status?: string }> | undefined };
  const tasks = taskRecords.filter(
    (task) => !["concluída", "concluida", "done", "closed"].includes((task.status ?? "").toLowerCase()),
  ).length;
  return { whatsapp, tasks };
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

function readOpenGroups(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(OPEN_GROUPS_KEY);
    if (raw) return JSON.parse(raw) as Record<string, boolean>;
  } catch {
    // preferência corrompida: volta ao padrão (tudo aberto)
  }
  return {};
}

function matches(label: string, term: string): boolean {
  return !term || label.toLowerCase().includes(term);
}

export interface SidebarProps {
  /** Dentro da gaveta do celular: largura cheia, sem recolher. */
  mobile?: boolean;
  /** Chamado ao escolher um item (a gaveta fecha). */
  onNavigate?: () => void;
}

/**
 * Menu principal do app de empresa (F1-B4).
 *
 * Os itens vêm do registro único na ordem do ramo, com o selo "Para o seu ramo" nos destaques.
 * Decisão da dona (08/12/2026): o menu principal mostra só o que o ramo usa; o resto vai para o
 * grupo "Mais", e a empresa pode fixar qualquer item no principal. Nada some por ramo, módulo
 * "instalado" ou plano (DEC-63, D18): só a permissão de ver tira um item.
 */
export function Sidebar({ mobile = false, onNavigate }: SidebarProps = {}) {
  const { user, setRole } = useAuth();
  const menu = useShellMenu();
  const { pin, unpin, canEdit, editHint } = useMenuPins();
  const counters = useCounters();

  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(readOpenGroups);
  const [search, setSearch] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
    } catch {
      // sem armazenamento: a preferência vale só nesta aba
    }
  }, [collapsed]);
  useEffect(() => {
    try {
      localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(openGroups));
    } catch {
      // sem armazenamento: a preferência vale só nesta aba
    }
  }, [openGroups]);

  const isCollapsed = mobile ? false : collapsed;
  const term = search.trim().toLowerCase();

  const home = menu.home && matches(menu.home.entry.label, term) ? menu.home : null;
  const sections: ShellMenuSection[] = useMemo(
    () =>
      menu.sections
        .map((section) => ({ ...section, items: section.items.filter((item) => matches(item.entry.label, term)) }))
        .filter((section) => section.items.length > 0),
    [menu.sections, term],
  );

  const moreItems = useMemo(
    () => menu.more.filter((item) => matches(item.entry.label, term)),
    [menu.more, term],
  );
  // Com filtro digitado, "Mais" abre sozinho se tiver resultado.
  const showMore = Boolean(term) || moreOpen;

  const counterFor = (id: ModuleId) => {
    const key = COUNTER_OF[id];
    return key ? counters[key] : undefined;
  };

  const isDevSuper = import.meta.env.DEV && user?.isPlatformAdmin === true;

  return (
    <TooltipProvider delayDuration={250}>
      <aside
        className={cn(
          "flex h-full shrink-0 flex-col bg-sidebar text-sidebar-foreground",
          mobile
            ? "w-full"
            : cn(
                // Abaixo do cabeçalho fixo (h-16): sem isso o topo do menu fica escondido atrás dele ao rolar.
                "sticky top-16 h-[calc(100dvh-4rem)] border-r border-sidebar-border transition-[width] duration-200",
                isCollapsed ? "w-16" : "w-64",
              ),
        )}
      >
        <div className="flex items-center justify-between gap-2 px-3 py-3">
          <div className={cn("flex items-center gap-2 overflow-hidden", isCollapsed && "justify-center")}>
            <AppLogo variant={isCollapsed ? "icon" : "full"} size={32} />
          </div>
          {!mobile && (
            <button
              type="button"
              onClick={() => setCollapsed((value) => !value)}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
              aria-label={collapsed ? "Expandir menu" : "Recolher menu"}
              aria-pressed={collapsed}
            >
              {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
            </button>
          )}
        </div>

        {!isCollapsed && (
          <div className="px-3 pb-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Buscar no menu"
                aria-label="Buscar no menu"
                className="w-full rounded-md border border-sidebar-border bg-background/60 py-1.5 pl-7 pr-2 text-xs"
              />
            </div>
          </div>
        )}

        <nav aria-label="Menu principal" className="flex-1 space-y-2 overflow-y-auto px-2 pb-4">
          <FavoriteSidebarSection collapsed={isCollapsed} />

          {home && (
            <div className="flex flex-col gap-0.5">
              <MenuLink
                item={home}
                collapsed={isCollapsed}
                counter={counterFor(home.entry.id)}
                onNavigate={onNavigate}
              />
            </div>
          )}

          {sections.map((section) => {
            // Com filtro digitado, toda seção com resultado fica aberta.
            const open = Boolean(term) || openGroups[section.id] !== false;
            const listId = `menu-secao-${section.id}`;
            return (
              <div key={section.id}>
                {!isCollapsed && (
                  <button
                    type="button"
                    onClick={() => setOpenGroups((current) => ({ ...current, [section.id]: !open }))}
                    aria-expanded={open}
                    aria-controls={listId}
                    className="mt-1 flex min-h-6 w-full items-center justify-between rounded px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                  >
                    <span>{section.label}</span>
                    <ChevronDown className={cn("h-3 w-3 transition-transform", !open && "-rotate-90")} />
                  </button>
                )}
                {(isCollapsed || open) && (
                  <div id={listId} className="mt-0.5 flex flex-col gap-0.5">
                    {section.items.map((item) => (
                      <MenuRow
                        key={item.entry.id}
                        item={item}
                        collapsed={isCollapsed}
                        counter={counterFor(item.entry.id)}
                        onNavigate={onNavigate}
                        pinAction={
                          menu.pinned.has(item.entry.id) && !isCollapsed
                            ? { kind: "unpin", run: () => unpin(item.entry.id), disabled: !canEdit, hint: editHint }
                            : undefined
                        }
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {menu.more.length > 0 && (!term || moreItems.length > 0) && (
            <div>
              <button
                type="button"
                onClick={() => setMoreOpen((value) => !value)}
                aria-expanded={showMore}
                aria-controls={showMore ? "menu-mais" : undefined}
                className={cn(
                  "mt-1 flex min-h-8 w-full items-center gap-2 rounded px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground",
                  isCollapsed ? "justify-center" : "justify-between",
                )}
              >
                {isCollapsed ? (
                  <>
                    <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                    <span className="sr-only">Mais</span>
                  </>
                ) : (
                  <>
                    <span>Mais</span>
                    <ChevronDown className={cn("h-3 w-3 transition-transform", !showMore && "-rotate-90")} aria-hidden="true" />
                  </>
                )}
              </button>
              {showMore && (
                <div id="menu-mais" role="group" aria-label="Mais itens" className="mt-0.5 flex flex-col gap-0.5">
                  {moreItems.map((item) => (
                    <MenuRow
                      key={item.entry.id}
                      item={item}
                      collapsed={isCollapsed}
                      counter={counterFor(item.entry.id)}
                      onNavigate={onNavigate}
                      pinAction={isCollapsed ? undefined : { kind: "pin", run: () => pin(item.entry.id), disabled: !canEdit, hint: editHint }}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </nav>

        {isDevSuper && !isCollapsed && (
          <div className="border-t border-sidebar-border px-3 py-2">
            <label
              htmlFor="sidebar-ver-como"
              className="block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
            >
              Ver como (dev)
            </label>
            <select
              id="sidebar-ver-como"
              value={user && !isPlatformRole(user.role) ? user.role : ""}
              onChange={(event) => setRole(event.target.value as AppRole)}
              className="mt-1 w-full rounded-md border border-sidebar-border bg-background/60 px-2 py-1 text-xs"
            >
              {/* ADM-SEP: papel de plataforma nunca aparece num seletor do app comum. */}
              <option value="" disabled>
                Escolha um papel
              </option>
              {TENANT_SELECTABLE_ROLES.map((role) => (
                <option key={role} value={role}>
                  {APP_ROLE_LABELS[role]}
                </option>
              ))}
            </select>
          </div>
        )}
      </aside>
    </TooltipProvider>
  );
}

function linkClass(collapsed: boolean) {
  return ({ isActive }: { isActive: boolean }) =>
    cn(
      "group relative flex min-h-10 items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
      isActive
        ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground"
        : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      collapsed && "justify-center px-2",
    );
}

/** Uma linha do menu: o link e, quando cabe, o botão de fixar (em "Mais") ou de tirar do principal. */
function MenuRow({
  item,
  collapsed,
  counter,
  onNavigate,
  pinAction,
}: {
  item: OrderedMenuEntry;
  collapsed: boolean;
  counter?: number;
  onNavigate?: () => void;
  pinAction?: { kind: "pin" | "unpin"; run: () => void; disabled?: boolean; hint?: string };
}) {
  if (!pinAction) return <MenuLink item={item} collapsed={collapsed} counter={counter} onNavigate={onNavigate} />;
  const label = item.entry.label;
  const pinning = pinAction.kind === "pin";
  const Icon = pinning ? Pin : PinOff;
  return (
    <div className="flex items-center gap-0.5">
      <div className="min-w-0 flex-1">
        <MenuLink item={item} collapsed={collapsed} counter={counter} onNavigate={onNavigate} />
      </div>
      <button
        type="button"
        onClick={pinAction.run}
        disabled={pinAction.disabled}
        aria-label={`${pinning ? `Fixar ${label} no menu principal` : `Tirar ${label} do menu principal`}${pinAction.disabled && pinAction.hint ? ` (${pinAction.hint})` : ""}`}
        title={pinAction.disabled ? pinAction.hint : (pinning ? "Fixar no menu principal" : "Tirar do menu principal")}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

function MenuLink({
  item,
  collapsed,
  counter,
  onNavigate,
}: {
  item: OrderedMenuEntry;
  collapsed: boolean;
  counter?: number;
  onNavigate?: () => void;
}) {
  const { entry, highlighted } = item;
  const Icon = entry.icon;
  const count = counter !== undefined && counter > 0 ? (counter > 99 ? "99+" : String(counter)) : null;

  const link = (
    <NavLink to={entry.path} end={entry.path === "/dashboard"} onClick={onNavigate} className={linkClass(collapsed)}>
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {collapsed ? (
        <span className="sr-only">
          {entry.label}
          {highlighted ? ` (${BRANCH_HIGHLIGHT_LABEL})` : ""}
        </span>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate">{entry.label}</span>
          {highlighted && (
            <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-semibold text-sidebar-foreground ring-1 ring-primary/40">
              {BRANCH_HIGHLIGHT_LABEL}
            </span>
          )}
          {count && (
            <Badge variant="secondary" className="h-5 min-w-5 justify-center px-1.5 text-[11px]">
              {count}
            </Badge>
          )}
        </>
      )}
    </NavLink>
  );

  if (!collapsed) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right" className="flex items-center gap-2">
        <span>{entry.label}</span>
        {highlighted && <Badge variant="secondary">{BRANCH_HIGHLIGHT_LABEL}</Badge>}
        {count && (
          <Badge variant="secondary" className="h-4 px-1.5 text-[11px]">
            {count}
          </Badge>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
