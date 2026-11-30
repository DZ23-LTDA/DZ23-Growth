import { DrizzleMembershipPersistenceClient } from './membership.database-client.js';
import { DrizzleMembershipRepository, MembershipUnavailableError } from './membership.persistence.js';
import { InMemoryMembershipRepository } from './in-memory-membership.repository.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { TenantContext } from '../../tenant/index.js';
import type { MembershipRepository } from './membership.repository.js';
import type { InMemoryMembershipRepositoryData } from './in-memory-membership.repository.js';
import type { MembershipPersistenceClient } from './membership.persistence.js';

export type MembershipHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'MEMBERSHIP_UNAVAILABLE';
};

export type MembershipRepositoryFactoryResult = {
  repository: MembershipRepository;
  health: MembershipHealthStatus;
};

export type MembershipRepositoryFactoryOptions = {
  persistenceClient?: MembershipPersistenceClient;
  fallbackData?: InMemoryMembershipRepositoryData;
  fallbackRepositoryFactory?: (tenantContext: TenantContext) => MembershipRepository;
};

export class MembershipRepositoryFactory {
  private databaseStatusCheck: Promise<'connected' | 'disconnected'> | undefined;

  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: MembershipRepositoryFactoryOptions = {},
  ) {}

  async create(tenantContext: TenantContext): Promise<MembershipRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleMembershipRepository(
          tenantContext,
          this.options.persistenceClient ?? new DrizzleMembershipPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepositoryFactory?.(tenantContext)
          ?? new InMemoryMembershipRepository(tenantContext, this.options.fallbackData),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableMembershipRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'MEMBERSHIP_UNAVAILABLE'),
    };
  }

  async health(): Promise<MembershipHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'MEMBERSHIP_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    if (this.databaseStatusCheck) {
      return this.databaseStatusCheck;
    }

    const check = (async (): Promise<'connected' | 'disconnected'> => {
      try {
        return (await this.database.health()).status;
      } catch {
        return 'disconnected';
      }
    })();
    this.databaseStatusCheck = check;

    try {
      return await check;
    } finally {
      if (this.databaseStatusCheck === check) {
        this.databaseStatusCheck = undefined;
      }
    }
  }

  private buildHealth(
    status: MembershipHealthStatus['status'],
    repository: MembershipHealthStatus['repository'],
    databaseStatus: MembershipHealthStatus['databaseStatus'],
    error?: MembershipHealthStatus['error'],
  ): MembershipHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableMembershipRepository implements MembershipRepository {
  async getTenantMembership(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async getCompanyMembership(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async listCompanies(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async listCompanyMembers(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async listRoles(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async listBusinessUnitIds(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async createTenantMembership(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async createCompanyMembership(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async updateTenantMembership(): Promise<never> {
    throw new MembershipUnavailableError();
  }

  async updateCompanyMembership(): Promise<never> {
    throw new MembershipUnavailableError();
  }
}
