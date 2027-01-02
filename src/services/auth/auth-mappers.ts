import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { EffectiveAccessSchema } from "@/lib/contracts";
import type { AppRole, PlatformPermission, SecondFactorState, User } from "@/types/auth";
import { isPlatformPermission, normalizeAppRole } from "@/types/auth";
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
  /** Só permissões da plataforma DZ23; o acesso na empresa é `access`. */
  permissions: PlatformPermission[];
  effectiveRole: AppRole;
  /** F1-C5: acesso efetivo na empresa da sessão, calculado pelo servidor. */
  access: EffectiveAccess | null;
  /** Empresa a que `access` pertence (a da sessão). */
  accessCompanyId: string | null;
  onboardingRequired: boolean;
  nextRoute: string | null;
  /** Só o `/me` informa; null: não se sabe, e a tela não afirma nada. */
  secondFactor: SecondFactorState | null;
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

/** ADM-SEP: o papel da plataforma fica `platform_owner` (o apelido legado `super_admin` também). */
function normalizeRole(raw: unknown): AppRole {
  return normalizeAppRole(asString(raw));
}

/**
 * Do `permissions` do servidor, o navegador só guarda as permissões da plataforma (Admin Master).
 * O acesso dentro da empresa vem pronto em `access` (F1-C5): nada de completar por papel aqui.
 */
function normalizePlatformPermissions(raw: unknown): PlatformPermission[] {
  const found = asStringArray(raw)
    .map((item) => item.replaceAll(":", "."))
    .filter(isPlatformPermission);
  return [...new Set(found)];
}

/** Acesso efetivo do `/me`; formato inesperado vira null (falha fechada, nunca permissão inventada). */
function normalizeEffectiveAccess(raw: unknown): EffectiveAccess | null {
  const parsed = EffectiveAccessSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const SECOND_FACTOR_STATUSES: readonly unknown[] = ["not_required", "recommended", "protected", "grace", "setup", "confirm", "review"] satisfies SecondFactorState["status"][];

function normalizeSecondFactor(raw: unknown): SecondFactorState | null {
  const { required, status, dueAt, recovery } = asRecord(raw);
  const { createdAt, waitUntil, contested, canCancel } = asRecord(recovery);
  if (!SECOND_FACTOR_STATUSES.includes(status)) return null;
  return { required: required === true, status: status as SecondFactorState["status"], dueAt: asString(dueAt) || null,
    recovery: asString(createdAt)
      ? { createdAt: asString(createdAt), waitUntil: asString(waitUntil) || null, contested: contested === true, canCancel: canCancel === true } : null };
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
    businessBranch: asString(raw.businessBranch, "") || null,
    menuPinned: asStringArray(raw.menuPinned),
  };
}

function buildMembership(raw: UnknownRecord, userId: string, companyId: string, role: AppRole, index: number): Membership {
  const membershipRole: MembershipRole =
    role === "platform_owner" || role === "admin"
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
  const role = normalizeRole(root.effectiveRole ?? tenantRole ?? userData.role);
  const isPlatformOwner = role === "platform_owner";
  const userId = asString(userData.id ?? userData.userId ?? root.userId, "current-user");
  const email = asString(userData.email ?? loginEmail, loginEmail ?? "usuario@dz23.local").toLowerCase();
  const companyRows = Array.isArray(root.companies)
    ? (root.companies as unknown[]).map(asRecord)
    : asStringArray(root.companyIds).map((companyId) => ({ companyId }));
  const companies = (companyRows.length ? companyRows : [{ companyId: "dz23", name: "DZ23", slug: "dz23" }]).map(buildCompany);
  // F1-E2: o servidor diz em qual empresa a sessão está (`activeCompanyId`); a lista vem ordenada
  // por nome, então "a primeira" pode ser outra empresa — e o app voltaria a mostrar a anterior.
  const activeCompanyId = asString(root.activeCompanyId, "");
  const activeCompany = companies.find((company) => company.id === activeCompanyId) ?? companies[0];
  const membershipRows = Array.isArray(root.memberships)
    ? (root.memberships as unknown[]).map(asRecord)
    : companies.map((company) => ({ companyId: company.id }));
  const memberships = membershipRows.map((item, index) =>
    buildMembership(item, userId, asString(item.companyId ?? companies[index]?.id, activeCompany.id), role, index),
  );
  const activeMembership =
    memberships.find((membership) => membership.companyId === activeCompany.id) ??
    memberships[0] ??
    buildMembership({}, userId, activeCompany.id, role, 0);
  const basePermissions = normalizePlatformPermissions(root.permissions ?? userData.permissions);
  const permissions = isPlatformOwner
    ? [...new Set<PlatformPermission>([...basePermissions, "platform.admin", "platform.read"])]
    : basePermissions;
  const access = normalizeEffectiveAccess(root.access);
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
      canManageBilling: asStringArray(root.permissions ?? userData.permissions).includes("billing:manage"),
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
    effectiveRole: role,
    access,
    accessCompanyId: access ? activeCompany.id : null,
    onboardingRequired: root.onboardingRequired === true,
    nextRoute: normalizeNextRoute(root.nextRoute),
    secondFactor: normalizeSecondFactor(root.secondFactor),
  };
}

export function normalizeMePayload(data: unknown): NormalizedAuthSession {
  return normalizeAuthSession(data);
}
