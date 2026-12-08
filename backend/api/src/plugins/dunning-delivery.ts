import { Readable } from 'node:stream';

import { z } from 'zod';

import { successResponse } from '../core/responses.js';
import { DrizzleDunningDeliveryStore, DUNNING_RECEIPT_MAX_BYTES, DunningDeliveryService, DunningReceiptError, dunningReceiptSecrets } from '../dunning/delivery-receipts.js';
import { dunningServiceFor } from './dunning.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * F3-FIX4 (E7): rota pública do aviso de entrega da régua.
 *
 *   POST /api/webhooks/dunning/:provider   zenvia | meta | resend (outro → 404); sem sessão
 *
 * Corpo BRUTO (a assinatura é sobre os bytes recebidos), até 256 KB. Assinatura/token inválido → 400 sem detalhe e
 * nada lido do banco; provedor sem segredo no ambiente → 503; aviso válido → 200 { received, updated } (só
 * contagens). O corpo (telefone, e-mail, assunto) nunca vai para log. F3-FIX5: na Meta, resposta "SAIR" à mensagem
 * da régua descadastra o cliente (o serviço da régua, `optOutByReply`); a resposta traz `optedOut`.
 *
 * Junção (`app.ts`), junto das outras rotas públicas de webhook:
 *   await registerDunningDeliveryRoutes(app);
 */
export type DunningDeliveryPluginDependencies = {
  /** Padrão: Postgres (`app.database`) e os segredos do ambiente (`app.config.env`). */
  service?: DunningDeliveryService;
};

const params = z.object({ provider: z.string().max(40) }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: { type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' } } },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const schema = {
  tags: ['webhooks'],
  summary: 'Aviso de entrega da régua de cobrança (Zenvia, Meta, Resend)',
  description: 'Público. Corpo bruto até 256 KB. Zenvia: cabeçalho x-dz23-webhook-token; Meta: X-Hub-Signature-256 (HMAC do corpo com o app secret); '
    + 'Resend: svix-id, svix-timestamp (até 5 min) e svix-signature. Inválido → 400 sem detalhe e nada lido. A mensagem enviada ganha a situação de entrega '
    + '(entregue, lida ou não entregue), só para a frente; mensagem desconhecida não muda nada. Meta: a resposta "SAIR" (ou PARAR, PARE, STOP, DESCADASTRAR, CANCELAR) '
    + 'do cliente À mensagem da régua (context.id) descadastra o cliente; a resposta traz optedOut.',
  params: { type: 'object', properties: { provider: { type: 'string', description: 'zenvia | meta | resend (outro → 404)' } } },
  response: {
    200: { description: '{ received, updated, optedOut? (só Meta) }', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['DUNNING_RECEIPT_INVALID'], 'Assinatura, token ou corpo inválido (nada gravado)'),
    404: errorEnvelope(404, ['DUNNING_RECEIPT_NOT_FOUND'], 'Provedor desconhecido'),
    413: errorEnvelope(413, ['FST_ERR_CTP_BODY_TOO_LARGE'], 'Aviso maior que 256 KB'),
    503: errorEnvelope(503, ['DUNNING_RECEIPT_NOT_CONFIGURED'], 'O aviso de entrega deste provedor não está configurado neste ambiente'),
  },
} as const;

function headerRecord(request: FastifyRequest): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return headers;
}

async function collectPayload(payload: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > DUNNING_RECEIPT_MAX_BYTES) throw new DunningReceiptError('DUNNING_RECEIPT_INVALID');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function registerDunningDeliveryRoutes(app: FastifyInstance, dependencies: DunningDeliveryPluginDependencies = {}): Promise<void> {
  const service = dependencies.service ?? new DunningDeliveryService({
    store: new DrizzleDunningDeliveryStore(app.database),
    secrets: dunningReceiptSecrets((app.config?.env ?? {}) as unknown as Readonly<Record<string, string | undefined>>),
    // O serviço da régua é montado na primeira resposta "SAIR" (mesmo serviço das rotas da régua, um por app).
    replies: { optOutByReply: (channel, providerMessageId) => dunningServiceFor(app).optOutByReply(channel, providerMessageId) },
  });

  await app.register(async (scoped) => {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: DUNNING_RECEIPT_MAX_BYTES }, (_request, body, done) => done(null, body));
    scoped.post('/api/webhooks/dunning/:provider', {
      schema,
      bodyLimit: DUNNING_RECEIPT_MAX_BYTES,
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      preParsing: async (request, _reply, payload) => {
        const rawBody = await collectPayload(payload as AsyncIterable<Buffer | string>);
        (request as FastifyRequest & { rawBody?: Buffer }).rawBody = rawBody;
        return Readable.from(rawBody);
      },
    }, async (request) => {
      const { provider } = params.parse(request.params ?? {});
      const rawBody = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
      const result = await service.handle(provider, rawBody, headerRecord(request));
      return successResponse(result, request.id);
    });
  });
}
