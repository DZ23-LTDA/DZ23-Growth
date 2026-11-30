import type { BillingService } from '../billing/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    billing: BillingService;
  }
}

export async function registerBillingPlugin(
  app: FastifyInstance,
  billing: BillingService,
): Promise<void> {
  app.decorate('billing', billing);
}
