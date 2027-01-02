/**
 * ADM-SEP (08/12/2026): um único papel de plataforma, `platform_owner` ("Dono da Plataforma DZ23"),
 * o mesmo identificador do banco, das RLS e do token. O antigo `super_admin` fazia a mesma coisa;
 * hoje é só apelido legado aceito na leitura (`normalizeAppRole`) e nunca oferecido em seletor.
 */
export type AppRole =
  | "platform_owner"
  | "admin"
  | "manager"
  | "operator"
  | "financial"
  | "sales"
  | "technician"
  | "employee";

export const PLATFORM_ROLE = "platform_owner" as const satisfies AppRole;

export const APP_ROLES: AppRole[] = [
  "platform_owner",
  "admin",
  "manager",
  "operator",
  "financial",
  "sales",
  "technician",
  "employee",
];

/** Papéis que um seletor do app comum pode oferecer: nunca o da plataforma. */
export const TENANT_SELECTABLE_ROLES: readonly AppRole[] = APP_ROLES.filter((role) => role !== PLATFORM_ROLE);

export const APP_ROLE_LABELS: Record<AppRole, string> = {
  platform_owner: "Dono da Plataforma DZ23",
  admin: "Admin da Empresa",
  manager: "Gerente",
  operator: "Operador / Atendente",
  financial: "Financeiro",
  sales: "Vendedor",
  technician: "Técnico",
  employee: "Funcionário",
};

/** Apelidos legados aceitos só na leitura, sempre trocados pelo canônico. */
const LEGACY_ROLE_ALIASES: Readonly<Record<string, AppRole>> = { super_admin: PLATFORM_ROLE };

/** O papel (canônico ou apelido legado) é o da plataforma DZ23? */
export function isPlatformRole(role: unknown): boolean {
  return typeof role === "string" && (role === PLATFORM_ROLE || LEGACY_ROLE_ALIASES[role] === PLATFORM_ROLE);
}

/**
 * Papel vindo do servidor ou de sessão salva → papel do app. Apelido legado vira o canônico; dono ou
 * administrador de inquilino/empresa vira "admin"; desconhecido vira "employee" (falha fechada).
 */
export function normalizeAppRole(raw: unknown): AppRole {
  const value = typeof raw === "string" ? raw.trim().replaceAll(":", "_") : "";
  const alias = LEGACY_ROLE_ALIASES[value];
  if (alias) return alias;
  if ((APP_ROLES as string[]).includes(value)) return value as AppRole;
  if (value === "tenant_owner" || value === "company_owner" || value === "tenant_admin" || value === "company_admin") {
    return "admin";
  }
  return "employee";
}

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
  /** O servidor deu `billing:manage` nesta empresa: portal de cobrança, troca de plano e geração pausada. Só mostra; quem decide é o servidor. */
  canManageBilling?: boolean;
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

/**
 * Proteção da conta (chave de acesso ou aplicativo autenticador), como o servidor calculou: em `recommended` ele só convida; `grace` é o
 * prazo correndo; em `setup`, `confirm` e `review` ele só deixa ativar, confirmar ou reativar. `recovery` é a recuperação em andamento.
 */
export type SecondFactorState = {
  required: boolean;
  status: "not_required" | "recommended" | "protected" | "grace" | "setup" | "confirm" | "review";
  dueAt: string | null;
  /** `contested`: não conclui mais sozinha. `canCancel`: esta sessão já usou o segundo fator. */
  recovery?: { createdAt: string; waitUntil: string | null; contested: boolean; canCancel: boolean } | null;
};
