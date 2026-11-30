import { describe, expect, it } from 'vitest';

import {
  CompaniesService,
  CompanyPolicy,
  InMemoryCompanyRepository,
  ValidateCompanyAccessUseCase,
} from '../api/src/companies/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  MembershipRepositoryFactory,
  MembershipService,
} from '../api/src/membership/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';
import { validEnv } from './helpers/env.js';

import type { Company, CompanyAccessOperation } from '../api/src/companies/index.js';
import type {
  CompanyMembership,
  MembershipContext,
  MembershipRole,
  TenantMembership,
} from '../api/src/membership/index.js';
import type { TenantContext } from '../api/src/tenant/index.js';

const now = '2026-07-02T00:00:00.000Z';

const companies: Company[] = [
  {
    id: 'company-1',
    tenantId: 'tenant-1',
    slug: 'matriz',
    name: 'DZ23 Matriz',
    status: 'active',
    type: 'services',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'company-inactive',
    tenantId: 'tenant-1',
    slug: 'inactive',
    name: 'DZ23 Inativa',
    status: 'inactive',
    type: 'services',
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'company-other',
    tenantId: 'tenant-2',
    slug: 'other',
    name: 'Outro Tenant',
    status: 'active',
    type: 'commerce',
    createdAt: now,
    updatedAt: now,
  },
];

function tenantContext(options: {
  tenantId?: string;
  companyId?: string;
  role?: MembershipRole;
  systemOperation?: boolean;
  allowSystemOperation?: boolean;
} = {}): TenantContext {
  return createTenantContext({
    identity: {
      tenantId: options.tenantId ?? 'tenant-1',
      ...(options.companyId ? { companyId: options.companyId } : {}),
      actorId: 'actor-1',
      actorRole: 'manager',
    },
    scope: options.companyId ? 'company' : 'tenant',
    source: 'request_context',
    systemOperation: options.systemOperation ?? false,
    policy: {
      allowedCompanyIds: ['company-1', 'company-inactive'],
      allowSystemOperation: options.allowSystemOperation ?? false,
    },
  });
}

function membershipContext(role: MembershipRole, companyId = 'company-1'): MembershipContext {
  const tenantMembership: TenantMembership = {
    tenantId: 'tenant-1',
    actorId: 'actor-1',
    role,
    status: 'active',
  };
  const companyMembership: CompanyMembership = {
    tenantId: 'tenant-1',
    companyId,
    actorId: 'actor-1',
    role,
    status: 'active',
  };

  return {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    companyId,
    tenantMembership,
    companyMembership,
    tenantRole: role,
    companyRole: role,
    status: 'active',
    allowedCompanyIds: [companyId],
    roles: [role],
  };
}

function service(membership?: MembershipService): CompaniesService {
  return new CompaniesService(new InMemoryCompanyRepository({ companies }), new CompanyPolicy(), membership);
}

function membershipService(role: MembershipRole): MembershipService {
  const tenantMemberships: TenantMembership[] = [
    {
      tenantId: 'tenant-1',
      actorId: 'actor-1',
      role,
      status: 'active',
    },
  ];
  const companyMemberships: CompanyMembership[] = [
    {
      tenantId: 'tenant-1',
      companyId: 'company-1',
      actorId: 'actor-1',
      role,
      status: 'active',
    },
  ];
  const config = ConfigService.fromEnv(validEnv());
  const database = new DatabaseService(config);

  return new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: { tenantMemberships, companyMemberships },
  }));
}

async function validate(
  role: MembershipRole,
  operation: CompanyAccessOperation = 'active_context',
  companyId = 'company-1',
) {
  return service().validateCompanyAccess(tenantContext(), {
    companyId,
    membershipContext: membershipContext(role, companyId),
    operation,
  });
}

