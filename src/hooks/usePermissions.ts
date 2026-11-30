import { useTenant } from "./useTenant";
import type { MembershipRole } from "@/types/tenant";

export type Permission =
  | "crm.read"
  | "crm.write"
  | "finance.read"
  | "finance.write"
  | "automations.manage"
  | "settings.manage"
  | "billing.manage";

const ROLE_PERMISSIONS: Record<MembershipRole, Permission[]> = {
  owner: [
    "crm.read", "crm.write", "finance.read", "finance.write",
    "automations.manage", "settings.manage", "billing.manage",
  ],
  admin: [
    "crm.read", "crm.write", "finance.read", "finance.write",
    "automations.manage", "settings.manage",
  ],
  manager: ["crm.read", "crm.write", "finance.read", "automations.manage"],
  agent: ["crm.read", "crm.write"],
  viewer: ["crm.read", "finance.read"],
};

export function usePermissions() {
  const { tenant } = useTenant();
  const allowed = ROLE_PERMISSIONS[tenant.membership.role];
  return {
    has: (perm: Permission) => allowed.includes(perm),
    role: tenant.membership.role,
  };
}
