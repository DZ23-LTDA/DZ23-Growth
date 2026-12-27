import { Readable } from 'node:stream';

import { z } from 'zod';

import { errorResponse, successResponse } from '../core/responses.js';
import { postgresIssuerNoticeSecrets } from '../fiscal/issuer-account/index.js';
import { IntegrationCredentialCrypto } from '../integration-connections/index.js';
import { bindFiscalProviderRuntime, boundFiscalProviderRuntime, createPostgresFiscalProviderRuntime } from '../fiscal/providers/runtime.js';
import { fiscalWebhookTokenKey } from '../fiscal/providers/webhook-token-key.js';
import { postgresFiscalRecheckRequests } from '../fiscal/providers/webhook-recheck.postgres.js';
import {
  FISCAL_WEBHOOK_MAX_BYTES,
  FISCAL_WEBHOOK_PROVIDERS,
  FiscalWebhookError,
  FiscalWebhookIntake,
  FiscalWebhookTokens,
} from '../fiscal/providers/webhook-intake.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalProviderRegistryEnv } from '../fiscal/providers/registry.js';
import type { FiscalProviderRuntime } from '../fiscal/providers/runtime.js';
import type { FiscalRecheckRequests, FiscalWebhookIntakeDeps } from '../fiscal/providers/webhook-intake.js';

export { fiscalWebhookTokenKey };

declare module 'fastify' {
  interface FastifyInstance {
    /** F4-D5: provedores fiscais (registro, roteador, fontes). O roteador vai para a D4 e o envio do A1 para a D6. */
    fiscalProviders: FiscalProviderRuntime;
    /** F4-D5: tokens do aviso por empresa (a tela de Configurações fiscais mostra a URL a cadastrar no provedor). */
    fiscalWebhookTokens: FiscalWebhookTokens;
  }
}

/**
 * F4-D5 (REQ-F4-033): aviso (webhook) do provedor fiscal.
 *
 *   POST /api/fiscal/webhooks/:provider/:token     pública   :provider = open_notas_br | focus_nfe
 *        200 { received: true, status }  status = agendada | ja_agendada | sem_pendencia | desconhecida | repetido | ignorado
 *        400 FISCAL_WEBHOOK_INVALID      (sem detalhe; nada gravado)
 *
 * Duas provas: token secreto no caminho (empresa) + autenticação do provedor no cabeçalho (`verifyWebhook` do
 * adaptador). O corpo bruto (até 256 KB) só é lido para a assinatura e para a referência; nunca muda estado: a nota
 * pendente ganha `next_check_at = agora` e o worker `reconsulta-fiscal` (D4) consulta o provedor. Ver
 * `fiscal/providers/webhook-intake.ts`.
 *
 * Também monta (uma vez) o conjunto de provedores fiscais (`app.fiscalProviders`) e o liga ao cartão de saúde
 * (`bindFiscalProviderRuntime`). Junção: `app.ts` chama `registerFiscalWebhookRoutes(app)` depois do banco e de
 * `registerPublicIntegrationConnectionRoutes` (usa `app.integrationConnections`) e ANTES de `registerFiscalDocumentRoutes`
 * (que recebe `providers: app.fiscalProviders.router`) e de `registerFiscalCertificateRoutes` (`providers:
 * app.fiscalProviders.certificateProviders`). Inventário: fragmento `f4-webhooks-fiscais`.
 */
export type FiscalWebhookPluginDependencies = {
  /** Padrão: Postgres + cofre de `app.integrationConnections` + ambiente da app. */
  runtime?: FiscalProviderRuntime;
  /** Padrão: Postgres (`fiscal_documents.next_check_at`, papel dz23_app no escopo da empresa do token). */
  rechecks?: FiscalRecheckRequests;
  /** Chave dos tokens do caminho (≥ 32 bytes). Padrão: derivada (HKDF) do JWT_SECRET da app. */
  tokenKey?: Buffer | string;
  /** F7-ON-AUTO: segredo do aviso da empresa. Padrão: Postgres (cifrado em `fiscal_issuer_accounts`). */
  companySecret?: FiscalWebhookIntakeDeps['companySecret'];
  now?: () => number;
};

const paramsSchema = z.object({ provider: z.enum(FISCAL_WEBHOOK_PROVIDERS), token: z.string().min(1).max(200) }).strict();
type RawRequest = FastifyRequest & { fiscalWebhookBody?: Buffer };

/**
 * Lê o corpo cru contando os bytes: o `preParsing` roda ANTES do `bodyLimit` do Fastify, então o teto é daqui.
 * Passou de `FISCAL_WEBHOOK_MAX_BYTES` → para de ler (sem drenar o resto; a resposta fecha a conexão) e recusa.
 */
async function collect(payload: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const iterator = payload[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    if (next.done) return Buffer.concat(chunks, total);
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    total += chunk.byteLength;
    if (total > FISCAL_WEBHOOK_MAX_BYTES) throw new FiscalWebhookError();
    chunks.push(chunk);
  }
}

/** `content-length` declarado acima do teto → recusa antes de ler um byte. */
function declaredTooLarge(request: FastifyRequest): boolean {
  const declared = request.headers['content-length'];
  if (declared === undefined) return false;
  const length = Number(declared);
  return !Number.isSafeInteger(length) || length < 0 || length > FISCAL_WEBHOOK_MAX_BYTES;
}

