import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BadgeCheck,
  Building2,
  Database,
  FileText,
  Flag,
  Rocket,
  Server,
  ShieldCheck,
  Store,
  Users2,
  Wallet,
} from "lucide-react";
import { menuEntries } from "@/app/modules/registry";
import type { ModuleEntry, ModuleId, NavSection } from "@/app/modules/types";
import type { AppRole } from "@/types/auth";

/**
 * Menu lateral: reexportação fina do registro único (`src/app/modules/registry.ts`).
 *
 * O conjunto de itens do app de empresa é o mesmo para todo ramo e todo papel; quem
 * decide o que cada pessoa vê é a permissão (DEC-63, D18). Módulo "instalado" e plano
 * não escondem item. A única área à parte é a da plataforma, só para o super admin.
 */
export type NavGroupId = NavSection | "super_admin";

export const NAV_GROUPS: { id: NavGroupId; label: string }[] = [
  { id: "trabalho", label: "Trabalho" },
  { id: "vender", label: "Clientes e vendas" },
  { id: "operar", label: "Operação" },
  { id: "financas", label: "Finanças" },
  { id: "inteligencia", label: "Inteligência" },
  { id: "sistema", label: "Sistema" },
  { id: "super_admin", label: "Super Admin DZ23" },
];

export type NavBadge = "new" | "beta" | "premium" | "locked";

export interface NavItem {
  id: string;
  label: string;
  path: string;
  icon: LucideIcon;
  group: NavGroupId;
  /** Recurso que o servidor exige para ver a tela (o mesmo do registro; decidido por `useAccess`). */
  access?: ModuleEntry["access"];
  requiredRoles?: AppRole[];
  /** Apenas admins da empresa. */
  adminOnly?: boolean;
  /** Apenas super admin da plataforma DZ23. */
  superAdminOnly?: boolean;
  /** Plano mínimo (informativo). */
  planRequired?: "starter" | "growth" | "enterprise";
  badge?: NavBadge;
  /** Chave de contador dinâmico, resolvida no Sidebar. */
  counter?: "whatsapp" | "tasks";
  /** Se false, item nunca aparece no menu lateral (mas a rota pode existir). */
  showInSidebar?: boolean;
}

/** Detalhes só de apresentação do menu (contadores e selos), por módulo. */
const MENU_DECORATIONS: Partial<Record<ModuleId, Pick<NavItem, "counter" | "badge">>> = {
  atendimento: { counter: "whatsapp" },
  tarefas: { counter: "tasks" },
};

function toNavItem(entry: ModuleEntry): NavItem {
  return {
    id: entry.id,
    label: entry.label,
    path: entry.path,
    icon: entry.icon,
    group: entry.section,
    access: entry.access,
    ...MENU_DECORATIONS[entry.id],
  };
}

/**
 * Área da plataforma (Admin Master). Não faz parte do registro do app de empresa; fica
 * aqui só para o super admin chegar a ela pelo menu. Uma entrada por endereço: a
 * duplicata "Sistema / Saúde" e "Monitoramento Global" no mesmo caminho saiu (A11).
 */
const PLATFORM_ADMIN_NAVIGATION: NavItem[] = [
  { id: "admin-overview", label: "Painel Geral DZ23", path: "/dashboard/administracao/visao-geral", icon: ShieldCheck, group: "super_admin", superAdminOnly: true },
  { id: "admin-tenants", label: "Empresas / Tenants", path: "/dashboard/administracao/organizacoes", icon: Building2, group: "super_admin", superAdminOnly: true },
  { id: "admin-users", label: "Usuários Globais", path: "/dashboard/administracao/usuarios", icon: Users2, group: "super_admin", superAdminOnly: true },
  { id: "admin-plans", label: "Planos e Licenças", path: "/dashboard/administracao/planos", icon: BadgeCheck, group: "super_admin", superAdminOnly: true },
  { id: "admin-billing", label: "Billing Global", path: "/dashboard/administracao/cobranca", icon: Wallet, group: "super_admin", superAdminOnly: true },
  { id: "admin-integrations", label: "Integrações Admin", path: "/dashboard/administracao/integracoes", icon: Store, group: "super_admin", superAdminOnly: true },
  { id: "admin-templates", label: "Templates Globais", path: "/dashboard/administracao/configuracoes", icon: Rocket, group: "super_admin", superAdminOnly: true },
  { id: "admin-flags", label: "Feature Flags", path: "/dashboard/administracao/automacao", icon: Flag, group: "super_admin", superAdminOnly: true },
  { id: "admin-logs", label: "Logs Globais", path: "/dashboard/administracao/registros", icon: FileText, group: "super_admin", superAdminOnly: true },
  { id: "admin-audit", label: "Auditoria Global", path: "/dashboard/administracao/auditoria", icon: Database, group: "super_admin", superAdminOnly: true },
  { id: "admin-monitoring", label: "Monitoramento Global", path: "/dashboard/administracao/saude", icon: Activity, group: "super_admin", superAdminOnly: true },
  { id: "admin-providers", label: "Chaves e Provedores", path: "/dashboard/administracao/servicos", icon: Server, group: "super_admin", superAdminOnly: true },
];

export const NAVIGATION: NavItem[] = [...menuEntries().map(toNavItem), ...PLATFORM_ADMIN_NAVIGATION];

/**
 * Items that keep protected routes/components for internal work, but must not
 * appear as production/API navigation until their backend contract is live.
 */
export const BACKEND_CONTRACT_PENDING_NAV_IDS: readonly string[] = [];

/**
 * Itens propositadamente movidos para dentro de Configurações
 * (não devem poluir o menu principal). Listados para referência/testes.
 */
export const SETTINGS_ONLY_ITEMS = [
  "profile","preferences","notifications","security","appearance","theme",
  "company","team","roles","billing","logs","sessions","tokens",
] as const;
