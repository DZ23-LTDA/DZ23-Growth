import { Readable } from 'node:stream';

import {
  handleMetaWhatsAppWebhookPost,
  handleMetaWhatsAppWebhookVerification,
  resolveManagedMetaContext,
} from '../routes/webhooks/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

export async function registerPublicWebhookRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  app.get('/api/webhooks/meta/whatsapp', async (request, reply) => {
    return handleMetaWhatsAppWebhookVerification(request, reply, app);
  });

  app.post('/api/webhooks/meta/whatsapp', {
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 120),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
    preParsing: async (request, _reply, payload) => {
      const rawBody = await collectPayload(payload);
      (request as typeof request & { rawBody?: Buffer }).rawBody = rawBody;
      return Readable.from(rawBody);
    },
  }, async (request) => handleMetaWhatsAppWebhookPost(request, app));

  app.get('/api/webhooks/integrations/meta/whatsapp/:connectionId', async (request, reply) => {
    const managed = await resolveManagedMetaContext(request, app);
    return handleMetaWhatsAppWebhookVerification(request, reply, app, managed);
  });
  app.post('/api/webhooks/integrations/meta/whatsapp/:connectionId', {
    config: {
      rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 120), timeWindow: config.get('RATE_LIMIT_WINDOW') },
    },
    preParsing: async (request, _reply, payload) => {
      const rawBody = await collectPayload(payload);
      (request as typeof request & { rawBody?: Buffer }).rawBody = rawBody;
      return Readable.from(rawBody);
    },
  }, async (request) => {
    const managed = await resolveManagedMetaContext(request, app);
    return handleMetaWhatsAppWebhookPost(request, app, managed);
  });

}

async function collectPayload(payload: AsyncIterable<Buffer | string>, maxBytes = 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maxBytes) throw new WebhookPayloadError();
    chunks.push(bytes);
  }

  return Buffer.concat(chunks);
}

class WebhookPayloadError extends Error {
  readonly code = 'WEBHOOK_PAYLOAD_TOO_LARGE';
  readonly statusCode = 413;
  constructor() {
    super('Webhook payload is too large.');
    this.name = 'WebhookPayloadError';
  }
}
