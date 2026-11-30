import type {
  CompanyMembership,
  MembershipRole,
  MembershipStatus,
  TenantMembership,
} from '../context/index.js';

export type TenantMembershipLookup = {
  actorId: string;
  tenantId: string;
};

export type CompanyMembershipLookup = TenantMembershipLookup & {
  companyId: string;
};

export type UpdateCompanyMembershipInput = CompanyMembershipLookup & {
  role?: MembershipRole;
  status?: MembershipStatus;
  /** Só altera se o status atual for este (F0-D6c: aceitar convite não reativa revogado). */
  onlyFromStatus?: MembershipStatus;
};

export type UpdateTenantMembershipInput = TenantMembershipLookup & {
  role?: MembershipRole;
  status?: MembershipStatus;
  /** Só altera se o status atual for este. */
  onlyFromStatus?: MembershipStatus;
};

export type CreateTenantMembershipInput = TenantMembershipLookup & {
  role: MembershipRole;
  status: MembershipStatus;
};

export type CreateCompanyMembershipInput = CompanyMembershipLookup & {
  role: MembershipRole;
  status: MembershipStatus;
};

export type MembershipResolutionSnapshot = {
  tenantMembership?: TenantMembership;
  companyMemberships: CompanyMembership[];
  companyMembership?: CompanyMembership;
  roles: MembershipRole[];
  businessUnitIds: string[];
};

/**
 * F0-G2 itens 4 e 5: alteração que pode tirar o último dono/admin da empresa. Dentro de UMA
 * transação com trava por inquilino: conta os outros admins ativos (vínculo de empresa e de
 * inquilino ativos), chama `guard(contagem)` (que lança para recusar) e só então altera.
 */
export type CompanyAdminGuard = (otherActiveAdmins: number) => void;

export interface MembershipRepository {
  updateCompanyMembershipKeepingAdmin?(input: UpdateCompanyMembershipInput, guard: CompanyAdminGuard): Promise<CompanyMembership | undefined>;
  resolveMembershipSnapshot?(input: TenantMembershipLookup & { companyId?: string }): Promise<MembershipResolutionSnapshot | undefined>;
  getTenantMembership(input: TenantMembershipLookup): Promise<TenantMembership | undefined>;
  getCompanyMembership(input: CompanyMembershipLookup): Promise<CompanyMembership | undefined>;
  listCompanies(input: TenantMembershipLookup): Promise<CompanyMembership[]>;
  listCompanyMembers(input: Omit<CompanyMembershipLookup, 'actorId'>): Promise<CompanyMembership[]>;
  listRoles(input: TenantMembershipLookup): Promise<MembershipRole[]>;
  listBusinessUnitIds(input: CompanyMembershipLookup): Promise<string[]>;
  createTenantMembership(input: CreateTenantMembershipInput): Promise<TenantMembership>;
  createCompanyMembership(input: CreateCompanyMembershipInput): Promise<CompanyMembership>;
  updateTenantMembership(input: UpdateTenantMembershipInput): Promise<TenantMembership | undefined>;
  updateCompanyMembership(input: UpdateCompanyMembershipInput): Promise<CompanyMembership | undefined>;
}
