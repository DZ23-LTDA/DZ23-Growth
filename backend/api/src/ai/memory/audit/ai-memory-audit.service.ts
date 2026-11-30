import type {
  AiMemoryAuditHealthStatus,
  AiMemoryAuditRepositoryFactory,
} from './ai-memory-audit.factory.js';
import type { AiMemoryAuditRepository } from './ai-memory-audit.types.js';

export class AiMemoryAuditService {
  constructor(private readonly factory: AiMemoryAuditRepositoryFactory) {}

  async getRepository(): Promise<AiMemoryAuditRepository> {
    return (await this.factory.create()).repository;
  }

  async health(): Promise<AiMemoryAuditHealthStatus> {
    return (await this.factory.create()).health;
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
