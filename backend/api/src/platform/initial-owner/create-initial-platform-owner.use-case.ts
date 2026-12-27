import { DefaultPasswordHashPolicy, RangeBreachedPasswordChecker, lookupBreachedPasswordRange } from '../../auth/index.js';

import type { CredentialsService, PasswordHashPolicy, PasswordVerifier } from '../../auth/index.js';
import type {
  PlatformOwnerCreateFailure,
  PlatformOwnerCreateUseCaseResult,
  PlatformOwnerProvisioningInput,
  PlatformOwnerProvisioningRepository,
} from './initial-platform-owner.types.js';

export type CreateInitialPlatformOwnerUseCaseDependencies = {
  repository: PlatformOwnerProvisioningRepository;
  credentials: CredentialsService;
  passwordVerifier: PasswordVerifier;
  passwordPolicy?: PasswordHashPolicy;
};

export class CreateInitialPlatformOwnerUseCase {
  private readonly passwordPolicy: PasswordHashPolicy;

  constructor(private readonly dependencies: CreateInitialPlatformOwnerUseCaseDependencies) {
    this.passwordPolicy = dependencies.passwordPolicy ?? new DefaultPasswordHashPolicy();
  }

  async execute(input: PlatformOwnerProvisioningInput): Promise<PlatformOwnerCreateUseCaseResult> {
    if (input.nodeEnv === 'production' && !input.confirm) {
      return failure(
        'PLATFORM_OWNER_CONFIRMATION_REQUIRED',
        'Production platform owner creation requires explicit confirmation.',
      );
    }

    const passwordDecision = this.passwordPolicy.validate({
      password: input.password,
      email: input.email,
      userName: input.name,
    });
    if (!passwordDecision.allowed || await new RangeBreachedPasswordChecker(input.nodeEnv === 'production' ? lookupBreachedPasswordRange : undefined).isBreached(input.password)) {
      return failure('PLATFORM_OWNER_PASSWORD_INVALID', 'Platform owner password does not satisfy the security policy.');
    }

    try {
      return await this.provision(input);
    } catch {
      return failure('PLATFORM_OWNER_CREATE_FAILED', 'Initial platform owner could not be provisioned.');
    }
  }

  private async provision(input: PlatformOwnerProvisioningInput): Promise<Extract<PlatformOwnerCreateUseCaseResult, { success: true }>> {
    const created = {
      tenant: false,
      company: false,
      user: false,
      credential: false,
      tenantMembership: false,
      companyMembership: false,
    };
    const tenant = await this.findOrCreateTenant(input, created);
    const company = await this.findOrCreateCompany(input, tenant.id, created);
    const user = await this.findOrCreateUser(input, created);
    // A conta que já tem senha só serve se já for a dona: o acesso à plataforma não vai para uma senha criada por outro caminho.
    if (!created.user && await this.dependencies.credentials.getByUserId(user.id)
      && !await this.dependencies.repository.findTenantMembership({ tenantId: tenant.id, userId: user.id })) {
      throw new Error('PLATFORM_OWNER_ACCOUNT_ALREADY_EXISTS');
    }
    await this.findOrCreateCredential(input, user.id, created);
    await this.findOrCreateTenantMembership(input, tenant.id, user.id, created);
    await this.findOrCreateCompanyMembership(input, tenant.id, company.id, user.id, created);

    return {
      success: true,
      dryRun: input.dryRun,
      created,
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
      },
      company: {
        id: company.id,
        slug: company.slug,
        name: company.name,
      },
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        status: user.status,
      },
      membership: {
        tenantRole: 'platform_owner',
        companyRole: 'platform_owner',
      },
    };
  }

  private async findOrCreateTenant(
    input: PlatformOwnerProvisioningInput,
    created: { tenant: boolean },
  ) {
    const existing = await this.dependencies.repository.findTenantBySlug(input.tenantSlug);
    if (existing) {
      return existing;
    }

    created.tenant = true;
    if (input.dryRun) {
      return {
        id: 'dry-run-tenant',
        slug: input.tenantSlug,
        name: input.tenantName,
        status: 'active' as const,
      };
    }

    return this.dependencies.repository.createTenant({
      slug: input.tenantSlug,
      name: input.tenantName,
    });
  }

  private async findOrCreateCompany(
    input: PlatformOwnerProvisioningInput,
    tenantId: string,
    created: { company: boolean },
  ) {
    const existing = await this.dependencies.repository.findCompanyBySlug({
      tenantId,
      slug: input.companySlug,
    });
    if (existing) {
      return existing;
    }

    created.company = true;
    if (input.dryRun) {
      return {
        id: 'dry-run-company',
        tenantId,
        slug: input.companySlug,
        name: input.companyName,
        status: 'active' as const,
      };
    }

    return this.dependencies.repository.createCompany({
      tenantId,
      slug: input.companySlug,
      name: input.companyName,
    });
  }

  private async findOrCreateUser(
    input: PlatformOwnerProvisioningInput,
    created: { user: boolean },
  ) {
    const existing = await this.dependencies.repository.findUserByEmail(input.email);
    if (existing) {
      return existing;
    }

    created.user = true;
    if (input.dryRun) {
      return {
        id: 'dry-run-user',
        email: input.email,
        name: input.name,
        status: 'active' as const,
      };
    }

    return this.dependencies.repository.createUser({
      email: input.email,
      name: input.name,
    });
  }

  private async findOrCreateCredential(
    input: PlatformOwnerProvisioningInput,
    userId: string,
    created: { credential: boolean },
  ): Promise<void> {
    const existing = await this.dependencies.credentials.getByUserId(userId);
    if (existing) {
      return;
    }

    created.credential = true;
    if (input.dryRun) {
      return;
    }

    const passwordHash = await this.dependencies.passwordVerifier.hashPassword(input.password);
    await this.dependencies.credentials.savePasswordHash({
      userId,
      passwordHash,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
    });
  }

  private async findOrCreateTenantMembership(
    input: PlatformOwnerProvisioningInput,
    tenantId: string,
    userId: string,
    created: { tenantMembership: boolean },
  ): Promise<void> {
    const existing = await this.dependencies.repository.findTenantMembership({ tenantId, userId });
    if (existing) {
      return;
    }

    created.tenantMembership = true;
    if (input.dryRun) {
      return;
    }

    await this.dependencies.repository.createTenantMembership({ tenantId, userId });
  }

  private async findOrCreateCompanyMembership(
    input: PlatformOwnerProvisioningInput,
    tenantId: string,
    companyId: string,
    userId: string,
    created: { companyMembership: boolean },
  ): Promise<void> {
    const existing = await this.dependencies.repository.findCompanyMembership({ tenantId, companyId, userId });
    if (existing) {
      return;
    }

    created.companyMembership = true;
    if (input.dryRun) {
      return;
    }

    await this.dependencies.repository.createCompanyMembership({ tenantId, companyId, userId });
  }
}

function failure(
  code: PlatformOwnerCreateFailure['code'],
  message: string,
): PlatformOwnerCreateFailure {
  return {
    success: false,
    code,
    message,
  };
}
