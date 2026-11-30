import {
  DrizzleProviderWebhookEvidenceRecorder,
  InMemoryProviderWebhookEvidenceRecorder,
} from '../security/provider-webhook-evidence/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { ProviderWebhookEvidenceRecorder } from '../security/provider-webhook-evidence/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    providerWebhookEvidence: ProviderWebhookEvidenceRecorder;
  }
}
export async function registerProviderWebhookEvidencePlugin(
  app: FastifyInstance,
  config: ConfigService,
  recorder?: ProviderWebhookEvidenceRecorder,
): Promise<void> {
  app.decorate(
    'providerWebhookEvidence',
    recorder ?? (config.get('NODE_ENV') === 'test'
      ? new InMemoryProviderWebhookEvidenceRecorder()
      : new DrizzleProviderWebhookEvidenceRecorder(app.database)),
  );
}
