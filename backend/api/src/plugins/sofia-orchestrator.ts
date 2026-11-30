import type { SofiaOrchestratorService } from '../ai/sofia/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    sofiaOrchestrator: SofiaOrchestratorService;
  }
}

export async function registerSofiaOrchestratorPlugin(
  app: FastifyInstance,
  sofiaOrchestrator: SofiaOrchestratorService,
): Promise<void> {
  app.decorate('sofiaOrchestrator', sofiaOrchestrator);
}