function headerRecord(request: FastifyRequest): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return headers;
}

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const schema = {
  tags: ['Fiscal'],
  summary: 'Aviso (webhook) do provedor fiscal: só agenda a reconsulta da nota',
  description: 'F4-D5. Pública: token secreto no caminho (por empresa) + autenticação do provedor no cabeçalho (open_notas_br: X-Notasbr-Signature '
    + 'HMAC-SHA256 com janela de 300 s; Focus: cabeçalho de autorização do gatilho). Corpo até 256 KB. Nunca muda o estado pela mensagem: a nota '
    + 'pendente com a referência é reconsultada pelo worker. Inválido → 400 sem detalhe; repetido → 200 sem efeito.',
  // Só descreve (quem valida é o zod, para todo erro sair como 400 FISCAL_WEBHOOK_INVALID, sem detalhe).
  params: { type: 'object', properties: { provider: { type: 'string', description: `${FISCAL_WEBHOOK_PROVIDERS.join(' ou ')}` }, token: { type: 'string' } } },
  response: {
    200: { description: '{ received: true, status }', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['FISCAL_WEBHOOK_INVALID'], 'Aviso recusado (token, assinatura, corpo ou provedor); nada gravado'),
  },
} as const;

export async function registerFiscalWebhookRoutes(app: FastifyInstance, dependencies: FiscalWebhookPluginDependencies = {}): Promise<void> {
  const runtime = dependencies.runtime ?? createPostgresFiscalProviderRuntime({
    env: app.config.env as unknown as FiscalProviderRegistryEnv,
    database: app.database,
    integrationConnections: app.integrationConnections,
  });
  const tokens = new FiscalWebhookTokens(dependencies.tokenKey ?? fiscalWebhookTokenKey(app.config.get('JWT_SECRET')), runtime.webhookConnections);
  const intake = new FiscalWebhookIntake({
    providers: runtime.registry,
    tokens,
    rechecks: dependencies.rechecks ?? postgresFiscalRecheckRequests(app.database),
    // Conjunto injetado (teste) sem a fonte do segredo: vale o do ambiente.
    ...(dependencies.companySecret ? { companySecret: dependencies.companySecret } : dependencies.runtime ? {} : {
      companySecret: postgresIssuerNoticeSecrets(app.database, new IntegrationCredentialCrypto({ secret: app.config.get('JWT_SECRET'), keyId: 'integration-v1' })),
    }),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  app.decorate('fiscalProviders', runtime);
  app.decorate('fiscalWebhookTokens', tokens);
  bindFiscalProviderRuntime(runtime);
  app.addHook('onClose', async () => {
    if (boundFiscalProviderRuntime() === runtime) bindFiscalProviderRuntime(null);
  });

  // Rota pública: corpo cru (com teto) só neste contexto — a assinatura é sobre os bytes recebidos.
  await app.register(async (scoped) => {
    const passThrough = (_request: FastifyRequest, body: Buffer, done: (error: Error | null, body?: unknown) => void) => done(null, body);
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: FISCAL_WEBHOOK_MAX_BYTES * 4 }, passThrough);
    // Corpo acima do teto recusado no `preParsing`: mesmo 400 sem detalhe, e a conexão fecha (o resto não é lido).
    scoped.setErrorHandler((error, request, reply) => {
      if (!(error instanceof FiscalWebhookError)) throw error;
      request.log.warn({ event: 'fiscal_webhook_rejected', provider: 'corpo_acima_do_teto' }, 'aviso fiscal recusado');
      return reply.status(400).header('connection', 'close').send(errorResponse({ code: error.code, message: error.message, requestId: request.id }));
    });
    scoped.post('/api/fiscal/webhooks/:provider/:token', {
      schema,
      bodyLimit: FISCAL_WEBHOOK_MAX_BYTES * 4,
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      preParsing: async (request: FastifyRequest, _reply: unknown, payload: AsyncIterable<Buffer | string>) => {
        if (declaredTooLarge(request)) throw new FiscalWebhookError();
        const whole = await collect(payload);
        (request as RawRequest).fiscalWebhookBody = whole;
        // Devolve os mesmos bytes (o Fastify confere o content-length); só o corpo cru guardado é usado.
        return Readable.from(whole);
      },
    }, async (request, reply) => {
      const raw = (request as RawRequest).fiscalWebhookBody;
      const params = paramsSchema.safeParse(request.params ?? {});
      try {
        if (!params.success || raw === undefined || raw.byteLength > FISCAL_WEBHOOK_MAX_BYTES) throw new FiscalWebhookError();
        const result = await intake.handle(params.data.provider, params.data.token, raw, headerRecord(request));
        // Log sem token, corpo, referência ou empresa: só o provedor e o resultado.
        request.log.info({ event: 'fiscal_webhook', provider: params.data.provider, status: result.status }, 'aviso fiscal recebido');
        return successResponse({ received: true, ...result }, request.id);
      } catch (error) {
        if (!(error instanceof FiscalWebhookError)) throw error;
        request.log.warn({ event: 'fiscal_webhook_rejected', provider: params.success ? params.data.provider : 'desconhecido' }, 'aviso fiscal recusado');
        return reply.status(400).send(errorResponse({ code: error.code, message: error.message, requestId: request.id }));
      }
    });
  });
}
