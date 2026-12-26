/**
 * F7-C2 (REQ-F7-034): uma linha de log por chamada da API v1: o que foi chamado, por qual credencial, de qual empresa, com que resultado.
 * Nunca o endereço completo, a consulta, o corpo, o token, a `Idempotency-Key` nem dado de pessoa. O endereço de rede fica no log geral.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DeveloperApiKeyUsageKind } from '../../developer/index.js';

/** R-F7-46: o id que o cliente manda só entra em formato fechado e em campo separado; nunca substitui o do servidor. */
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/u;

export interface PublicApiCall {
  /** `chave:<id>` ou `app:<id da autorização>`; ausente enquanto ninguém foi reconhecido. */
  credentialRef?: string;
  tenantId?: string;
  companyId?: string;
  /** Tipo de uso da chave, lido do banco nesta chamada; ausente = aplicativo autorizado, sempre assistente. */
  usageKind?: DeveloperApiKeyUsageKind;
  /** Já gastou a janela da credencial. */
  counted: boolean;
  /** Código do erro respondido. */
  errorCode?: string;
  /** Contado só neste processo, com o Redis fora. */
  degraded?: boolean;
  replayed?: boolean;
}

const calls = new WeakMap<FastifyRequest, PublicApiCall>();

export function callOf(request: FastifyRequest): PublicApiCall {
  let call = calls.get(request);
  if (!call) calls.set(request, call = { counted: false });
  return call;
}

export function logPublicApiCall(request: FastifyRequest, reply: FastifyReply): void {
  const { credentialRef, tenantId, companyId, errorCode, degraded, replayed } = callOf(request);
  const clientRequestId = request.headers['x-request-id'];
  request.log.info({
    event: 'public_api_call', version: 'v1', method: request.method, route: request.routeOptions.url ?? 'desconhecida', statusCode: reply.statusCode,
    durationMs: Math.round(reply.elapsedTime), requestId: request.id,
    ...(typeof clientRequestId === 'string' && CLIENT_REQUEST_ID.test(clientRequestId) && !clientRequestId.includes('dz23_') ? { clientRequestId } : {}),
    ...(credentialRef ? { credential: credentialRef } : {}), ...(tenantId ? { tenantId } : {}), ...(companyId ? { companyId } : {}),
    ...(errorCode ? { errorCode } : {}), ...(degraded ? { limitDegraded: true } : {}), ...(replayed ? { replayed: true } : {}),
  }, 'chamada da API v1');
}
