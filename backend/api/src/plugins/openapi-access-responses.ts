import { FIX14_ACCESS_CHECKED_ROUTES } from '../access-control/route-access-inventory.js';

/**
 * F1-FIX13: erros conhecidos declarados na documentação OpenAPI, por rota (só na documentação: o
 * `transform` do swagger não muda a validação nem a serialização da rota).
 *
 * - 403 `ACCESS_ACTION_DENIED` nas rotas de negócio que passaram a decidir pelo perfil de acesso
 *   (requireAccess): estoque, atendimento, PDV, documentos, notas fiscais e envio/canal do WhatsApp.
 * - 409 `ACCESS_PRESET_MISSING` em `PATCH /api/users/:id/membership` (empresa sem o perfil pronto do
 *   papel novo; a troca não acontece).
 *
 * As chaves usam o caminho do Fastify (`:id`), como `enrichOpenApiRouteSchema` recebe.
 */
type ErrorResponse = { description: string; type: 'object'; properties: Record<string, unknown> };

function errorEnvelope(status: number, code: string, description: string): ErrorResponse {
  return {
    description: `${description} (HTTP ${status}, código ${code}).`,
    type: 'object',
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        properties: {
          code: { type: 'string', enum: [code] },
          message: { type: 'string' },
          details: { type: 'object' },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  };
}

const ACCESS_DENIED = errorEnvelope(403, 'ACCESS_ACTION_DENIED', 'O perfil de acesso do usuário na empresa da sessão não tem esta ação neste recurso');
const PRESET_MISSING = errorEnvelope(409, 'ACCESS_PRESET_MISSING', 'A empresa não tem o perfil pronto do papel escolhido; o papel não foi trocado');

/** Rotas que decidem pelo perfil de acesso desde a F1-FIX13 (método e caminho do Fastify). */
export const FIX13_ACCESS_CHECKED_ROUTES: readonly (readonly [string, string])[] = [
  ['GET', '/api/inventory/movements'],
  ['POST', '/api/inventory/movements'],
  ['GET', '/api/inbox/queues'],
  ['GET', '/api/inbox/channels/health'],
  ['POST', '/api/inbox/channels/:channel/ingest'],
  ['POST', '/api/inbox/outbox/run'],
  ['POST', '/api/inbox/queues'],
  ['PATCH', '/api/inbox/queues/:id'],
  ['DELETE', '/api/inbox/queues/:id'],
  ['GET', '/api/inbox/teams'],
  ['POST', '/api/inbox/teams'],
  ['PATCH', '/api/inbox/teams/:id'],
  ['DELETE', '/api/inbox/teams/:id'],
  ['GET', '/api/inbox/members'],
  ['PUT', '/api/inbox/members'],
  ['DELETE', '/api/inbox/members/:id'],
  ['GET', '/api/inbox/queues/:id/business-hours'],
  ['PUT', '/api/inbox/queues/:id/business-hours'],
  ['GET', '/api/inbox/queues/:id/holidays'],
  ['POST', '/api/inbox/queues/:id/holidays'],
  ['PATCH', '/api/inbox/holidays/:id'],
  ['DELETE', '/api/inbox/holidays/:id'],
  ['GET', '/api/inbox/labels'],
  ['POST', '/api/inbox/labels'],
  ['PATCH', '/api/inbox/labels/:id'],
  ['DELETE', '/api/inbox/labels/:id'],
  ['GET', '/api/inbox/macros'],
  ['POST', '/api/inbox/macros'],
  ['PATCH', '/api/inbox/macros/:id'],
  ['DELETE', '/api/inbox/macros/:id'],
  ['GET', '/api/inbox/audit'],
  ['GET', '/api/inbox/conversations'],
  ['POST', '/api/inbox/conversations'],
  ['PATCH', '/api/inbox/conversations/:id'],
  ['POST', '/api/inbox/conversations/:id/intelligence'],
  ['GET', '/api/inbox/quality'],
  ['POST', '/api/inbox/conversations/:id/surveys'],
  ['POST', '/api/inbox/conversations/:id/messages'],
  ['POST', '/api/inbox/conversations/:id/messages/:messageId/resend'],
  ['GET', '/api/pos/register/current'],
  ['POST', '/api/pos/registers/open'],
  ['POST', '/api/pos/registers/:id/close'],
  ['POST', '/api/pos/registers/:id/reopen'],
  ['POST', '/api/pos/sales/finalize'],
  ['POST', '/api/pos/sales/:id/cancel'],
  ['POST', '/api/pos/cash-movements'],
  ['GET', '/api/pos/integration-outbox/status'],
  ['POST', '/api/pos/advanced/suspended'],
  ['POST', '/api/pos/advanced/suspended/:id/resume'],
  ['DELETE', '/api/pos/advanced/suspended/:id'],
  ['POST', '/api/pos/advanced/quotes'],
  ['PATCH', '/api/pos/advanced/quotes/:id'],
  ['DELETE', '/api/pos/advanced/quotes/:id'],
  ['POST', '/api/pos/advanced/returns'],
  ['POST', '/api/pos/advanced/commission-rules'],
  ['DELETE', '/api/pos/advanced/commission-rules/:id'],
  ['POST', '/api/pos/advanced/commissions'],
  ['POST', '/api/pos/advanced/commissions/:id/pay'],
  ['POST', '/api/pos/advanced/operators'],
  ['POST', '/api/pos/advanced/operators/verify'],
  ['DELETE', '/api/pos/advanced/operators/:id'],
  ['POST', '/api/pos/advanced/audit'],
  ['GET', '/api/storage/documents'],
  ['POST', '/api/documents/uploads'],
  ['POST', '/api/documents/uploads/:uploadSessionId/complete'],
  ['POST', '/api/documents/uploads/:uploadSessionId/content'],
  ['POST', '/api/documents/:documentId/download-url'],
  ['DELETE', '/api/documents/:documentId/file'],
  ['POST', '/api/documents/:documentId/share'],
  ['DELETE', '/api/documents/shares/:shareId'],
  ['GET', '/api/fiscal/readiness'],
  ['POST', '/api/fiscal/certificate'],
  ['POST', '/api/fiscal/imports/received-nfe'],
  ['GET', '/api/fiscal/documents'],
  ['POST', '/api/fiscal/documents'],
  ['POST', '/api/fiscal/documents/reconcile'],
  ['GET', '/api/fiscal/documents/:id'],
  ['GET', '/api/fiscal/documents/:id/artifacts/:kind'],
  ['POST', '/api/fiscal/documents/:id/refresh'],
  ['POST', '/api/fiscal/documents/:id/cancel'],
  ['POST', '/api/whatsapp/test-message'],
  ['PUT', '/api/whatsapp/channel-preference'],
];

/**
 * F1-FIX16 item 2: rotas genéricas de registro de recursos das famílias da FIX13 (estoque,
 * documentos, WhatsApp) que negam com 403 ACCESS_ACTION_DENIED (requireWorkspaceAccess de
 * `edit`/`delete`) e não declaravam o 403.
 */
export const FIX16_ACCESS_CHECKED_ROUTES: readonly (readonly [string, string])[] = [
  ['PATCH', '/api/documents/:id'],
  ['DELETE', '/api/documents/:id'],
  ['PATCH', '/api/inventory/:id'],
  ['DELETE', '/api/inventory/:id'],
  ['PATCH', '/api/whatsapp/:id'],
  ['DELETE', '/api/whatsapp/:id'],
];

const DOCUMENTED: ReadonlyMap<string, Readonly<Record<number, ErrorResponse>>> = new Map<string, Readonly<Record<number, ErrorResponse>>>([
  // F1-FIX14: automações, agentes, Sofia, arquivos, inteligência operacional e achados do inventário.
  ...FIX14_ACCESS_CHECKED_ROUTES.map(([method, url]): [string, Record<number, ErrorResponse>] => [`${method} ${url}`, { 403: ACCESS_DENIED }]),
  ...FIX13_ACCESS_CHECKED_ROUTES.map(([method, url]): [string, Record<number, ErrorResponse>] => [`${method} ${url}`, { 403: ACCESS_DENIED }]),
  ...FIX16_ACCESS_CHECKED_ROUTES.map(([method, url]): [string, Record<number, ErrorResponse>] => [`${method} ${url}`, { 403: ACCESS_DENIED }]),
  ['PATCH /api/users/:id/membership', { 409: PRESET_MISSING }],
]);

/** Respostas de erro declaradas para a rota (vazio quando não há). */
export function documentedErrorResponses(method: string, url: string): Readonly<Record<number, ErrorResponse>> {
  return DOCUMENTED.get(`${method.toUpperCase()} ${url.split('?')[0] ?? url}`) ?? {};
}
