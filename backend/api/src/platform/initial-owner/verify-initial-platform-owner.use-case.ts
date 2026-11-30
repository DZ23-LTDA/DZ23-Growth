import { DefaultAuthContextProvider, RbacPolicyEvaluator } from '../../security/index.js';

import type { CredentialsService } from '../../auth/index.js';
import type { AuthClaims, AuthContextProvider } from '../../security/index.js';
import type { Permission } from '../../security/index.js';
import type {
  PlatformOwnerCompany,
  PlatformOwnerMembership,
  PlatformOwnerProvisioningRepository,
  PlatformOwnerTenant,
  PlatformOwnerUser,
} from './initial-platform-owner.types.js';

export type VerifyInitialPlatformOwnerInput = {
  email: string;
  tenantSlug: string;
  companySlug: string;
  dryRun: boolean;
};

export type VerifyInitialPlatformOwnerFailureCode =
  | 'PLATFORM_OWNER_VERIFY_ENV_INVALID'
  | 'PLATFORM_OWNER_USER_NOT_FOUND'
  | 'PLATFORM_OWNER_USER_INACTIVE'
  | 'PLATFORM_OWNER_TENANT_NOT_FOUND'
  | 'PLATFORM_OWNER_COMPANY_NOT_FOUND'
  | 'PLATFORM_OWNER_COMPANY_TENANT_MISMATCH'
  | 'PLATFORM_OWNER_MEMBERSHIP_NOT_FOUND'
  | 'PLATFORM_OWNER_ROLE_INVALID'
  | 'PLATFORM_OWNER_PERMISSION_DENIED'
  | 'PLATFORM_OWNER_CREDENTIAL_NOT_FOUND'
  | 'PLATFORM_OWNER_AUTH_CONTEXT_INVALID';

export type VerifyInitialPlatformOwnerResult =
  | {
      success: true;
      status: 'ok';
      dryRun: boolean;
      email: string;
      tenantSlug: string;
      companySlug: string;
      role: 'platform_owner';
      permissions: Permission[];
      permissionsSummary: {
        platformAdmin: boolean;
        platformRead: boolean;
      };
      adminMasterAccess: 'allowed';
    }
  | {
      success: false;
      status: 'fail';
      dryRun: boolean;
      code: VerifyInitialPlatformOwnerFailureCode;
      message: string;
      email?: string;
      tenantSlug?: string;
      companySlug?: string;
    };

export type VerifyInitialPlatformOwnerUseCaseDependencies = {
  repository: PlatformOwnerProvisioningRepository;
  credentials: CredentialsService;
  authContextProvider?: AuthContextProvider;
  rbac?: RbacPolicyEvaluator;
  permissions?: Permission[];
};

const defaultPlatformPermissions = ['platform:admin', 'platform:read'] as const satisfies Permission[];

export class VerifyInitialPlatformOwnerUseCase {
  private readonly authContextProvider: AuthContextProvider;
  private readonly rbac: RbacPolicyEvaluator;
  private readonly permissions: Permission[];

  constructor(private readonly dependencies: VerifyInitialPlatformOwnerUseCaseDependencies) {
    this.authContextProvider = dependencies.authContextProvider ?? new DefaultAuthContextProvider();
    this.rbac = dependencies.rbac ?? new RbacPolicyEvaluator();
    this.permissions = dependencies.permissions ?? [...defaultPlatformPermissions];
  }

