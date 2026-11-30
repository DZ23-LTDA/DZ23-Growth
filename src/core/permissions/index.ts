export { usePermissions } from "@/hooks/usePermissions";
export type { Permission } from "@/hooks/usePermissions";
export type { MembershipRole as Role } from "@/types/tenant";

import type { MembershipRole } from "@/types/tenant";
import type { Permission } from "@/hooks/usePermissions";

const TABLE: Record<MembershipRole, Permission[]> = {
  owner: ["crm.read", "crm.write", "finance.read", "finance.write", "automations.manage", "settings.manage", "billing.manage"],
  admin: ["crm.read", "crm.write", "finance.read", "finance.write", "automations.manage", "settings.manage"],
  manager: ["crm.read", "crm.write", "finance.read", "automations.manage"],
  agent: ["crm.read", "crm.write"],
  viewer: ["crm.read", "finance.read"],
};

export function can(role: MembershipRole, perm: Permission): boolean {
  return TABLE[role].includes(perm);
}
