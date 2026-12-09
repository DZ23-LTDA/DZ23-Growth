/**
 * Multi-tenant domain types - DZ23.
 * Shared by compatibility stores and API-backed views.
 */

export type PlanTier = "unknown" | "free" | "starter" | "growth" | "enterprise";

export interface Branding {
  brandName: string;
  accent: string;
  logoUrl?: string;
}

export interface Company {
  id: string;
  name: string;
  slug: string;
  plan: PlanTier;
  branding: Branding;
  createdAt: string | null;
  /** F1-E2: ramo da empresa (`comercio`, `servicos`...) como o `/me` devolve; null se não definido. */
  businessBranch?: string | null;
  /** FIX-TELAS3: ids dos itens fixados no menu, na ordem gravada (`/api/auth/me` → `company.menuPinned`); `[]` sem gravação. */
  menuPinned?: string[];
}

export interface Workspace {
  id: string;
  companyId: string;
  name: string;
  slug: string;
}

export type MembershipRole = "owner" | "admin" | "manager" | "agent" | "viewer";

export interface Membership {
  id: string;
  userId: string;
  companyId: string;
  workspaceId: string;
  role: MembershipRole;
}

export interface Tenant {
  company: Company;
  workspace: Workspace;
  membership: Membership;
}
