import type {
  SofiaForgetAuditHealthStatus,
  SofiaForgetAuditRepositoryFactory,
} from './sofia-forget-audit.factory.js';
import type { SofiaForgetAuditRepository } from './sofia-forget.types.js';

export class SofiaForgetAuditService {
  constructor(private readonly factory: SofiaForgetAuditRepositoryFactory) {}

  async getRepository(): Promise<SofiaForgetAuditRepository> {
    return (await this.factory.create()).repository;
  }

  async health(): Promise<SofiaForgetAuditHealthStatus> {
    return (await this.factory.create()).health;
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
