import { api } from "@/lib/api";
import type { TeamMember, TeamRole, TeamStatus } from "@/stores/teamStore";

export type BackendMembershipRole =
  | "tenant_owner"
  | "tenant_admin"
  | "company_owner"
  | "company_admin"
  | "manager"
  | "operator"
  | "viewer"
  | "lawyer"
  | "accountant"
  | "sales"
  | "financial"
  | "system"
  | "platform_owner";

export type BackendMembershipStatus =
  | "active"
  | "invited"
  | "suspended"
  | "disabled"
  | "revoked";

export interface TeamUserDto {
  id: string;
  name: string;
  email: string;
  role: string;
  membershipRole?: BackendMembershipRole;
  membershipStatus?: BackendMembershipStatus;
  status?: string;
}

export interface TeamMembershipPatch {
  companyId?: string;
  role?: BackendMembershipRole;
  status?: BackendMembershipStatus;
}

export interface TeamInvitationInput {
  email: string;
  name?: string;
  companyId?: string;
  role: BackendMembershipRole;
}

export interface TeamInvitationResult {
  user: TeamUserDto;
  invitation: {
    status: BackendMembershipStatus;
    tenantStatus?: string;
    delivery: string;
    expiresAt?: string;
    acceptPath?: string;
    acceptUrl?: string;
  };
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

interface ApiList<T> {
  items: T[];
  total?: number;
  page?: number;
  pageSize?: number;
}

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as ApiEnvelope<T>).data as T;
  }

  return value as T;
}

export function toTeamMember(user: TeamUserDto): TeamMember {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: toTeamRole(user.membershipRole ?? roleFromFrontendContract(user.role)),
    status: toTeamStatus(user.membershipStatus),
  };
}

/** Papéis que dá para convidar (ou trocar) no modo API. "Dono" não se convida. */
export const INVITABLE_TEAM_ROLES: readonly TeamRole[] = [
  "Administrador", "Gerente", "Vendedor", "Financeiro", "Atendente", "Advogado", "Contador", "Visualizador",
];

export function toBackendMembershipRole(role: TeamRole): BackendMembershipRole | undefined {
  if (role === "Administrador") return "company_admin";
  if (role === "Gerente") return "manager";
  if (role === "Atendente") return "operator";
  if (role === "Advogado") return "lawyer";
  if (role === "Contador") return "accountant";
  // F1-FIX4 item 5: papéis próprios no servidor; o convidado recebe o perfil pronto do papel.
  if (role === "Vendedor") return "sales";
  if (role === "Financeiro") return "financial";
  if (role === "Visualizador") return "viewer";

  return undefined;
}

export function toBackendMembershipStatus(status: TeamStatus): BackendMembershipStatus {
  if (status === "Ativo") return "active";
  if (status === "Pendente") return "invited";

  return "disabled";
}

export const TeamApiClient = {
  async list(): Promise<TeamMember[]> {
    const result = await api.get<ApiEnvelope<ApiList<TeamUserDto>>>("/api/users", {
      retry: false,
      skipGlobalErrorHandler: true,
    });

    return unwrap(result).items.map(toTeamMember);
  },

  async updateMembership(userId: string, patch: TeamMembershipPatch): Promise<TeamMember> {
    const result = await api.patch<ApiEnvelope<TeamUserDto>>(
      `/api/users/${encodeURIComponent(userId)}/membership`,
      patch,
      { retry: false, skipGlobalErrorHandler: true },
    );

    return toTeamMember(unwrap(result));
  },

  async invite(input: TeamInvitationInput): Promise<{ member: TeamMember; invitation: TeamInvitationResult["invitation"] }> {
    const result = await api.post<ApiEnvelope<TeamInvitationResult>>(
      "/api/users/invitations",
      input,
      { retry: false, skipGlobalErrorHandler: true },
    );

    const data = unwrap(result);

    return {
      member: toTeamMember(data.user),
      invitation: data.invitation,
    };
  },

  async previewInvitation(token: string): Promise<{
    invitation: {
      tenantId: string;
      companyId: string;
      role: string;
      status: string;
      expiresAt: string;
    };
    user: {
      email: string;
      name: string;
      status: string;
    };
  }> {
    const result = await api.get<ApiEnvelope<{
      invitation: {
        tenantId: string;
        companyId: string;
        role: string;
        status: string;
        expiresAt: string;
      };
      user: {
        email: string;
        name: string;
        status: string;
      };
    }>>(`/api/auth/invitations/${encodeURIComponent(token)}/preview`, {
      retry: false,
      skipAuth: true,
      skipGlobalErrorHandler: true,
    });

    return unwrap(result);
  },

  /** Conta nova manda a senha. Quem já tem conta aceita com a própria sessão, sem senha. */
  async acceptInvitation(input: {
    token: string;
    name?: string;
    password?: string;
  }): Promise<{
    accepted: true;
    user: {
      email: string;
      name: string;
      status: string;
    };
    tenantId: string;
    companyId: string;
    role: string;
  }> {
    const result = await api.post<ApiEnvelope<{
      accepted: true;
      user: {
        email: string;
        name: string;
        status: string;
      };
      tenantId: string;
      companyId: string;
      role: string;
    }>>(
      `/api/auth/invitations/${encodeURIComponent(input.token)}/accept`,
      {
        ...(input.name ? { name: input.name } : {}),
        ...(input.password ? { password: input.password } : {}),
        acceptTerms: true,
      },
      {
        retry: false,
        skipAuth: Boolean(input.password),
        skipGlobalErrorHandler: true,
      },
    );

    return unwrap(result);
  },
};

function roleFromFrontendContract(role: string): BackendMembershipRole {
  if (role === "platform_owner") return "platform_owner";
  if (role === "admin") return "company_admin";
  if (role === "manager") return "manager";
  if (role === "operator") return "operator";
  if (role === "sales") return "sales";
  if (role === "financial") return "financial";

  return "viewer";
}

function toTeamRole(role: BackendMembershipRole): TeamRole {
  if (role === "platform_owner" || role === "tenant_owner" || role === "company_owner") return "Dono";
  if (role === "tenant_admin" || role === "company_admin") return "Administrador";
  if (role === "manager") return "Gerente";
  if (role === "operator") return "Atendente";
  if (role === "lawyer") return "Advogado";
  if (role === "accountant") return "Contador";
  if (role === "sales") return "Vendedor";
  if (role === "financial") return "Financeiro";

  return "Visualizador";
}

function toTeamStatus(status: BackendMembershipStatus | undefined): TeamStatus {
  if (status === "active" || !status) return "Ativo";
  if (status === "invited") return "Pendente";

  return "Bloqueado";
}
