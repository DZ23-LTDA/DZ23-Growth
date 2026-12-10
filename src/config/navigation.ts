import type { LucideIcon } from "lucide-react";
import { menuEntries } from "@/app/modules/registry";
import type { ModuleEntry, ModuleId, NavSection } from "@/app/modules/types";
import type { AppRole } from "@/types/auth";

/**
 * Menu lateral: reexportação fina do registro único (`src/app/modules/registry.ts`).
 *
 * O conjunto de itens do app de empresa é o mesmo para todo ramo e todo papel; quem
 * decide o que cada pessoa vê é a permissão (DEC-63, D18). Módulo "instalado" e plano
 * não escondem item. ADM-SEP: a área da plataforma (Admin Master) não entra neste menu; ela tem
 * domínio próprio (adm.dz23.com.br, `src/app/AdminMasterRoot.tsx`).
 */
export type NavGroupId = NavSection;

export const NAV_GROUPS: { id: NavGroupId; label: string }[] = [
  { id: "trabalho", label: "Trabalho" },
  { id: "vender", label: "Clientes e vendas" },
  { id: "operar", label: "Operação" },
  { id: "financas", label: "Finanças" },
  { id: "inteligencia", label: "Inteligência" },
  { id: "sistema", label: "Sistema" },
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

export const NAVIGATION: NavItem[] = menuEntries().map(toNavItem);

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
