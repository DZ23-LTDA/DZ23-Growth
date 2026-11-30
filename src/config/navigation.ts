import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BadgeCheck,
  BarChart3,
  Bell,
  Bot,
  Boxes,
  Briefcase,
  Building2,
  CalendarDays,
  Code2,
  CreditCard,
  Database,
  FileCheck2,
  FileSignature,
  FileText,
  Flag,
  Gauge,
  KanbanSquare,
  Lightbulb,
  ListChecks,
  MessageCircle,
  MessageSquare,
  Package,
  Plug,
  Receipt,
  Rocket,
  ScanLine,
  Server,
  Settings,
  ShieldCheck,
  ShieldEllipsis,
  ShoppingCart,
  Sparkles,
  Store,
  Users,
  Users2,
  Wallet,
} from "lucide-react";
import type { AppRole, Permission } from "@/types/auth";

export type NavGroupId =
  | "main"
  | "sales"
  | "operations"
  | "intelligence"
  | "platform"
  | "super_admin";

export const NAV_GROUPS: { id: NavGroupId; label: string }[] = [
  { id: "main", label: "Trabalho" },
  { id: "sales", label: "Clientes e vendas" },
  { id: "operations", label: "Operação" },
  { id: "intelligence", label: "Automação" },
  { id: "platform", label: "Sistema" },
  { id: "super_admin", label: "Super Admin DZ23" },
];

export type NavBadge = "new" | "beta" | "premium" | "locked";

