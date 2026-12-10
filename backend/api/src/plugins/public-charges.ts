import { ChargeError } from '../payments/charges/index.js';
import { successResponse } from '../core/responses.js';
import { PublicQuoteRateLimiter } from '../sales/quote-share.service.js';
import { chargesServiceFor } from './payments-charges.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PaymentsChargesPluginDependencies } from './payments-charges.js';

/**
 * F3-E1: página pública da cobrança.
 *
 *   GET /api/public/charges/:token   sem sessão; 30 pedidos/min por IP
 *
 * O token (32 bytes, base64url) é o acesso; o banco guarda só o SHA-256 e a empresa sai de
 * `dz23_private.fin_charge_public_scope` (SECURITY DEFINER). Devolve SÓ o `PublicChargeView`: empresa,
 * primeiro nome do pagador, descrição, valor, vencimento, situação e os meios de pagar (Pix copia e
 * cola, linha digitável, link do cartão) — sem documento, e-mail, telefone nem endereço. Token
 * inexistente, errado, fora do formato ou de cobrança que falhou → o MESMO 404.
 * F3-FIX11: a primeira abertura por um navegador grava `viewedAt` (só a hora, uma vez); robô de pré-visualização não marca.
 * Junção: `app.ts` chama `registerPublicChargesRoutes(app, paymentsCharges)` (mesmas dependências).
 */
export type PublicChargesPluginDependencies = PaymentsChargesPluginDependencies & {
  publicRateLimiter?: PublicQuoteRateLimiter;
};

export const PUBLIC_CHARGE_PER_MINUTE = 30;

/**
 * F3-FIX11: robôs de pré-visualização de link (WhatsApp, e-mail, redes) e buscadores abrem a página sem a pessoa ter
 * visto nada. A primeira abertura (`viewedAt`) só é marcada em GET de navegador; o agente é lido só para essa decisão
 * e nunca é gravado.
 */
const LINK_PREVIEW_AGENT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegr|slack|discord|skypeuri|linkedin|embedly|pinterest|vkshare|google-?(?:inspection|read-aloud)|headless|curl|wget|python-requests|okhttp|go-http-client/iu;

export function isLikelyHumanBrowser(userAgent: unknown): boolean {
  return typeof userAgent === 'string' && /mozilla\//iu.test(userAgent) && !LINK_PREVIEW_AGENT.test(userAgent);
}

const notFoundSchema = {
  description: '404: cobrança inexistente (token errado, fora do formato ou cobrança indisponível)',
  type: 'object',
  additionalProperties: true,
} as const;

export const publicChargeRouteSchema = {
  tags: ['public'],
  summary: 'Página pública da cobrança (sem login)',
  description: 'O token do link é o acesso; mostra só o necessário para pagar: empresa, primeiro nome, descrição, valor, vencimento, situação, Pix copia e cola, linha digitável '
    + 'e link do cartão. Sem documento, e-mail nem endereço. 30 pedidos por minuto por IP.',
  params: { type: 'object', properties: { token: { type: 'string', description: 'Token do link (43 caracteres base64url)' } } },
  response: {
    200: { description: '{ companyName, payerFirstName, description, amountCents, dueDate, status, pixCopiaECola, linhaDigitavel, checkoutUrl }', type: 'object', additionalProperties: true },
    404: notFoundSchema,
    429: { description: '429: muitas tentativas; aguarde', type: 'object', additionalProperties: true },
  },
} as const;

function privateHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Robots-Tag', 'noindex, nofollow');
}

class PublicChargeRateLimited extends Error {
  readonly statusCode = 429;
  readonly code = 'CHARGE_LINK_RATE_LIMITED';
  readonly expose = true;
  readonly responseHeaders: Record<string, string>;

  constructor(retryAfterSeconds: number) {
    super('Muitas tentativas. Aguarde um minuto e abra o link de novo.');
    this.responseHeaders = { 'Retry-After': String(retryAfterSeconds) };
  }
}

export async function registerPublicChargesRoutes(app: FastifyInstance, dependencies: PublicChargesPluginDependencies = {}): Promise<void> {
  const service = chargesServiceFor(app, dependencies);
  const limiter = dependencies.publicRateLimiter ?? new PublicQuoteRateLimiter({ limit: PUBLIC_CHARGE_PER_MINUTE });
  const publicLimit = async (request: FastifyRequest): Promise<void> => {
    const verdict = limiter.consume(request.ip || 'sem-ip');
    if (!verdict.allowed) throw new PublicChargeRateLimited(verdict.retryAfterSeconds);
  };

  app.get('/api/public/charges/:token', {
    schema: publicChargeRouteSchema,
    config: { rateLimit: { max: PUBLIC_CHARGE_PER_MINUTE, timeWindow: '1 minute' } },
    onRequest: publicLimit,
  }, async (request, reply) => {
    privateHeaders(reply);
    const token = (request.params as { token?: unknown } | undefined)?.token;
    const view = await service.publicView(typeof token === 'string' ? token : '', {
      markViewed: request.method === 'GET' && isLikelyHumanBrowser(request.headers['user-agent']),
    });
    if (!view) throw new ChargeError('CHARGE_NOT_FOUND');
    return successResponse(view, request.id);
  });
}
