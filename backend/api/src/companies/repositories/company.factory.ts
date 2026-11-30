import { DrizzleCompanyPersistenceClient } from './company.database-client.js';
import {
  CompaniesUnavailableError,
  DrizzleCompanyRepository,
} from './company.persistence.js';
import { InMemoryCompanyRepository } from './in-memory-company.repository.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { CompanyRepository } from './company.repository.js';
import type { InMemoryCompanyRepositoryData } from './in-memory-company.repository.js';
import type { CompanyPersistenceClient } from './company.persistence.js';

export type CompanyHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  error?: 'COMPANIES_UNAVAILABLE';
};

export type CompanyRepositoryFactoryResult = {
  repository: CompanyRepository;
  health: CompanyHealthStatus;
};

export type CompanyRepositoryFactoryOptions = {
  persistenceClient?: CompanyPersistenceClient;
  fallbackData?: InMemoryCompanyRepositoryData;
  fallbackRepository?: CompanyRepository;
};

export class CompanyRepositoryFactory {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: CompanyRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<CompanyRepositoryFactoryResult> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleCompanyRepository(
          this.options.persistenceClient ?? new DrizzleCompanyPersistenceClient(this.database),
        ),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryCompanyRepository(this.options.fallbackData),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableCompanyRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'COMPANIES_UNAVAILABLE'),
    };
  }

  async health(): Promise<CompanyHealthStatus> {
    const databaseStatus = await this.databaseStatus();

    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'COMPANIES_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: CompanyHealthStatus['status'],
    repository: CompanyHealthStatus['repository'],
    databaseStatus: CompanyHealthStatus['databaseStatus'],
    error?: CompanyHealthStatus['error'],
  ): CompanyHealthStatus {
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      ...(error ? { error } : {}),
    };
  }
}

class UnavailableCompanyRepository implements CompanyRepository {
  async getCompanyById(): Promise<never> {
    throw new CompaniesUnavailableError();
  }

  async getCompanyBySlug(): Promise<never> {
    throw new CompaniesUnavailableError();
  }

  async listCompaniesForTenant(): Promise<never> {
    throw new CompaniesUnavailableError();
  }

  async updateCompanyProfile(): Promise<never> {
    throw new CompaniesUnavailableError();
  }
}
