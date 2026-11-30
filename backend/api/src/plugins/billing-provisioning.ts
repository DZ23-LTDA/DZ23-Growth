import type { BillingProvisioningService } from '../billing/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    billingProvisioning: BillingProvisioningService;
  }
}

export async function registerBillingProvisioningPlugin(
  app: FastifyInstance,
  billingProvisioning: BillingProvisioningService,
): Promise<void> {
  app.decorate('billingProvisioning', billingProvisioning);
}
