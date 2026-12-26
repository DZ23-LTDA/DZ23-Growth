import { JwtTokenIssuer } from '../auth/index.js';
import { sofiaForgetExecutor } from '../composition/index.js';
import { requireInternalNetwork, requireInternalService } from '../security/index.js';
import { createJwtAuthConfig } from '../security/index.js';
import {
  handleInternalAuthRefresh,
  handleInternalCompanyContext,
  handleInternalAiMemoryIndex,
  handleInternalAiMemorySearch,
  handleInternalUserMeContext,
  handleInternalSofiaForget,
  handleInternalSofiaLog,
  handleInternalSofiaQueue,
  handleInternalSofiaRoute,
  handleInternalStorageUpload,
} from '../routes/internal/index.js';

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import { createEmbeddingProvider } from '../ai/sofia/enterprise/sofia-enterprise.factory.js';

async function requireInternalServicePreHandler(request: FastifyRequest): Promise<void> {
  requireInternalService(request);
}

async function requireInternalNetworkPreHandler(request: FastifyRequest): Promise<void> {
  requireInternalNetwork(request);
}

export function shouldRegisterInternalRoutes(config: ConfigService): boolean {
  const env = config.env;

  if (env.NODE_ENV === 'production') {
    return false;
  }

  return env.INTERNAL_ROUTES_ENABLED && env.INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS.includes(env.NODE_ENV);
}

export function shouldRegisterSofiaInternalRoutes(config: ConfigService): boolean {
  const env = config.env;

  if (!env.INTERNAL_ROUTES_ENABLED || !env.INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS.includes(env.NODE_ENV)) {
    return false;
  }

  if (env.NODE_ENV !== 'production') {
    return true;
  }

  return env.INTERNAL_ROUTES_ALLOWED_IPS.length > 0 || env.INTERNAL_ROUTES_ALLOWED_CIDRS.length > 0;
}

export async function registerInternalRoutesPlugin(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const registerGeneralInternalRoutes = shouldRegisterInternalRoutes(config);
  const registerSofiaInternalRoutes = shouldRegisterSofiaInternalRoutes(config);

  if (!registerGeneralInternalRoutes && !registerSofiaInternalRoutes) {
    return;
  }

  if (registerGeneralInternalRoutes) {
    const storageAuditRepository = await app.storageAudit.getRepository();
    const aiMemoryAuditRepository = await app.aiMemoryAudit.getRepository();
    const sofiaForgetAuditRepository = await app.sofiaForgetAudit.getRepository();
    const sofiaForgetIdempotencyRepository = await app.sofiaForgetIdempotency.getRepository();
    // A mesma decisão que a Sofia usa, não uma cópia. Aqui havia
    // `new FakeEmbeddingProvider(...)` sem guarda de ambiente: em produção
    // essas duas rotas geravam vetor pela soma dos códigos dos caracteres, e
    // gravavam isso no mesmo Qdrant que a Sofia lê com vetor de verdade.
    const embeddings = createEmbeddingProvider(app);
    const tokenIssuer = new JwtTokenIssuer(createJwtAuthConfig(config));

    app.post('/api/internal/auth/refresh', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalAuthRefresh(request, {
      sessions: app.sessions,
      tokenIssuer,
    }));

    app.post('/api/internal/storage/upload', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalStorageUpload(request, {
      useCaseDependencies: {
        storage: app.storage,
        auditRepository: storageAuditRepository,
      },
      loadUploadBuffer: async (objectBodyRef) => Buffer.from(objectBodyRef),
    }));

    // Sem provedor de embedding, estas duas rotas não são registradas. Um 404
    // é honesto: a capacidade não está configurada. Registrá-las e gravar vetor
    // sem significado seria pior, porque a busca continuaria "funcionando" e
    // devolvendo qualquer coisa.
    if (embeddings) {
    app.post('/api/internal/ai-memory/index', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalAiMemoryIndex(request, {
      useCaseDependencies: {
        memory: app.aiMemory,
        embeddings,
        auditRepository: aiMemoryAuditRepository,
      },
    }));

    app.post('/api/internal/ai-memory/search', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalAiMemorySearch(request, {
      useCaseDependencies: {
        memory: app.aiMemory,
        embeddings,
        auditRepository: aiMemoryAuditRepository,
      },
    }));
    }


    app.get('/api/internal/companies/:companyId/context', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalCompanyContext(request, {
      companies: app.companies,
    }));

    app.get('/api/internal/users/me/context', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalUserMeContext(request));

    app.post('/api/internal/sofia/forget', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalSofiaForget(request, {
      useCaseDependencies: {
        auditRepository: sofiaForgetAuditRepository,
        idempotencyRepository: sofiaForgetIdempotencyRepository,
        executor: sofiaForgetExecutor(app),
      },
    }));
  }

  if (registerSofiaInternalRoutes) {
    app.post('/api/internal/sofia/route', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalSofiaRoute(request, {
      sofiaOrchestrator: app.sofiaOrchestrator,
    }));

    app.post('/api/internal/sofia/log', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalSofiaLog(request, {
      sofiaOrchestrator: app.sofiaOrchestrator,
    }));

    app.post('/api/internal/sofia/queue', { preHandler: [requireInternalNetworkPreHandler, requireInternalServicePreHandler] }, async (request) => handleInternalSofiaQueue(request, {
      sofiaOrchestrator: app.sofiaOrchestrator,
    }));
  }
}
