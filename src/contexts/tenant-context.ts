import { createContext } from "react";
import type { Tenant } from "@/types/tenant";

export interface TenantContextValue {
  tenant: Tenant;
  tenants: Tenant[];
  switchTenant: (companyId: string) => Promise<void>;
}

export const TenantContext = createContext<TenantContextValue | null>(null);
