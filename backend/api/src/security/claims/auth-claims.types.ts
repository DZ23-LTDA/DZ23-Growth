import type { ActorRole, AuthenticatedActor } from '../rbac/index.js';
import type { MembershipContext, MembershipRole } from '../../membership/index.js';

export type TenantClaim = string;
export type CompanyClaim = {
  companyId: string;
  tenantId: string;
};
export type RoleClaim = ActorRole;

export type AuthClaims = {
  userId: string;
  tenantId: TenantClaim;
  role: RoleClaim;
  allowedRoles: RoleClaim[];
  allowedCompanyIds: CompanyClaim[];
  allowedBusinessUnitIds?: string[];
  sessionId?: string;
  issuedAt: number;
  expiresAt: number;
  isPlatformActor?: boolean;
  isSystemActor?: boolean;
  authenticationMethods?: string[];
  authenticatedAt?: number;
};

export type AuthContext = {
  actorId: string;
  tenantId: string;
  role: ActorRole;
  allowedRoles: ActorRole[];
  companyIds: string[];
  businessUnitIds: string[];
  membershipRole?: MembershipRole;
  membershipContext?: MembershipContext;
  sessionId?: string;
  issuedAt: number;
  expiresAt: number;
  isPlatformActor: boolean;
  isSystemActor: boolean;
  authenticationMethods: string[];
  authenticatedAt?: number;
};

export type AuthContextValidationResult = {
  valid: boolean;
  code?: string;
  message?: string;
};

export interface AuthContextProvider {
  fromClaims(claims: AuthClaims, now?: Date, options?: AuthContextProviderOptions): AuthContext;
  validateClaims(claims: AuthClaims, now?: Date, options?: AuthContextProviderOptions): AuthContextValidationResult;
  toAuthenticatedActor(context: AuthContext, options?: AuthContextProviderOptions): AuthenticatedActor;
}

export type AuthContextProviderOptions = {
  membershipContext?: MembershipContext;
  requireMembership?: boolean;
};