  async execute(input: VerifyInitialPlatformOwnerInput): Promise<VerifyInitialPlatformOwnerResult> {
    const maskedEmail = maskEmail(input.email);

    if (input.dryRun) {
      return {
        success: true,
        status: 'ok',
        dryRun: true,
        email: maskedEmail,
        tenantSlug: input.tenantSlug,
        companySlug: input.companySlug,
        role: 'platform_owner',
        permissions: this.permissions,
        permissionsSummary: {
          platformAdmin: this.permissions.includes('platform:admin'),
          platformRead: this.permissions.includes('platform:read'),
        },
        adminMasterAccess: 'allowed',
      };
    }

    const user = await this.dependencies.repository.findUserByEmail(input.email);
    if (!user) {
      return fail(input, 'PLATFORM_OWNER_USER_NOT_FOUND', 'Platform owner user was not found.');
    }

    if (user.status !== 'active') {
      return fail(input, 'PLATFORM_OWNER_USER_INACTIVE', 'Platform owner user is not active.');
    }

    const tenant = await this.dependencies.repository.findTenantBySlug(input.tenantSlug);
    if (!tenant) {
      return fail(input, 'PLATFORM_OWNER_TENANT_NOT_FOUND', 'Platform tenant was not found.');
    }

    const company = await this.dependencies.repository.findCompanyBySlug({
      tenantId: tenant.id,
      slug: input.companySlug,
    });
    if (!company) {
      return fail(input, 'PLATFORM_OWNER_COMPANY_NOT_FOUND', 'Platform company was not found.');
    }

    if (company.tenantId !== tenant.id) {
      return fail(input, 'PLATFORM_OWNER_COMPANY_TENANT_MISMATCH', 'Platform company does not belong to tenant.');
    }

    const tenantMembership = await this.dependencies.repository.findTenantMembership({
      tenantId: tenant.id,
      userId: user.id,
    });
    const companyMembership = await this.dependencies.repository.findCompanyMembership({
      tenantId: tenant.id,
      companyId: company.id,
      userId: user.id,
    });
    if (!tenantMembership) {
      return fail(input, 'PLATFORM_OWNER_MEMBERSHIP_NOT_FOUND', 'Platform owner tenant membership was not found.');
    }

    if (tenantMembership.role !== 'platform_owner' || companyMembership?.role !== 'platform_owner') {
      return fail(input, 'PLATFORM_OWNER_ROLE_INVALID', 'Platform owner membership role is invalid.');
    }

    if (!this.permissions.includes('platform:admin') && !this.permissions.includes('platform:read')) {
      return fail(input, 'PLATFORM_OWNER_PERMISSION_DENIED', 'Platform owner has no platform permissions.');
    }

    const credential = await this.dependencies.credentials.getByUserId(user.id);
    if (!credential || credential.status !== 'active') {
      return fail(input, 'PLATFORM_OWNER_CREDENTIAL_NOT_FOUND', 'Platform owner active credential was not found.');
    }

    const authDecision = this.validateAdminAccess(user, tenant, company, tenantMembership, companyMembership);
    if (!authDecision) {
      return fail(input, 'PLATFORM_OWNER_AUTH_CONTEXT_INVALID', 'Platform owner auth context is invalid.');
    }

    return {
      success: true,
      status: 'ok',
      dryRun: false,
      email: maskedEmail,
      tenantSlug: input.tenantSlug,
      companySlug: input.companySlug,
      role: 'platform_owner',
      permissions: this.permissions,
      permissionsSummary: {
        platformAdmin: this.permissions.includes('platform:admin'),
        platformRead: this.permissions.includes('platform:read'),
      },
      adminMasterAccess: 'allowed',
    };
  }

  private validateAdminAccess(
    user: PlatformOwnerUser,
    tenant: PlatformOwnerTenant,
    company: PlatformOwnerCompany,
    tenantMembership: PlatformOwnerMembership,
    companyMembership: PlatformOwnerMembership | undefined,
  ): boolean {
    const now = Math.floor(Date.now() / 1000);
    const membershipContext = {
      actorId: user.id,
      tenantId: tenant.id,
      companyId: company.id,
      tenantMembership: {
        tenantId: tenant.id,
        actorId: user.id,
        role: tenantMembership.role,
        status: tenantMembership.status,
      },
      ...(companyMembership
        ? {
            companyMembership: {
              tenantId: tenant.id,
              companyId: company.id,
              actorId: user.id,
              role: companyMembership.role,
              status: companyMembership.status,
            },
          }
        : {}),
      tenantRole: tenantMembership.role,
      ...(companyMembership?.role ? { companyRole: companyMembership.role } : {}),
      status: tenantMembership.status,
      allowedCompanyIds: [company.id],
      roles: companyMembership?.role
        ? [tenantMembership.role, companyMembership.role]
        : [tenantMembership.role],
    };
    const claims: AuthClaims = {
      userId: user.id,
      tenantId: tenant.id,
      role: 'platform_owner',
      allowedRoles: ['platform_owner'],
      allowedCompanyIds: [{ tenantId: tenant.id, companyId: company.id }],
      issuedAt: now,
      expiresAt: now + 300,
      isPlatformActor: true,
    };
    const context = this.authContextProvider.fromClaims(claims, new Date(), {
      membershipContext,
      requireMembership: true,
    });
    const actor = this.authContextProvider.toAuthenticatedActor(context, { membershipContext });
    const decision = this.rbac.evaluate(actor, 'platform:admin', {
      tenantId: tenant.id,
      companyId: company.id,
      membershipContext,
    });

    return decision.allowed;
  }
}

function fail(
  input: VerifyInitialPlatformOwnerInput,
  code: VerifyInitialPlatformOwnerFailureCode,
  message: string,
): VerifyInitialPlatformOwnerResult {
  return {
    success: false,
    status: 'fail',
    dryRun: input.dryRun,
    code,
    message,
    email: maskEmail(input.email),
    tenantSlug: input.tenantSlug,
    companySlug: input.companySlug,
  };
}

export function maskEmail(email: string): string {
  const [localPart = '', domain = ''] = email.split('@');
  const visible = localPart.slice(0, 2);
  const suffix = localPart.length > 2 ? localPart.slice(-1) : '';

  return `${visible}${'*'.repeat(Math.max(localPart.length - 3, 3))}${suffix}@${domain}`;
}
