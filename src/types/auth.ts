export type AppRole =
  | "platform_owner"
  | "super_admin"
  | "admin"
  | "manager"
  | "operator"
  | "financial"
  | "sales"
  | "technician"
  | "employee";

export const APP_ROLES: AppRole[] = [
  "platform_owner",
  "super_admin",
  "admin",
  "manager",
  "operator",
  "financial",
  "sales",
  "technician",
  "employee",
];

export const APP_ROLE_LABELS: Record<AppRole, string> = {
  platform_owner: "Dono da Plataforma DZ23",
  super_admin: "Super Admin DZ23",
  admin: "Admin da Empresa",
  manager: "Gerente",
  operator: "Operador / Atendente",
  financial: "Financeiro",
  sales: "Vendedor",
  technician: "Técnico",
  employee: "Funcionário",
};

/**
 * Permissão "dot.notation". Os itens do menu e guards podem exigir
 * permissões específicas. Default por papel está em ROLE_PERMISSIONS.
 */
export type Permission =
  | "dashboard.view"
  | "crm.view"
  | "contacts.view"
  | "calendar.view"
  | "tasks.view"
  | "inbox.view"
  | "whatsapp.view"
  | "products.view"
  | "inventory.view"
  | "pos.view"
  | "purchases.view"
  | "finance.view"
  | "fiscal.view"
  | "financial_docs.view"
  | "documents.view"
  | "contracts.view"
  | "knowledge_base.view"
  | "sofia.view"
  | "agents.view"
  | "automations.view"
  | "reports.view"
  | "integrations.view"
  | "developers.view"
  | "settings.view"
  | "platform.admin"
  | "platform.read";

const VIEW_ALL: Permission[] = [
  "dashboard.view","crm.view","contacts.view","calendar.view","tasks.view","inbox.view","whatsapp.view",
  "products.view","inventory.view","pos.view",
  "purchases.view","finance.view","fiscal.view","financial_docs.view",
  "documents.view","contracts.view","knowledge_base.view","sofia.view",
  "agents.view","automations.view","reports.view",
  "integrations.view","developers.view","settings.view",
];

export const ROLE_PERMISSIONS: Record<AppRole, Permission[]> = {
  platform_owner: [...VIEW_ALL, "platform.admin", "platform.read"],
  super_admin: [...VIEW_ALL, "platform.admin"],
  admin: VIEW_ALL,
  manager: [
    "dashboard.view","crm.view","contacts.view","calendar.view","tasks.view","inbox.view","whatsapp.view",
    "products.view","inventory.view","reports.view","sofia.view","settings.view",
    "documents.view","contracts.view",
  ],
  operator: [
    "dashboard.view","inbox.view","whatsapp.view","tasks.view","calendar.view","contacts.view","sofia.view",
  ],
  financial: [
    "dashboard.view","finance.view","fiscal.view","financial_docs.view","reports.view",
    "documents.view","contracts.view","contacts.view","sofia.view",
  ],
  sales: [
    "dashboard.view","crm.view","contacts.view","whatsapp.view","tasks.view","calendar.view",
    "products.view","sofia.view","inbox.view",
  ],
  technician: [
    "dashboard.view","inventory.view","calendar.view","tasks.view","inbox.view",
    "contacts.view","sofia.view",
  ],
  employee: ["dashboard.view","tasks.view","calendar.view","sofia.view"],
};

export interface User {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
  role: AppRole;
  /** Permissões finais — geralmente derivadas do papel, mas podem ser sobrescritas. */
  permissions: Permission[];
  /** True para usuários da operação da plataforma DZ23. */
  isPlatformAdmin?: boolean;
  status?: string;
  backendRole?: string;
  tenantId?: string;
  companyIds?: string[];
}

export interface Session {
  user: User;
  issuedAt: string;
  expiresAt: string;
  accessToken?: string;
  sessionId?: string | null;
}

export function permissionsForRole(role: AppRole): Permission[] {
  return ROLE_PERMISSIONS[role] ?? [];
}
