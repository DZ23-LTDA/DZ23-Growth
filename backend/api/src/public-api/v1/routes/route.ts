/** F7-C2: uma rota da v1 em execução. Cada arquivo desta pasta declara as suas e diz qual manipulador da TELA atende cada uma. */
import { AccessDeniedError } from '../../../access-control/require-access.js';
import { PublicApiError } from '../errors.js';

import type { FastifyRequest } from 'fastify';
import type { ScreenGuard, ScreenHandlers } from '../screen-handlers.js';
import type { PublicApiRouteSpec } from '../spec.js';

export interface V1Call {
  request: FastifyRequest;
  /** Consulta conferida, com os nomes públicos e sem `limit` e `cursor`. */
  query: Record<string, unknown>;
  page: { page: number; limit: number };
  /** Só nas escritas: corpo conferido e chave de idempotência do serviço. */
  body: Record<string, unknown>;
  serviceKey: string;
}

export interface V1Route {
  spec: PublicApiRouteSpec;
  /** Barreira da tela, antes de ler o corpo. */
  guard?: ScreenGuard;
  /** `pagina`: `{ items, total }`; `lista`: a lista; `registro`: o objeto. Já com os nomes da tela. */
  read: (call: V1Call) => Promise<unknown>;
  /** Grava e devolve o id; a resposta é sempre lida de novo por `read`. */
  write?: (call: V1Call) => Promise<string>;
}

export type V1Routes = (screens: ScreenHandlers) => V1Route[];

/** Chama o manipulador da tela com a consulta, o caminho e o corpo que ela espera. */
export async function onScreen<T>(request: FastifyRequest, input: { query?: Record<string, unknown>; params?: Record<string, unknown>; body?: unknown }, handler: (request: FastifyRequest) => Promise<{ data: T }>): Promise<T> {
  request.query = input.query ?? {};
  request.params = input.params ?? {};
  request.body = input.body;
  return (await handler(request)).data;
}

/** Um registro que a pessoa não vê responde como o que não existe. */
export async function asMissing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AccessDeniedError) throw new PublicApiError('PUBLIC_API_NOT_FOUND', { cause: error });
    throw error;
  }
}

export const idOf = (request: FastifyRequest): string => {
  const { id } = request.params as { id?: unknown };
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id)) throw new PublicApiError('PUBLIC_API_NOT_FOUND');
  return id;
};

/** Tela que pagina por `page` e `pageSize`. */
export const paged = ({ page, limit }: V1Call['page']): { page: string; pageSize: string } => ({ page: String(page), pageSize: String(limit) });
