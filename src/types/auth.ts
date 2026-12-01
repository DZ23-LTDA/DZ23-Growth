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
 * Permissões da plataforma DZ23 (Admin Master), dadas só à operação da plataforma. O acesso
 * dentro de uma empresa não passa por aqui: vem do servidor como `EffectiveAccess` e é lido
 * com `useAccess()` (F1-C5).
 */
export const PLATFORM_PERMISSIONS = ["platform.admin", "platform.read"] as const;
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

export function isPlatformPermission(value: unknown): value is PlatformPermission {
  return typeof value === "string" && (PLATFORM_PERMISSIONS as readonly string[]).includes(value);
}

export interface User {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
  role: AppRole;
  /**
   * Só permissões da plataforma DZ23 (Admin Master). O acesso dentro da empresa vem do servidor
   * como acesso efetivo e é lido com `useAccess()` (F1-C5): não há matriz por papel no navegador.
   */
  permissions: PlatformPermission[];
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
