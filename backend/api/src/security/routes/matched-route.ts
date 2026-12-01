import type { FastifyRequest } from 'fastify';
import type { RoutePolicyMatchResult, RoutePolicyRegistry } from './protected-route-policy.types.js';

/**
 * F1-FIX8 item 1: o Fastify decodifica o caminho antes de escolher a rota, mas `request.url`
 * continua cru. `/api/%64eveloper/api-keys` cai na rota `/api/developer/api-keys` e uma guarda que
 * olhava `request.url.startsWith('/api/developer/')` era pulada. Guarda que decide por caminho
 * decide pela rota que casou: o molde registrado (`/api/developer/api-keys/:id`), igual para
 * qualquer grafia do mesmo caminho. Sem rota casada (404), não há molde.
 */
export function matchedRoutePath(request: Pick<FastifyRequest, 'routeOptions'>): string | undefined {
  const url = request.routeOptions?.url;
  return typeof url === 'string' && url.length > 0 ? url : undefined;
}

/**
 * Casa a política pela rota que casou, não pelo texto cru. Os parâmetros saem de `request.params`,
 * que o Fastify já decodificou, mapeados para os nomes do molde da política.
 */
export function matchRequestRoutePolicy(
  registry: RoutePolicyRegistry,
  request: Pick<FastifyRequest, 'routeOptions' | 'method' | 'params'>,
): RoutePolicyMatchResult {
  const routePath = matchedRoutePath(request);
  if (!routePath) return { matched: false, params: {} };
  const match = registry.match(request.method, routePath);
  if (!match.matched) return match;
  const requestParams = (request.params ?? {}) as Record<string, unknown>;
  const params: Record<string, string> = {};
  for (const [name, templateSegment] of Object.entries(match.params)) {
    // O molde da rota tem `:nome` onde a política tem `:nome` (ou outro nome): pega o valor real.
    const value = templateSegment.startsWith(':') ? requestParams[templateSegment.slice(1)] : templateSegment;
    if (typeof value === 'string') params[name] = value;
  }
  return { ...match, params };
}