describe('Companies Engine', () => {
  it('resolves a valid company by id and slug', async () => {
    const companiesService = service();

    await expect(companiesService.getCompanyById(tenantContext(), 'company-1')).resolves.toMatchObject({
      id: 'company-1',
      tenantId: 'tenant-1',
      status: 'active',
    });
    await expect(companiesService.getCompanyBySlug(tenantContext(), 'matriz')).resolves.toMatchObject({
      id: 'company-1',
    });
  });

  it('returns not found for missing company during access validation', async () => {
    await expect(service().validateCompanyAccess(tenantContext(), {
      companyId: 'missing-company',
      membershipContext: membershipContext('manager'),
    })).resolves.toMatchObject({
      valid: false,
      code: 'COMPANY_NOT_FOUND',
    });
  });

  it('blocks company outside tenant', async () => {
    await expect(service().getCompanyById(tenantContext(), 'company-other')).rejects.toMatchObject({
      code: 'TENANT_CROSS_ACCESS_DENIED',
    });
  });

  it('blocks inactive company as active context', async () => {
    const result = await service().validateCompanyAccess(tenantContext(), {
      companyId: 'company-inactive',
      membershipContext: membershipContext('manager', 'company-inactive'),
      operation: 'active_context',
    });

    expect(result).toMatchObject({
      valid: false,
      code: 'COMPANY_INACTIVE',
    });
  });

  it('blocks user without membership', async () => {
    await expect(service().validateCompanyAccess(tenantContext(), {
      companyId: 'company-1',
    })).resolves.toMatchObject({
      valid: false,
      code: 'COMPANY_MEMBERSHIP_REQUIRED',
    });
  });

  it('allows tenant_owner to use company context', async () => {
    await expect(validate('tenant_owner')).resolves.toMatchObject({
      valid: true,
      context: {
        tenantId: 'tenant-1',
        companyId: 'company-1',
      },
    });
  });

  it('allows company_admin resolved through MembershipService', async () => {
    const companiesService = service(membershipService('company_admin'));
    const result = await companiesService.validateCompanyAccess(tenantContext(), {
      companyId: 'company-1',
      actorId: 'actor-1',
      operation: 'active_context',
    });

    expect(result).toMatchObject({
      valid: true,
      context: {
        membershipContext: {
          companyRole: 'company_admin',
        },
      },
    });
  });

  it('allows viewer only for read operations', async () => {
    await expect(validate('viewer', 'read')).resolves.toMatchObject({ valid: true });
    await expect(validate('viewer', 'write')).resolves.toMatchObject({
      valid: false,
      code: 'COMPANY_ACCESS_DENIED',
    });
  });

  it('blocks platform_owner without explicit tenant', () => {
    const policy = new CompanyPolicy();
    const result = policy.validateAccess({
      tenantContext: tenantContext({ tenantId: '' }),
      company: companies[0],
      membershipContext: membershipContext('platform_owner'),
      operation: 'read',
    });

    expect(result).toMatchObject({
      valid: false,
      code: 'COMPANY_PLATFORM_TENANT_REQUIRED',
    });
  });

  it('blocks system role without explicit system operation flag', async () => {
    await expect(service().validateCompanyAccess(tenantContext(), {
      companyId: 'company-1',
      membershipContext: membershipContext('system'),
      operation: 'read',
    })).resolves.toMatchObject({
      valid: false,
      code: 'COMPANY_SYSTEM_OPERATION_REQUIRED',
    });
  });

  it('allows system role with explicit system operation flag', async () => {
    await expect(service().validateCompanyAccess(tenantContext({
      systemOperation: true,
      allowSystemOperation: true,
    }), {
      companyId: 'company-1',
      membershipContext: membershipContext('system'),
      operation: 'read',
    })).resolves.toMatchObject({ valid: true });
  });

  it('wraps validation in a use case without adding CRUD behavior', async () => {
    const useCase = new ValidateCompanyAccessUseCase(service());
    const result = await useCase.execute(tenantContext(), {
      companyId: 'company-1',
      membershipContext: membershipContext('manager'),
    });

    expect(result).toMatchObject({ valid: true });
  });
});
