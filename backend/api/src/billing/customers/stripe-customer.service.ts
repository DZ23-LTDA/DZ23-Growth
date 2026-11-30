import { randomUUID } from 'node:crypto';

import type { BillingCustomer } from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';

export class StripeCustomerService {
  constructor(private readonly repository: BillingRepository) {}

  async getOrCreateCustomer(input: {
    tenantId: string;
    companyId: string;
    email?: string;
    name?: string;
  }): Promise<BillingCustomer> {
    const existing = await this.repository.getCustomerByCompany(input.tenantId, input.companyId);
    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    return this.repository.saveCustomer({
      id: randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      ...(input.email ? { email: input.email.trim().toLowerCase() } : {}),
      ...(input.name ? { name: input.name.trim().slice(0, 160) } : {}),
      status: 'active',
      metadata: {},
      createdAt: now,
      updatedAt: now,
    });
  }
}
