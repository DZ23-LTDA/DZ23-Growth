import type { FastifyInstance } from 'fastify';
import type { OperationalOnboardingService } from '../operational-onboarding/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    operationalOnboarding: OperationalOnboardingService;
  }
}

export async function registerOperationalOnboardingPlugin(
  app: FastifyInstance,
  service: OperationalOnboardingService,
): Promise<void> {
  app.decorate('operationalOnboarding', service);
}
