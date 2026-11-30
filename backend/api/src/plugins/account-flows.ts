import type { AccountFlowService } from '../auth/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    accountFlows: AccountFlowService;
  }
}

export async function registerAccountFlowsPlugin(
  app: FastifyInstance,
  accountFlows: AccountFlowService,
): Promise<void> {
  app.decorate('accountFlows', accountFlows);
}
