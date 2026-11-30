import type {
  StorageAuditHealthStatus,
  StorageAuditRepositoryFactory,
} from './storage-audit.factory.js';
import type { StorageAuditRepository } from './storage-audit.types.js';

export class StorageAuditService {
  constructor(private readonly factory: StorageAuditRepositoryFactory) {}

  async getRepository(): Promise<StorageAuditRepository> {
    return (await this.factory.create()).repository;
  }

  async health(): Promise<StorageAuditHealthStatus> {
    return (await this.factory.create()).health;
  }
}
