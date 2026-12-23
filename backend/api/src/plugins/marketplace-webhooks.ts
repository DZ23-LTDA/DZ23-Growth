/**
 * F7-B4 (decisão 13; R-F7-11 e R-F7-29): aviso das lojas.
 *
 *   POST /api/webhooks/marketplaces/:storeId     público, corpo cru até 256 KB, 600 por minuto por loja
 *
 * Confere a autenticidade no corpo cru pelo que a loja declara (assinatura ou segredo fixo, em tempo constante), grava o sinal e responde.
 * Nada do corpo além do identificador do pedido passa adiante: o dado vem da consulta autenticada. Assinatura errada ou aviso de outra loja
 * → 401, nada gravado. Loja desconhecida ou nunca ligada → 404 igual ao de rota inexistente. Loja que não assina (Tray): o sinal só pede uma
 * consulta, e há teto de pedidos desconhecidos.
 *
 * Junção: `app.ts` chama depois de `registerPaymentWebhookRoutes`.
 */
import { z } from 'zod';

import { errorResponse, successResponse } from '../core/responses.js';
import { marketplaceRuntimeFromConfig } from '../marketplaces/orders/order-sync.job.js';
import { MarketplaceError } from '../marketplaces/marketplace.port.js';
import { documentBody } from './openapi-request-body.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MarketplaceNotificationSignal, MarketplaceProvider } from '../marketplaces/marketplace.port.js';
import type { MarketplaceScope, StoreRecord } from '../marketplaces/orders/orders.repository.js';

export const MARKETPLACE_WEBHOOK_MAX_BYTES = 256 * 1024;
/** Teto por endereço de rede. Folgado: a loja avisa por todas as empresas a partir de poucos endereços; o pedido barrado volta na busca periódica. */
export const MARKETPLACE_WEBHOOK_IP_MAX_PER_MINUTE = 3_000;

export interface MarketplaceWebhookDependencies {
  /** `null` também para a loja nunca ligada. */
  storeScope(storeId: string): Promise<MarketplaceScope | null>;
  store(scope: MarketplaceScope, storeId: string): Promise<StoreRecord | null>;
  provider(store: StoreRecord): MarketplaceProvider;
  notificationSecret(scope: MarketplaceScope, store: StoreRecord): Promise<string>;
  receive(scope: MarketplaceScope, storeId: string, signal: MarketplaceNotificationSignal): Promise<unknown>;
}

const schema = {
  tags: ['webhooks'], summary: 'Aviso de pedido de uma loja (Mercado Livre, Nuvemshop, Shopify e outras)',
  description: 'Público. Só diz qual pedido consultar; valor e situação vêm da consulta autenticada. Assinatura inválida → 401 sem gravar. Loja desconhecida → 404.',
  params: { type: 'object', properties: { storeId: { type: 'string', description: 'Identificador da loja no DZ23' } } },
  // O formato é o de cada loja: a assinatura é conferida sobre os bytes recebidos.
  ...documentBody(z.looseObject({}).describe('O aviso como a loja manda (até 256 KB). A assinatura é conferida sobre os bytes recebidos.')),
} as const;

function defaults(app: FastifyInstance): MarketplaceWebhookDependencies {
  let runtime: ReturnType<typeof marketplaceRuntimeFromConfig> | undefined;
  const get = () => (runtime ??= marketplaceRuntimeFromConfig(app.database, app.config));
  return {
    storeScope: (id) => get().repository.storeScope(id),
    store: (scope, id) => get().transaction(scope, (tx) => get().repository.storeById(tx, scope, id)),
    provider: (store) => get().provider(store),
    notificationSecret: (scope, store) => get().connections.notificationSecret(scope, store),
    receive: (scope, id, signal) => get().intake.receive(scope, id, signal),
  };
}

export async function registerMarketplaceWebhookRoutes(app: FastifyInstance, dependencies?: MarketplaceWebhookDependencies): Promise<void> {
  const deps = dependencies ?? defaults(app);
  const refuse = (request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) => reply.code(status).send(errorResponse({ code, message, requestId: request.id }));

  // O limite da rota é por loja; sem este, trocar o código da loja a cada pedido abria um limite novo e uma leitura no banco.
  const ipCap = app.createRateLimit({ max: MARKETPLACE_WEBHOOK_IP_MAX_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `marketplace-webhook-ip:${request.ip}` });

  // Corpo cru só neste contexto: a assinatura é sobre os bytes recebidos.
  await app.register(async (scoped) => {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MARKETPLACE_WEBHOOK_MAX_BYTES }, (_request, body, done) => done(null, body));

    scoped.post('/api/webhooks/marketplaces/:storeId', {
      schema, bodyLimit: MARKETPLACE_WEBHOOK_MAX_BYTES,
      onRequest: async (request, reply) => {
        const limit = await ipCap(request);
        if (limit.isAllowed || !limit.isExceeded) return;
        reply.header('retry-after', limit.ttlInSeconds);
        throw Object.assign(new Error('Muitos avisos deste endereço. Espere um pouco e tente de novo.'), { statusCode: 429 });
      },
      config: { rateLimit: { max: 600, timeWindow: '1 minute', keyGenerator: (request: FastifyRequest) => `marketplace-webhook:${(request.params as { storeId?: string }).storeId ?? ''}` } },
    }, async (request, reply) => {
      const notFound = () => refuse(request, reply, 404, 'ROUTE_NOT_FOUND', 'Rota não encontrada.');
      const storeId = z.string().uuid().safeParse((request.params as { storeId?: unknown }).storeId);
      const scope = storeId.success ? await deps.storeScope(storeId.data) : null;
      const store = scope ? await deps.store(scope, storeId.data!) : null;
      if (!scope || !store) return notFound();
      let signal: MarketplaceNotificationSignal;
      try {
        signal = deps.provider(store).verifyNotification({ rawBody: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0), headers: request.headers, secret: await deps.notificationSecret(scope, store) });
      } catch (error) {
        if (!(error instanceof MarketplaceError)) throw error;
        // Falta de configuração é nossa: 503 para a loja repetir. O resto é aviso inválido.
        return error.kind === 'not_attempted' ? refuse(request, reply, 503, error.code, error.message) : refuse(request, reply, 401, 'MARKETPLACE_NOTIFICATION_INVALID', 'Aviso recusado.');
      }
      // Quem assina com a chave do aplicativo assina por todas as lojas dele: o aviso tem de ser DESTA.
      if (signal.externalStoreId !== null && store.externalStoreId !== null && signal.externalStoreId !== store.externalStoreId) return refuse(request, reply, 401, 'MARKETPLACE_NOTIFICATION_INVALID', 'Aviso recusado.');
      if (signal.resource === 'pedido') await deps.receive(scope, store.id, signal);
      return successResponse({ received: true }, request.id);
    });
  });
}
