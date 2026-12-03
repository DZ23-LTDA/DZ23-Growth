import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { z } from 'zod';

import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { openFinanceWebhookPathToken, webhookPathTokenMatches } from '../banking/connections/index.js';
import { BankingProviderError } from '../banking/open-finance/index.js';
import { successResponse } from '../core/responses.js';
import { DrizzleWebhookEventsRepository } from '../integrations/webhook-events/index.js';
import { bankConnectionsRuntime, exposeBankingErrors } from './banking-connections.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { WebhookEventsRepository } from '../integrations/webhook-events/index.js';
import type { BankingConnectionsPluginDependencies } from './banking-connections.js';

/**
 * F3-D3: aviso do agregador de Open Finance.
 *   POST /api/webhooks/open-finance/:token   público, corpo bruto até 256 KB, 120/min
 *
 *  1. Provedor não configurado → 503 BANKING_NOT_CONFIGURED (nada gravado).
 *  2. TOKEN SECRETO NO CAMINHO (derivado de OPEN_FINANCE_WEBHOOK_SECRET; comparação em tempo
 *     constante): errado → 404 sem gravar nada. A Polp não assina o aviso (Ruling D2/K1), então o
 *     token é a prova de origem; o simulador assina também (HMAC + carimbo de 5 min).
 *  3. `verifyWebhook` (assinatura/formato): inválido → 400 BANKING_WEBHOOK_SIGNATURE_INVALID, sem
 *     detalhe e sem gravar nada.
 *  4. Evento gravado ANTES de saber a empresa (`record`, função SECURITY DEFINER); repetido (mesmo
 *     provedor + id) → 200 `{ duplicate: true }` sem efeito. A Polp não manda id: o id é o HKDF do sha256
 *     do corpo (mesmo corpo = mesmo evento).
 *  5. O aviso é SÓ GATILHO: nada do corpo vira dado. Acha a conexão pelo item (ou pela conta ligada, no
 *     aviso da Polp que traz só a conta), pede a sincronização (a rotina faz a consulta AUTENTICADA ao
 *     provedor) ou guarda o aviso de consentimento vencendo; audita como sistema e fecha o evento na
 *     MESMA transação. Sem conexão → `ignorado`. Falha → `falhou` e 500 (o provedor tenta de novo e a
 *     retentativa com o mesmo corpo é aceita).
 */
const MAX_BODY_BYTES = 256 * 1024;
const paramsSchema = z.object({ token: z.string().max(200) }).strict();
const WEBHOOK_PROVIDER_PREFIX = 'open_finance_';

class WebhookRejected extends Error {
  readonly expose = true;

  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
    this.name = 'WebhookRejected';
  }
}

async function collectPayload(payload: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new WebhookRejected(413, 'WEBHOOK_PAYLOAD_TOO_LARGE', 'Aviso maior que 256 KB.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function headerRecord(request: FastifyRequest): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return headers;
}

export type OpenFinanceWebhookDependencies = BankingConnectionsPluginDependencies & { webhookEvents?: WebhookEventsRepository };

export async function registerOpenFinanceWebhookRoutes(app: FastifyInstance, dependencies: OpenFinanceWebhookDependencies = {}): Promise<void> {
  const { service, provider, webhookSecret } = bankConnectionsRuntime(app, dependencies);
  const events: WebhookEventsRepository = dependencies.webhookEvents ?? new DrizzleWebhookEventsRepository(app.database);
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);
  const errorSchema = { type: 'object', additionalProperties: true } as const;

  await app.register(async (scoped) => {
    // Corpo cru (com teto) só neste contexto: a assinatura é sobre os bytes recebidos.
    scoped.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES }, (_request, body, done) => done(null, body));
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES }, (_request, body, done) => done(null, body));

    scoped.post('/api/webhooks/open-finance/:token', {
      schema: {
        tags: ['webhooks'],
        summary: 'Aviso do agregador de Open Finance (token secreto no caminho; só agenda a consulta autenticada)',
        description: 'Público. Corpo bruto até 256 KB. Token errado → 404; assinatura/formato inválido → 400 sem detalhe e sem gravar; evento repetido → 200 { duplicate: true } sem efeito.',
        params: { type: 'object', properties: { token: { type: 'string' } } },
        response: { 200: errorSchema, 400: errorSchema, 404: errorSchema, 413: errorSchema, 500: errorSchema, 503: errorSchema },
      },
      bodyLimit: MAX_BODY_BYTES,
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
      preParsing: async (request, _reply, payload) => {
        const rawBody = await collectPayload(payload);
        (request as FastifyRequest & { rawBody?: Buffer }).rawBody = rawBody;
        return Readable.from(rawBody);
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const current = provider();
      const secret = webhookSecret();
      if (!current || !secret) return exposeBankingErrors(() => Promise.reject(new BankingProviderError('BANKING_NOT_CONFIGURED')));
      const { token } = paramsSchema.parse(request.params);
      if (!webhookPathTokenMatches(token, openFinanceWebhookPathToken(secret))) {
        throw new WebhookRejected(404, 'ROUTE_NOT_FOUND', 'Route not found.');
      }
      const rawBody = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
      let event;
      try {
        event = current.verifyWebhook(rawBody, headerRecord(request));
      } catch (error) {
        if (error instanceof BankingProviderError && error.code === 'BANKING_WEBHOOK_SIGNATURE_INVALID') {
          throw new WebhookRejected(400, 'BANKING_WEBHOOK_SIGNATURE_INVALID', 'Aviso recusado.');
        }
        throw error;
      }
      const providerKey = `${WEBHOOK_PROVIDER_PREFIX}${current.id}`;
      const sha = createHash('sha256').update(rawBody).digest('hex');
      const recorded = await events.record(providerKey, event.eventId, sha);
      if (!recorded.inserted) return successResponse({ received: true, duplicate: true }, request.id);
      try {
        const result = await service.processWebhook(current.id, event, {
          audit: async (auditEvent, tx) => {
            const target = sink();
            if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
            await recordAuditMaybeInForeignTransaction(target, request, auditEvent, tx as Parameters<typeof recordAuditMaybeInForeignTransaction>[3]);
          },
          finish: (tx, scope) => events.finishInTransaction(tx, providerKey, event.eventId, 'processado', undefined, scope),
        });
        if (result.targets === 0) await events.finish(providerKey, event.eventId, 'ignorado', 'BANK_CONNECTION_UNKNOWN');
        else if (result.targets > 1) await events.finish(providerKey, event.eventId, 'processado');
        return successResponse({ received: true, duplicate: false, connections: result.targets }, request.id);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        await events.finish(providerKey, event.eventId, 'falhou', typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'WEBHOOK_PROCESSING_FAILED').catch(() => undefined);
        throw error;
      }
    });
  });
}