export interface NavItem {
  id: string;
  label: string;
  path: string;
  icon: LucideIcon;
  group: NavGroupId;
  /** id do módulo no marketplace; se definido, o item só aparece com o módulo ativo. */
  requiredModule?: string;
  requiredPermission?: Permission;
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

/**
 * Catálogo único e centralizado de itens do menu lateral do DZ23.
 * Toda regra de visibilidade deve viver aqui — não espalhar pela UI.
 */
const CANONICAL_NAVIGATION_PATHS: Record<string, string> = {
  crm: "/dashboard/vendas", contacts: "/dashboard/contatos", calendar: "/dashboard/agenda",
  tasks: "/dashboard/tarefas", inbox: "/dashboard/mensagens", whatsapp: "/dashboard/whatsapp",
  products: "/dashboard/produtos", inventory: "/dashboard/estoque", pos: "/dashboard/caixa",
  purchases: "/dashboard/compras",
  finance: "/dashboard/financeiro", fiscal: "/dashboard/fiscal",
  "financial-docs": "/dashboard/documentos-financeiros",
  documents: "/dashboard/documentos", contracts: "/dashboard/contratos",
  "knowledge-base": "/dashboard/base-conhecimento", sofia: "/dashboard/sofia",
  agents: "/dashboard/agentes", reports: "/dashboard/relatorios",
  "sofia-approvals": "/dashboard/aprovacoes",
  "operational-intelligence": "/dashboard/inteligencia",
  developers: "/dashboard/desenvolvedores",
  plans: "/dashboard/planos", settings: "/dashboard/configuracoes",
  integrations: "/dashboard/configuracoes/integracoes",
  monitoring: "/dashboard/monitoramento",
  "admin-overview": "/dashboard/administracao/visao-geral",
  "admin-tenants": "/dashboard/administracao/organizacoes",
  "admin-users": "/dashboard/administracao/usuarios",
  "admin-plans": "/dashboard/administracao/planos",
  "admin-billing": "/dashboard/administracao/cobranca",
  "admin-integrations": "/dashboard/administracao/integracoes",
  "admin-templates": "/dashboard/administracao/configuracoes",
  "admin-flags": "/dashboard/administracao/automacao",
  "admin-logs": "/dashboard/administracao/registros",
  "admin-audit": "/dashboard/administracao/auditoria",
  "admin-monitoring": "/dashboard/administracao/saude",
  "admin-providers": "/dashboard/administracao/servicos",
  "admin-health": "/dashboard/administracao/saude",
};

const NAVIGATION_SOURCE: NavItem[] = [
  // ── Principal ─────────────────────────────────────────────────────────────
  { id: "dashboard", label: "Início", path: "/dashboard", icon: Gauge, group: "main", requiredPermission: "dashboard.view" },
  { id: "tasks", label: "Tarefas", path: "/dashboard/tarefas", icon: ListChecks, group: "main", requiredModule: "tasks", requiredPermission: "tasks.view", counter: "tasks" },
  { id: "inbox", label: "Atendimento", path: "/dashboard/mensagens", icon: MessageSquare, group: "main", requiredPermission: "inbox.view", counter: "whatsapp" },
  { id: "calendar", label: "Agenda", path: "/dashboard/agenda", icon: CalendarDays, group: "main", requiredModule: "calendar", requiredPermission: "calendar.view" },
  { id: "whatsapp", label: "WhatsApp", path: "/whatsapp", icon: MessageCircle, group: "main", requiredModule: "whatsapp", requiredPermission: "whatsapp.view", showInSidebar: false },

  // ── Clientes e vendas ─────────────────────────────────────────────────────
  { id: "contacts", label: "Contatos", path: "/dashboard/contatos", icon: Users, group: "sales", requiredModule: "contacts", requiredPermission: "contacts.view" },
  { id: "crm", label: "CRM", path: "/crm", icon: KanbanSquare, group: "sales", requiredModule: "crm", requiredPermission: "crm.view" },
  { id: "products", label: "Catálogo", path: "/products", icon: Package, group: "sales", requiredModule: "products", requiredPermission: "products.view" },

  // ── Operacional ───────────────────────────────────────────────────────────
  { id: "inventory", label: "Estoque", path: "/inventory", icon: Boxes, group: "operations", requiredModule: "inventory", requiredPermission: "inventory.view" },
  { id: "pos", label: "PDV / Caixa", path: "/pos", icon: ScanLine, group: "operations", requiredModule: "pos", requiredPermission: "pos.view" },
  { id: "purchases", label: "Compras", path: "/compras", icon: ShoppingCart, group: "operations", requiredModule: "purchases", requiredPermission: "purchases.view" },

  { id: "finance", label: "Financeiro", path: "/finance", icon: CreditCard, group: "operations", requiredModule: "finance", requiredPermission: "finance.view" },
  { id: "fiscal", label: "Notas Fiscais", path: "/fiscal", icon: Receipt, group: "operations", requiredModule: "fiscal", requiredPermission: "fiscal.view" },
  { id: "financial-docs", label: "Documentos Financeiros", path: "/documentos-financeiros", icon: FileCheck2, group: "operations", requiredModule: "financial-docs", requiredPermission: "financial_docs.view" },
  { id: "documents", label: "Documentos", path: "/documentos", icon: FileText, group: "operations", requiredModule: "documents", requiredPermission: "documents.view" },
  { id: "contracts", label: "Contratos", path: "/contratos", icon: FileSignature, group: "operations", requiredModule: "contracts", requiredPermission: "contracts.view" },
  { id: "knowledge-base", label: "Base de Conhecimento", path: "/base-conhecimento", icon: Lightbulb, group: "operations", requiredModule: "knowledge-base", requiredPermission: "knowledge_base.view" },

  // ── Inteligência ──────────────────────────────────────────────────────────
  { id: "sofia", label: "Sofia Chat", path: "/sofia", icon: Sparkles, group: "intelligence", requiredPermission: "sofia.view" },
  // "Próxima melhor ação" plus the "Novo" badge did not fit the sidebar and
  // truncated to "Próxima melhor …", which is the newest entry in the product
  // rendered unreadable. The page keeps the full heading.
  { id: "operational-intelligence", label: "Próxima ação", path: "/dashboard/inteligencia", icon: Lightbulb, group: "intelligence", requiredPermission: "dashboard.view", badge: "new" },
  { id: "sofia-approvals", label: "Aprovações da Sofia", path: "/dashboard/aprovacoes", icon: ShieldEllipsis, group: "intelligence", requiredPermission: "agents.view", badge: "new" },
  { id: "agents", label: "Assistente IA", path: "/agentes", icon: Bot, group: "intelligence", requiredModule: "agents", requiredPermission: "agents.view", badge: "beta" },
  { id: "reports", label: "Relatórios / BI", path: "/relatorios", icon: BarChart3, group: "intelligence", requiredModule: "reports", requiredPermission: "reports.view" },

  // ── Sistema ───────────────────────────────────────────────────────────────
  { id: "integrations", label: "Integrador", path: "/dashboard/configuracoes/integracoes", icon: Plug, group: "platform", requiredPermission: "integrations.view", adminOnly: true, showInSidebar: false },
  { id: "monitoring", label: "Status e logs", path: "/dashboard/monitoramento", icon: Activity, group: "platform", requiredPermission: "settings.view", adminOnly: true },
  { id: "developers", label: "API & Desenvolvedores", path: "/developers", icon: Code2, group: "platform", requiredModule: "api-dev", requiredPermission: "developers.view", adminOnly: true, showInSidebar: false },
  { id: "plans", label: "Planos e Licenças", path: "/dashboard/planos", icon: BadgeCheck, group: "platform", showInSidebar: false },
  { id: "settings", label: "Configurações", path: "/settings", icon: Settings, group: "platform", requiredPermission: "settings.view" },

  // ── Super Admin DZ23 ──────────────────────────────────────────────────────
  { id: "admin-overview", label: "Painel Geral DZ23", path: "/admin-master/overview", icon: ShieldCheck, group: "super_admin", superAdminOnly: true },
  { id: "admin-tenants", label: "Empresas / Tenants", path: "/admin-master/tenants", icon: Building2, group: "super_admin", superAdminOnly: true },
  { id: "admin-users", label: "Usuários Globais", path: "/admin-master/users", icon: Users2, group: "super_admin", superAdminOnly: true },
  { id: "admin-plans", label: "Planos e Licenças", path: "/admin-master/plans", icon: BadgeCheck, group: "super_admin", superAdminOnly: true },
  { id: "admin-billing", label: "Billing Global", path: "/admin-master/billing", icon: Wallet, group: "super_admin", superAdminOnly: true },
  { id: "admin-integrations", label: "Integrações Admin", path: "/admin-master/integrations", icon: Store, group: "super_admin", superAdminOnly: true },
  { id: "admin-templates", label: "Templates Globais", path: "/admin-master/settings", icon: Rocket, group: "super_admin", superAdminOnly: true },
  { id: "admin-flags", label: "Feature Flags", path: "/admin-master/automation", icon: Flag, group: "super_admin", superAdminOnly: true },
  { id: "admin-logs", label: "Logs Globais", path: "/admin-master/logs", icon: FileText, group: "super_admin", superAdminOnly: true },
  { id: "admin-audit", label: "Auditoria Global", path: "/admin-master/audit", icon: Database, group: "super_admin", superAdminOnly: true },
  { id: "admin-monitoring", label: "Monitoramento Global", path: "/admin-master/health", icon: Activity, group: "super_admin", superAdminOnly: true },
  { id: "admin-providers", label: "Chaves e Provedores", path: "/admin-master/services", icon: Server, group: "super_admin", superAdminOnly: true },
  { id: "admin-health", label: "Sistema / Saúde", path: "/admin-master/health", icon: Bell, group: "super_admin", superAdminOnly: true },
];

export const NAVIGATION: NavItem[] = NAVIGATION_SOURCE.map((item) => ({
  ...item,
  path: CANONICAL_NAVIGATION_PATHS[item.id] ?? item.path,
}));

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
