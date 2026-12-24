import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import {
  CnpjLookupCache,
  CnpjUserRateLimiter,
  invalidCnpjError,
  lookupCnpj,
  rateLimitedError,
} from '../public-lookups/cnpj.lookup.js';
import { isLoopbackUrl } from '../config/env.js';
import { requireAuthentication } from '../security/index.js';
import { documentParams } from './openapi-request-body.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

// A validação de verdade (dígitos verificadores, alfanumérico) é a de `normalizeCnpj`; aqui só o tamanho.
const paramsSchema = z.object({ cnpj: z.string().trim().min(1).max(32) });

export interface PublicLookupsCnpjDependencies {
  /** Só para testes: o `fetch` do provedor. Em produção sai por `fetchPinnedPublicUrl`. */
  fetch?: typeof fetch;
  cache?: CnpjLookupCache;
  rateLimiter?: CnpjUserRateLimiter;
}

/**
 * `GET /api/lookups/cnpj/:cnpj` (F1-A3): consulta de CNPJ pelo backend, autenticada,
 * 10 chamadas por minuto por usuário, com cache em memória das respostas 200.
 */
export async function registerPublicLookupsCnpjRoutes(
  app: FastifyInstance,
  config: ConfigService,
  dependencies: PublicLookupsCnpjDependencies = {},
): Promise<void> {
  const cache = dependencies.cache ?? new CnpjLookupCache();
  const rateLimiter = dependencies.rateLimiter ?? new CnpjUserRateLimiter();
  const baseUrl = config.env.CNPJ_LOOKUP_BASE_URL;
  // F1-J2: stub local de CNPJ (teste ponta a ponta). Só fora de produção, só loopback e ainda em
  // https (o env recusa o resto ao carregar; a condição repete aqui para falhar fechada). Fora disso
  // a consulta sai por `fetchPinnedPublicUrl`, que recusa endereço não público.
  const loopbackFetch = config.env.CNPJ_LOOKUP_ALLOW_LOOPBACK
    && config.env.NODE_ENV !== 'production'
    && isLoopbackUrl(baseUrl)
    && new URL(baseUrl).protocol === 'https:'
    ? (input: string | URL | Request, init?: RequestInit) => fetch(input, init)
    : undefined;
  const providerFetch = dependencies.fetch ?? loopbackFetch;

  app.get('/api/lookups/cnpj/:cnpj', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Consulta CNPJ na base pública e sugere o ramo pelo CNAE',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['cnpj'],
        properties: { cnpj: { type: 'string', minLength: 1, maxLength: 32 } },
      }, ...documentParams(paramsSchema),
    },
  }, async (request) => {
    const actor = requireAuthentication(request);
    if (!rateLimiter.consume(actor.id)) throw rateLimitedError(rateLimiter.retryAfterSeconds(actor.id));
    const parsed = paramsSchema.safeParse(request.params);
    if (!parsed.success) throw invalidCnpjError();
    const result = await lookupCnpj(parsed.data.cnpj, {
      baseUrl,
      cache,
      ...(providerFetch ? { fetch: providerFetch } : {}),
    });
    return successResponse(result, request.id);
  });
}
