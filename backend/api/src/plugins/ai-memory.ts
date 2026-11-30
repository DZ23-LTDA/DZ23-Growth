import type { AiMemoryAuditService, QdrantMemoryService } from '../ai/memory/index.js';
import type { SofiaForgetAuditService, SofiaForgetIdempotencyService } from '../ai/sofia/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    aiMemory: QdrantMemoryService;
    aiMemoryAudit: AiMemoryAuditService;
    sofiaForgetAudit: SofiaForgetAuditService;
    sofiaForgetIdempotency: SofiaForgetIdempotencyService;
  }
}

export async function registerAiMemoryPlugin(
  app: FastifyInstance,
  aiMemory: QdrantMemoryService,
  aiMemoryAudit: AiMemoryAuditService,
  sofiaForgetAudit: SofiaForgetAuditService,
  sofiaForgetIdempotency: SofiaForgetIdempotencyService,
): Promise<void> {
  app.decorate('aiMemory', aiMemory);
  app.decorate('aiMemoryAudit', aiMemoryAudit);
  app.decorate('sofiaForgetAudit', sofiaForgetAudit);
  app.decorate('sofiaForgetIdempotency', sofiaForgetIdempotency);
}
