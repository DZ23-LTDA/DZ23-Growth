import { successResponse } from '../core/responses.js';
import {
  CepLookupCache,
  cepRateLimitedError,
  lookupCep,
} from '../public-lookups/cep.lookup.js';
import { CnpjUserRateLimiter } from '../public-lookups/cnpj.lookup.js';
import {
  HolidaysLookupCache,
  HolidaysLookupError,
  lookupHolidays,
} from '../public-lookups/holidays.lookup.js';
import { requireAuthentication } from '../security/index.js';

import type { FastifyInstance } from 'fastify';

const RATE_LIMIT_PER_MINUTE = 30;

export interface PublicLookupsHolidaysCepDependencies {
  /** Só para testes: o `fetch` do provedor. Em produção sai por `fetchPinnedPublicUrl`. */
  fetch?: typeof fetch;
  holidaysCache?: HolidaysLookupCache;
  cepCache?: CepLookupCache;
  rateLimiter?: CnpjUserRateLimiter;
}

/**
 * F1-FIX6 item 1: feriados e CEP consultados pelo backend (o navegador não fala mais com provedor
 * público). Autenticadas, 30 consultas por minuto por usuário (somando as duas), cache em memória.
 *   - `GET /api/lookups/holidays/:year` — feriados nacionais do ano (BrasilAPI), cache por ano;
 *   - `GET /api/lookups/cep/:cep` — endereço do CEP (ViaCEP, depois BrasilAPI), cache por CEP.
 */
export async function registerPublicLookupsHolidaysCepRoutes(
  app: FastifyInstance,
  dependencies: PublicLookupsHolidaysCepDependencies = {},
): Promise<void> {
  const holidaysCache = dependencies.holidaysCache ?? new HolidaysLookupCache();
  const cepCache = dependencies.cepCache ?? new CepLookupCache();
  const rateLimiter = dependencies.rateLimiter ?? new CnpjUserRateLimiter({ max: RATE_LIMIT_PER_MINUTE });
  const fetchOverride = dependencies.fetch ? { fetch: dependencies.fetch } : {};

  app.get('/api/lookups/holidays/:year', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Feriados nacionais do ano, consultados pelo servidor',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['year'],
        properties: { year: { type: 'string', minLength: 1, maxLength: 8 } },
      },
    },
  }, async (request) => {
    const actor = requireAuthentication(request);
    if (!rateLimiter.consume(actor.id)) {
      throw new HolidaysLookupRateLimitedError(rateLimiter.retryAfterSeconds(actor.id));
    }
    const { year } = request.params as { year: string };
    const result = await lookupHolidays(year, { cache: holidaysCache, ...fetchOverride });
    return successResponse(result, request.id);
  });

  app.get('/api/lookups/cep/:cep', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Endereço do CEP, consultado pelo servidor',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['cep'],
        properties: { cep: { type: 'string', minLength: 1, maxLength: 16 } },
      },
    },
  }, async (request) => {
    const actor = requireAuthentication(request);
    if (!rateLimiter.consume(actor.id)) throw cepRateLimitedError(rateLimiter.retryAfterSeconds(actor.id));
    const { cep } = request.params as { cep: string };
    const result = await lookupCep(cep, { cache: cepCache, ...fetchOverride });
    return successResponse(result, request.id);
  });
}

class HolidaysLookupRateLimitedError extends HolidaysLookupError {
  readonly responseHeaders: Record<string, string>;

  constructor(retryAfterSeconds: number) {
    super('HOLIDAYS_RATE_LIMITED', 'Muitas consultas de feriados em pouco tempo. Aguarde um minuto.', 429);
    this.responseHeaders = { 'retry-after': String(retryAfterSeconds) };
  }
}
