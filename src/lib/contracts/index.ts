/**
 * Zod contracts shared across every domain — mirror the enterprise API
 * envelope so we can validate payloads at the service boundary without
 * duplicating the shape in each caller.
 *
 * Consumers:
 *   - services (validate REST responses)
 *   - guards / hooks (validate `me` payload)
 *   - error mapper (normalize server error shape)
 */

import { z } from "zod";
import { ACCESS_ACTIONS, ACCESS_RESOURCES } from "../../../backend/shared/src/access-control";
import { logWarn } from "@/lib/logger";

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export const IdSchema = z.string().min(1);
export const IsoDateSchema = z.string().datetime({ offset: true }).or(z.string().min(4));

// ---------------------------------------------------------------------------
// Auth / tenant primitives
// ---------------------------------------------------------------------------

// ADM-SEP: o apelido legado `super_admin` é aceito e vira `platform_owner` (papel único da plataforma).
export const AppRoleSchema = z.preprocess((value) => (value === "super_admin" ? "platform_owner" : value), z.enum([
  "platform_owner",
  "admin",
  "manager",
  "operator",
  "financial",
  "sales",
  "technician",
  "employee",
]));

export const PermissionSchema = z.string().min(1);

export const UserSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  email: z.string().email(),
  avatarUrl: z.string().url().optional(),
  role: AppRoleSchema,
  permissions: z.array(PermissionSchema).default([]),
  isPlatformAdmin: z.boolean().optional(),
  /**
   * Papel que o servidor mandou (`effectiveRole` do login e do `/me`). F4-M9: sem ele aqui o zod o tirava da sessão gravada
   * pelo `useMe`, e quem decide pelo papel do inquilino ("Adicionar empresa", onboarding obrigatório) via `undefined`.
   */
  backendRole: z.string().min(1).optional(),
  /** Permissão `billing:manage` do servidor na empresa da sessão. Fora daqui o zod a tiraria da sessão gravada pelo `useMe`. */
  canManageBilling: z.boolean().optional(),
});
export type UserContract = z.infer<typeof UserSchema>;

export const CompanySchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  slug: z.string().min(1),
  plan: z.enum(["unknown", "free", "starter", "growth", "enterprise"]),
  branding: z.object({
    brandName: z.string(),
    accent: z.string(),
    logoUrl: z.string().url().optional(),
  }),
  createdAt: IsoDateSchema.nullable(),
  /** F1-E2: ramo da empresa vindo do `/me` (null enquanto não definido). */
  businessBranch: z.string().nullable().optional(),
  /** FIX-TELAS3: itens fixados no menu pela empresa (ids, na ordem gravada). */
  menuPinned: z.array(z.string()).optional(),
});
export type CompanyContract = z.infer<typeof CompanySchema>;

export const WorkspaceSchema = z.object({
  id: IdSchema,
  companyId: IdSchema,
  name: z.string(),
  slug: z.string(),
});

export const MembershipRoleSchema = z.enum(["owner", "admin", "manager", "agent", "viewer"]);

export const MembershipSchema = z.object({
  id: IdSchema,
  userId: IdSchema,
  companyId: IdSchema,
  workspaceId: IdSchema,
  role: MembershipRoleSchema,
});
export type MembershipContract = z.infer<typeof MembershipSchema>;

export const TenantSchema = z.object({
  company: CompanySchema,
  workspace: WorkspaceSchema,
  membership: MembershipSchema,
});
export type TenantContract = z.infer<typeof TenantSchema>;

// ---------------------------------------------------------------------------
// Acesso efetivo (F1-C5) — o resultado que o servidor calcula; nunca uma matriz
// ---------------------------------------------------------------------------

const AccessScopeListSchema = z.union([z.literal("all"), z.array(z.string().min(1))]);

export const EffectiveAccessSchema = z.object({
  profileId: z.string().min(1),
  profileName: z.string().min(1),
  isOwner: z.boolean(),
  grants: z.array(z.object({
    resource: z.enum(ACCESS_RESOURCES),
    actions: z.array(z.enum(ACCESS_ACTIONS)),
    ownOnly: z.boolean(),
  })),
  scopes: z.object({
    bankAccountIds: AccessScopeListSchema,
    costCenterIds: AccessScopeListSchema,
  }),
});

// ---------------------------------------------------------------------------
// `me` payload — used by useMe() to hydrate the authStore
// ---------------------------------------------------------------------------

export const MePayloadSchema = z.object({
  user: UserSchema,
  tenant: TenantSchema.nullable().optional(),
  companies: z.array(CompanySchema).default([]),
  memberships: z.array(MembershipSchema).default([]),
  permissions: z.array(PermissionSchema).default([]),
  effectiveRole: AppRoleSchema.nullable().optional(),
  /** F1-C5: acesso efetivo na empresa da sessão; null quando o servidor não conseguiu ler. */
  access: EffectiveAccessSchema.nullable().default(null),
  /** Empresa a que `access` pertence. */
  accessCompanyId: z.string().nullable().default(null),
  accessToken: z.string().nullable().optional(),
  refreshToken: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  onboardingRequired: z.boolean().default(false),
  nextRoute: z.literal("/onboarding").nullable().default(null),
});
export type MePayload = z.infer<typeof MePayloadSchema>;

// ---------------------------------------------------------------------------
// API envelope / pagination / error contract
// ---------------------------------------------------------------------------

export const PaginationMetaSchema = z.object({
  page: z.number().int().nonnegative(),
  pageSize: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  totalPages: z.number().int().nonnegative().optional(),
});
export type PaginationMeta = z.infer<typeof PaginationMetaSchema>;

export function ApiEnvelopeSchema<T extends z.ZodTypeAny>(data: T) {
  return z.object({
    data,
    meta: PaginationMetaSchema.optional(),
    requestId: z.string().optional(),
  });
}

export function ApiListEnvelopeSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    items: z.array(item),
    total: z.number().int().nonnegative().optional(),
    page: z.number().int().nonnegative().optional(),
    pageSize: z.number().int().positive().optional(),
  });
}

export const ApiFieldErrorSchema = z.object({
  field: z.string(),
  message: z.string(),
  code: z.string().optional(),
});

export const ApiErrorResponseSchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
  error: z.string().optional(),
  errors: z.array(ApiFieldErrorSchema).optional(),
  fieldErrors: z.array(ApiFieldErrorSchema).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  requestId: z.string().optional(),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parse with a Zod schema and return the typed value. Never throws on
 * network-shaped issues — throws a ZodError only on true contract violations.
 * Wrap in a service adapter to translate ZodError -> ApiError("parse").
 */
export function parseContract<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  return schema.parse(data);
}

/** Soft parse — returns `null` on failure and logs in dev. Useful for
 *  non-critical payloads where UI can degrade gracefully. */
export function safeParseContract<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
): z.infer<T> | null {
  const result = schema.safeParse(data);
  if (!result.success) {
    if (import.meta.env.DEV) {
      logWarn("contracts", "parse failed", result.error.flatten());
    }
    return null;
  }
  return result.data;
}
