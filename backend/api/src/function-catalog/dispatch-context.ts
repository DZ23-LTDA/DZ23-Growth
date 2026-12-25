/**
 * F7-K3 (REQ-F7-053, 059 e 074; adendo da DEC-70, §4.2; ADR-0012): a prova, em memória, de que um pedido nasceu do próprio servidor para
 * UMA função.
 *
 * O bilhete vive num `AsyncLocalStorage`: pedido que chega pela rede tem o seu próprio contexto e nunca o vê. Nada dele viaja em cabeçalho,
 * token ou campo, então não há o que forjar. Ele vale uma vez, só para o endereço exato que o servidor montou e só na rota da ficha: um
 * parâmetro que caia numa rota irmã (`/:id` com o texto `resumo`) é recusado aqui, depois de o Fastify escolher a rota.
 *
 * Quem cria: `dispatcher.ts`. Quem confere: `plugins/delegated-auth.ts`. Ninguém mais.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { runWithAuditOrigin } from '../audit-trail/audit-origin.js';
import { matchedRoutePath } from '../security/index.js';

import type { FastifyRequest } from 'fastify';
import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { MarkOrigin } from '../audit-trail/audit-origin.js';
import type { RecordGuard } from '../database/record-guard.js';

/** Só identificadores: pessoa, vínculo e perfil são lidos de novo dentro do pedido. */
export interface DispatchIdentity {
  tenantId: string;
  companyId: string;
  userId: string;
  /** A autorização do aplicativo ou a chave de API. */
  connectionId: string;
  clientId: string;
  tokenId: string;
  scopes: readonly PublicScope[];
  resource: string;
  expiresAt: Date;
}

export interface DispatchTicket {
  functionKey: string;
  method: string;
  /** O molde da rota da ficha: `/api/parties/:id`. */
  path: string;
  /** O endereço exato que o servidor montou. */
  url: string;
  address: string;
  /** A conferência da conexão, já em curso, com o nome do cliente. A rota só começa depois que ela aprova; a pessoa é lida ao mesmo tempo. */
  gate: Promise<string | undefined>;
  /** Só em ação. */
  operationId?: string | undefined;
  /** Só em ação: os registros que a pessoa conferiu (F7-FIX-K4). */
  guard?: RecordGuard | undefined;
  identity: DispatchIdentity;
}

interface Slot { readonly ticket: DispatchTicket; readonly mark: MarkOrigin; used: boolean }

const current = new AsyncLocalStorage<Slot>();

/** Roda `work` com o bilhete. Um pedido despachado não despacha outro. */
export async function withDispatchTicket<T>(ticket: DispatchTicket, work: () => Promise<T>): Promise<T> {
  if (current.getStore()) throw new Error('DISPATCH_NESTED');
  return runWithAuditOrigin(async (mark) => {
    const slot: Slot = { ticket: Object.freeze({ ...ticket, identity: Object.freeze({ ...ticket.identity }) }), mark, used: false };
    return current.run(slot, async () => {
      try {
        return await work();
      } finally {
        // Trabalho que ficou para trás herda o contexto, mas não um bilhete que ainda valha.
        slot.used = true;
      }
    });
  });
}

export type DispatchClaim = { status: 'fora' } | { status: 'recusado' } | { status: 'aceito'; ticket: DispatchTicket; /** Daqui até a rota terminar, a trilha diz que veio desta conexão. */ markOrigin(clientName: string | undefined): void };

/** `fora` = pedido comum: segue a regra de sempre. O primeiro pedido gasta o bilhete, sirva ele ou não. */
export function claimDispatch(request: Pick<FastifyRequest, 'method' | 'raw' | 'routeOptions'>): DispatchClaim {
  const slot = current.getStore();
  if (!slot || slot.used) return { status: 'fora' };
  slot.used = true;
  const { ticket } = slot;
  const same = request.method === ticket.method && request.raw.url === ticket.url && matchedRoutePath(request) === ticket.path
    && request.raw.socket.remoteAddress === ticket.address;
  if (!same) return { status: 'recusado' };
  const { functionKey, operationId = null, guard, identity: { connectionId, clientId } } = ticket;
  return { status: 'aceito', ticket, markOrigin: (clientName) => { slot.mark({ connectionId, clientName: (clientName?.trim() || clientId).slice(0, 200), functionKey, operationId }, guard); } };
}
