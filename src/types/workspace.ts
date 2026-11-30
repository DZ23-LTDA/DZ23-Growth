/**
 * Workspace (Favoritos + Recentes) — DZ23.
 *
 * Frontend types preparados para persistência backend futura.
 * As chaves de coleção espelham as tabelas planejadas:
 *   favorite_pages, favorite_modules, favorite_entities,
 *   favorite_reports, favorite_dashboards, workspace_preferences.
 */

export type WorkspaceEntityKind =
  | "page"
  | "module"
  | "dashboard"
  | "report"
  | "contract"
  | "document"
  | "customer"
  | "company"
  | "automation"
  | "saved_search"
  | "entity";

export interface WorkspaceItem {
  /** Identificador estável do item (path para page/module, id para entidades). */
  id: string;
  kind: WorkspaceEntityKind;
  label: string;
  /** Rota interna para navegar até o item. */
  path: string;
  /** Ícone opcional (nome do lucide-react). */
  icon?: string;
  /** Metadados livres — nunca usar para lógica crítica. */
  meta?: Record<string, unknown>;
}

export interface WorkspaceFavorite extends WorkspaceItem {
  /** Ordem definida pelo usuário (drag&drop). */
  order: number;
  /** ISO date. */
  favoritedAt: string;
  /** Fixado no topo (pinned) — não pode ser removido automaticamente. */
  pinned?: boolean;
}

export interface WorkspaceRecentItem extends WorkspaceItem {
  /** ISO date do último acesso. */
  lastVisitedAt: string;
  /** Total de visitas nesta sessão/tenant. */
  visits: number;
}

export interface InitialOnboardingPreferences {
  completedAt?: string;
  profileSavedAt?: string;
  activationStatus?: "channel_pending" | "conversation_pending" | "profile_complete" | "plan_upgrade_required" | "complete";
  company: {
    name: string;
    segment: string;
    phone: string;
    site: string;
    cnpj: string;
    cep: string;
  };
  modules?: string[];
  requestedModules?: string[];
  wantsSofia?: boolean;
  skill: string;
  attendance: string;
  hours: string;
}

export interface WorkspacePreferences {
  showFavorites: boolean;
  showRecents: boolean;
  recentsLimit: number;
  favoritesCollapsed: boolean;
  recentsCollapsed: boolean;
  initialOnboarding?: InitialOnboardingPreferences;
}

export interface WorkspaceLayout {
  favorites: WorkspaceFavorite[];
  recents: WorkspaceRecentItem[];
  preferences: WorkspacePreferences;
}

export const DEFAULT_WORKSPACE_PREFERENCES: WorkspacePreferences = {
  showFavorites: true,
  showRecents: true,
  recentsLimit: 8,
  favoritesCollapsed: false,
  recentsCollapsed: false,
};

export const EMPTY_WORKSPACE_LAYOUT: WorkspaceLayout = {
  favorites: [],
  recents: [],
  preferences: DEFAULT_WORKSPACE_PREFERENCES,
};
