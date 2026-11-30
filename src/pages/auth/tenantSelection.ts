import { ApiError } from "@/lib/api";

export interface SelectableTenant {
  id: string;
  slug: string;
  name: string;
}

/**
 * The API answers a correct password with 409 LOGIN_TENANT_SELECTION_REQUIRED
 * when the account belongs to more than one company. Returns undefined for
 * every other failure so the caller keeps showing the normal message.
 */
export function selectableTenantsFromError(err: unknown): SelectableTenant[] | undefined {
  const error = ApiError.from(err);
  if (error.httpStatus !== 409) return undefined;
  if (error.details?.serverCode !== "LOGIN_TENANT_SELECTION_REQUIRED") return undefined;

  const raw = error.details?.tenants;
  if (!Array.isArray(raw)) return undefined;

  const tenants = raw.filter(isSelectableTenant);

  return tenants.length > 1 ? tenants : undefined;
}

function isSelectableTenant(value: unknown): value is SelectableTenant {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;

  return typeof record.id === "string" && record.id !== ""
    && typeof record.slug === "string" && record.slug !== ""
    && typeof record.name === "string" && record.name !== "";
}
