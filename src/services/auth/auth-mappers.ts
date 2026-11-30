import type { AppRole, Permission, User } from "@/types/auth";
import { APP_ROLES, permissionsForRole } from "@/types/auth";
import type { Company, Membership, MembershipRole, PlanTier, Tenant } from "@/types/tenant";

type UnknownRecord = Record<string, unknown>;

export interface NormalizedAuthSession {
  accessToken: string | null;
  expiresAt: string | null;
  sessionId: string | null;
  user: User;
  tenant: Tenant | null;
  companies: Company[];
  memberships: Membership[];
  permissions: Permission[];
  effectiveRole: AppRole;
  onboardingRequired: boolean;
  nextRoute: string | null;
}

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === "object" ? (value as UnknownRecord) : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function normalizeNextRoute(value: unknown): string | null {
  const route = asString(value, "");
  return route.startsWith("/") && !route.startsWith("//") ? route : null;
}

function normalizeRole(raw: unknown): AppRole {
  const value = asString(raw).replaceAll(":", "_");
  // Platform owner do backend recebe bypass total do sidebar via super_admin.
  // O papel "platform_owner" continua exposto em effectiveRole/backendRole
  // e as permissões platform.admin/platform.read seguem preservadas para o PlatformGate.
  if (value === "platform_owner") return "super_admin";
  if ((APP_ROLES as string[]).includes(value)) return value as AppRole;
  if (value === "tenant_owner" || value === "company_owner" || value === "tenant_admin" || value === "company_admin") {
    return "admin";
  }
  if (value === "viewer") return "employee";
  return "employee";
}

function normalizePermission(raw: string): Permission | null {
  const normalized = raw.replaceAll(":", ".");
  const aliases: Record<string, Permission> = {
    "platform.admin": "platform.admin",
    "platform.read": "platform.read",
    "ai.memory.read": "sofia.view",
    "ai.memory.index": "sofia.view",
    "sofia.memory.read": "sofia.view",
    "sofia.memory.index": "sofia.view",
    "company.read": "settings.view",
    "user.read.self": "settings.view",
  };
  if (aliases[normalized]) return aliases[normalized];
  if (normalized.endsWith(".read")) return "dashboard.view";
  return null;
}

function normalizePermissions(raw: unknown, role: AppRole): Permission[] {
  const fromBackend = asStringArray(raw).map(normalizePermission).filter((item): item is Permission => !!item);
  const merged = new Set<Permission>([...permissionsForRole(role), ...fromBackend]);
  return [...merged];
}

function normalizePlan(raw: unknown): PlanTier {
  const value = asString(raw).toLowerCase();
  if (value === "free" || value === "starter" || value === "growth" || value === "enterprise") return value;
  if (value === "professional" || value === "business") return "growth";
  return "unknown";
}

function buildCompany(raw: UnknownRecord, index: number): Company {
  const id = asString(raw.companyId ?? raw.id, index === 0 ? "dz23" : `company_${index + 1}`);
  const name = asString(raw.name ?? raw.companyName ?? raw.slug, id === "dz23" ? "DZ23" : "Empresa não identificada");
  const slug = asString(raw.slug ?? raw.companySlug, name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || id);
  return {
    id,
    name,
    slug,
    plan: normalizePlan(raw.plan ?? raw.planCode ?? raw.subscriptionPlan),
    branding: {
      brandName: name,
      accent: "#2563eb",
    },
    createdAt: asString(raw.createdAt) || null,
  };
}

function buildMembership(raw: UnknownRecord, userId: string, companyId: string, role: AppRole, index: number): Membership {
  const membershipRole: MembershipRole =
    role === "platform_owner" || role === "super_admin" || role === "admin"
      ? "owner"
      : role === "manager"
        ? "manager"
        : role === "operator"
          ? "agent"
          : "viewer";
  return {
    id: asString(raw.id ?? raw.membershipId, `membership_${companyId}_${index}`),
    userId,
    companyId,
    workspaceId: asString(raw.workspaceId, `workspace_${companyId}`),
    role: membershipRole,
  };
}

function buildTenant(company: Company, membership: Membership): Tenant {
  return {
    company,
    workspace: {
      id: membership.workspaceId,
      companyId: company.id,
      name: `${company.name} Workspace`,
      slug: `${company.slug}-workspace`,
    },
    membership,
  };
}

export function normalizeAuthSession(data: unknown, loginEmail?: string): NormalizedAuthSession {
  const root = asRecord(data);
  const userData = asRecord(root.user);
  const membershipsData = asRecord(root.memberships);
  const tenantRole = membershipsData.tenantRole ?? root.effectiveRole ?? userData.role;
  const rawRole = asString(root.effectiveRole ?? tenantRole ?? userData.role).replaceAll(":", "_");
  const role = normalizeRole(root.effectiveRole ?? tenantRole ?? userData.role);
  const isPlatformOwner = rawRole === "platform_owner";
  const userId = asString(userData.id ?? userData.userId ?? root.userId, "current-user");
  const email = asString(userData.email ?? loginEmail, loginEmail ?? "usuario@dz23.local").toLowerCase();
  const companyRows = Array.isArray(root.companies)
    ? (root.companies as unknown[]).map(asRecord)
    : asStringArray(root.companyIds).map((companyId) => ({ companyId }));
  const companies = (companyRows.length ? companyRows : [{ companyId: "dz23", name: "DZ23", slug: "dz23" }]).map(buildCompany);
  const activeCompany = companies[0];
  const membershipRows = Array.isArray(root.memberships)
    ? (root.memberships as unknown[]).map(asRecord)
    : companies.map((company) => ({ companyId: company.id }));
  const memberships = membershipRows.map((item, index) =>
    buildMembership(item, userId, asString(item.companyId ?? companies[index]?.id, activeCompany.id), role, index),
  );
  const activeMembership = memberships[0] ?? buildMembership({}, userId, activeCompany.id, role, 0);
  const basePermissions = normalizePermissions(root.permissions ?? userData.permissions, role);
  const permissions = isPlatformOwner
    ? [...new Set<Permission>([...basePermissions, "platform.admin", "platform.read"])]
    : basePermissions;
  const tenant = buildTenant(activeCompany, activeMembership);

  return {
    accessToken: asString(root.accessToken, "") || null,
    expiresAt: asString(root.expiresAt, "") || null,
    sessionId: asString(root.sessionId ?? root.currentSessionId ?? asRecord(root.currentSession).sessionId, "") || null,
    user: {
      id: userId,
      name: asString(userData.name ?? root.name, email.split("@")[0] || "Usuário"),
      email,
      avatarUrl: asString(userData.avatarUrl ?? userData.avatar_url, "") || undefined,
      role,
      backendRole: asString(root.effectiveRole ?? userData.role, role),
      permissions,
      isPlatformAdmin: isPlatformOwner || permissions.includes("platform.admin") || permissions.includes("platform.read"),
      status: asString(userData.status, "active"),
      tenantId: asString(asRecord(root.tenant).tenantId ?? asRecord(root.tenant).id, tenant.company.id),
      companyIds: companies.map((company) => company.id),
    },
    tenant,
    companies,
    memberships,
    permissions,
    effectiveRole: isPlatformOwner ? "platform_owner" : role,
    onboardingRequired: root.onboardingRequired === true,
    nextRoute: normalizeNextRoute(root.nextRoute),
  };
}

export function normalizeMePayload(data: unknown): NormalizedAuthSession {
  return normalizeAuthSession(data);
}
