import {
  BarChart3,
  Boxes,
  CalendarDays,
  CreditCard,
  FileSignature,
  FileText,
  Gauge,
  KanbanSquare,
  ListChecks,
  MessageSquare,
  Package,
  Receipt,
  ScanLine,
  Settings,
  ShieldEllipsis,
  ShoppingCart,
  Sparkles,
  Users, Truck, Percent,
} from "lucide-react";
import type { ComponentType } from "react";
import { isAvailable, type ModuleEntry } from "./types";

export { canOpenModule } from "./types";

/** Transforma o export nomeado de uma página no formato `{ default }` que o carregamento sob demanda espera. */
function named<K extends string>(loader: () => Promise<Record<K, ComponentType>>, name: K) {
  return () => loader().then((module) => ({ default: module[name] }));
}

/**
 * Registro único dos módulos do app de empresa.
 *
 * Daqui saem o menu lateral, as rotas protegidas e, nas próximas tarefas, os atalhos de
 * "Novo registro", os tipos de busca e o destaque por ramo. O ramo muda ordem e destaque,
 * nunca o conjunto de itens; quem decide o acesso é a permissão (DEC-63, D18).
 *
 * As telas do Admin Master não entram aqui: seguem no app próprio da plataforma.
 */
export const MODULE_REGISTRY: readonly ModuleEntry[] = [
  // ── Trabalho ──────────────────────────────────────────────────────────────
  {
    // Visível para todo membro: a tela esconde os cartões sem permissão (F4).
    id: "inicio", label: "Início", path: "/dashboard", icon: Gauge, section: "trabalho",
    access: { resource: "reports", action: "view", everyMember: true },
    page: named(() => import("@/pages/DashboardPage"), "DashboardPage"),
    showInMenu: true, availableFrom: "F1",
  },
  {
    id: "atendimento", label: "Atendimento", path: "/dashboard/mensagens", icon: MessageSquare, section: "trabalho",
    access: { resource: "inbox", action: "view" },
    page: named(() => import("@/pages/InboxPage"), "InboxPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["inbox"],
  },
  {
    id: "tarefas", label: "Tarefas", path: "/dashboard/tarefas", icon: ListChecks, section: "trabalho",
    access: { resource: "tasks", action: "view" },
    page: named(() => import("@/pages/TasksPage"), "TasksPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["tasks"],
  },
  {
    id: "agenda", label: "Agenda", path: "/dashboard/agenda", icon: CalendarDays, section: "trabalho",
    access: { resource: "calendar", action: "view" },
    page: named(() => import("@/pages/CalendarPage"), "CalendarPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["calendar"],
  },

  // ── Clientes e vendas ─────────────────────────────────────────────────────
  {
    id: "clientes", label: "Clientes", path: "/dashboard/contatos", icon: Users, section: "vender",
    access: { resource: "customers", action: "view" },
    page: named(() => import("@/pages/ContactsPage"), "ContactsPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["contacts"],
  },
  {
    id: "vendas", label: "Vendas", path: "/dashboard/vendas", icon: KanbanSquare, section: "vender",
    access: { resource: "sales", action: "view" },
    page: () => import("@/pages/SalesPage"),
    showInMenu: true, availableFrom: "F1",
  },
  {
    id: "funil", label: "Funil", path: "/dashboard/funil", icon: KanbanSquare, section: "vender",
    access: { resource: "sales", action: "view" },
    page: () => import("@/pages/FunnelPage"),
    // F2-J1: o atalho antigo /crm e o Kanban antigo (/crm-kanban) levam ao Funil.
    showInMenu: true, availableFrom: "F2", legacyPaths: ["crm", "crm-kanban", "dashboard/crm-kanban"],
  },
  {
    id: "produtos", label: "Produtos", path: "/dashboard/produtos", icon: Package, section: "vender",
    access: { resource: "products", action: "view" },
    page: named(() => import("@/pages/ProductsPage"), "ProductsPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["products"],
  },
  {
    id: "comissoes", label: "Comissões", path: "/dashboard/comissoes", icon: Percent, section: "vender",
    access: { resource: "commissions", action: "view" },
    page: () => import("@/pages/CommissionsPage"),
    showInMenu: true, availableFrom: "F2",
  },

  // ── Operação ──────────────────────────────────────────────────────────────
  {
    id: "estoque", label: "Estoque", path: "/dashboard/estoque", icon: Boxes, section: "operar",
    access: { resource: "inventory", action: "view" },
    page: named(() => import("@/pages/InventoryPage"), "InventoryPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["inventory"],
  },
  {
    id: "caixa", label: "Caixa", path: "/dashboard/caixa", icon: ScanLine, section: "operar",
    access: { resource: "pos", action: "view" },
    page: named(() => import("@/pages/PosPage"), "PosPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["pos"],
  },
  {
    id: "compras", label: "Compras", path: "/dashboard/compras", icon: ShoppingCart, section: "operar",
    access: { resource: "purchases", action: "view" },
    page: named(() => import("@/pages/PurchasesPage"), "PurchasesPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["compras"],
  },
  {
    id: "fornecedores", label: "Fornecedores", path: "/dashboard/fornecedores", icon: Truck, section: "operar",
    access: { resource: "suppliers", action: "view" },
    page: () => import("@/pages/SuppliersPage"),
    showInMenu: true, availableFrom: "F2",
  },
  {
    id: "documentos", label: "Documentos", path: "/dashboard/documentos", icon: FileText, section: "operar",
    access: { resource: "documents", action: "view" },
    page: named(() => import("@/pages/DocumentsPage"), "DocumentsPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["documentos"],
  },
  {
    id: "contratos", label: "Contratos", path: "/dashboard/contratos", icon: FileSignature, section: "operar",
    access: { resource: "contracts", action: "view" },
    page: named(() => import("@/pages/ContractsPage"), "ContractsPage"),
    // F2-J1: os contratos moram na aba Contratos de Vendas (F2-I4); a tela só redireciona, então
    // sai do menu e a rota fica para links, favoritos, busca (?registro=) e o atalho antigo.
    showInMenu: false, availableFrom: "F1", legacyPaths: ["contratos"],
  },

  // ── Finanças ──────────────────────────────────────────────────────────────
  {
    id: "financeiro", label: "Financeiro", path: "/dashboard/financeiro", icon: CreditCard, section: "financas",
    // F1-FIX7 item 8: receber OU pagar, igual ao cartão do Início.
    access: { resource: "finance_receivables", action: "view", orResources: ["finance_payables"] },
    page: named(() => import("@/pages/FinancePage"), "FinancePage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["finance"],
  },
  {
    id: "notas", label: "Notas fiscais", path: "/dashboard/fiscal", icon: Receipt, section: "financas",
    access: { resource: "fiscal", action: "view" },
    page: named(() => import("@/pages/FiscalPage"), "FiscalPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["fiscal"],
  },

  // ── Inteligência ──────────────────────────────────────────────────────────
  {
    id: "relatorios", label: "Relatórios", path: "/dashboard/relatorios", icon: BarChart3, section: "inteligencia",
    access: { resource: "reports", action: "view" },
    page: named(() => import("@/pages/ReportsPage"), "ReportsPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["relatorios"],
  },
  {
    id: "sofia", label: "Sofia", path: "/dashboard/sofia", icon: Sparkles, section: "inteligencia",
    access: { resource: "sofia", action: "view" },
    page: named(() => import("@/pages/SofiaAiPage"), "SofiaAiPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["sofia"],
  },
  {
    // Aprovar é a ação `approve` de `sofia`, conferida dentro da tela.
    id: "aprovacoes", label: "Aprovações", path: "/dashboard/aprovacoes", icon: ShieldEllipsis, section: "inteligencia",
    access: { resource: "sofia", action: "view" },
    page: named(() => import("@/pages/SofiaApprovalsPage"), "SofiaApprovalsPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["sofia-approvals"],
  },

  // ── Sistema ───────────────────────────────────────────────────────────────
  {
    // F1-FIX4 item 3: todo membro abre (Minha conta, Segurança/2FA, sessões, preferências); as
    // seções da empresa pedem settings.view dentro da tela (SettingsPage).
    id: "configuracoes", label: "Configurações", path: "/dashboard/configuracoes", icon: Settings, section: "sistema",
    access: { resource: "settings", action: "view", everyMember: true },
    page: named(() => import("@/pages/SettingsPage"), "SettingsPage"),
    showInMenu: true, availableFrom: "F1", legacyPaths: ["settings"],
  },
];

/** Itens do menu lateral: só os marcados para o menu e que já funcionam nesta fase. */
export function menuEntries(registry: readonly ModuleEntry[] = MODULE_REGISTRY): ModuleEntry[] {
  return registry.filter((entry) => entry.showInMenu && isAvailable(entry.availableFrom));
}
