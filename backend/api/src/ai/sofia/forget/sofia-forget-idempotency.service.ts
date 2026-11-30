import type {
  SofiaForgetIdempotencyHealthStatus,
  SofiaForgetIdempotencyRepositoryFactory,
} from './sofia-forget-idempotency.factory.js';
import type { SofiaForgetIdempotencyRepository } from './idempotency/index.js';

export class SofiaForgetIdempotencyService {
  constructor(private readonly factory: SofiaForgetIdempotencyRepositoryFactory) {}

  async getRepository(): Promise<SofiaForgetIdempotencyRepository> {
    return (await this.factory.create()).repository;
  }

  async health(): Promise<SofiaForgetIdempotencyHealthStatus> {
    return (await this.factory.create()).health;
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
