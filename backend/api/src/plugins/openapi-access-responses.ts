import { ROUTE_ACCESS_INVENTORY } from '../access-control/route-access-inventory.js';

import type { AccessDenialCode } from '../access-control/access-policy.js';
import type { RouteAccessDecision } from '../access-control/route-inventory/builders.js';

/**
 * Erros conhecidos declarados na documentação OpenAPI, por rota (só na documentação: o `transform`
 * do swagger não muda a validação nem a serialização da rota).
 *
 * F2-H5 (dívida da F1): o 403 do perfil de acesso sai do INVENTÁRIO de rotas
 * (`route-access-inventory.ts` + fragmentos `route-inventory/f2-*.ts`), não de listas manuais:
 *   - toda rota com decisão `profile` (F1 e F2, inclusive PATCH/DELETE genéricos de todo recurso de
 *     registro) declara 403 com `error.required: ['code', 'message']` e `error.code` como `enum` dos
 *     códigos de acesso (`ACCESS_ACTION_DENIED`, `ACCESS_OWN_ONLY`, `ACCESS_SCOPE_DENIED`);
 *   - rota nova herda o 403 só por entrar no inventário (o teste do inventário já reprova rota sem
 *     decisão), então nenhuma rota que nega pelo perfil fica sem o 403 documentado.
 * Ficam fixos aqui só os 409 que não são decisão do perfil: `ACCESS_PRESET_MISSING` de `PATCH /api/users/:id/membership` (empresa
 * sem o perfil pronto do papel novo; a troca não acontece) e `FINANCE_PERIOD_TIMEZONE_LOCKED` de `PATCH /api/companies/:id/settings`
 * (R-DIN-08: há mês fechado no financeiro; o fuso não troca).
 *
 * As chaves usam o caminho do Fastify (`:id`), como `enrichOpenApiRouteSchema` recebe.
 */
export type ErrorResponse = { description: string; type: 'object'; properties: Record<string, unknown> };

/** Códigos que a política de acesso devolve com 403 (ver `decideAccess` em access-policy.ts). */
export const ACCESS_DENIAL_CODES: readonly AccessDenialCode[] = Object.freeze(['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED']);

function errorEnvelope(status: number, codes: readonly string[], description: string): ErrorResponse {
  return {
    description: `${description} (HTTP ${status}, código ${codes.join(' | ')}).`,
    type: 'object',
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object' },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  };
}

const ACCESS_DENIED = errorEnvelope(403, ACCESS_DENIAL_CODES, 'O perfil de acesso do usuário na empresa da sessão não permite esta ação neste recurso: sem a ação, só registros seus ou fora do escopo de conta/centro de custo');
const ACCESS_DENIED_BY_RECORD = errorEnvelope(403, ACCESS_DENIAL_CODES, 'O perfil de acesso do usuário na empresa da sessão não permite esta ação neste registro (sem a ação, registro de outro dono com "só os seus" ou fora do escopo); registro que o perfil não vê pode responder 404');
const ACCESS_FILTERED = errorEnvelope(403, ACCESS_DENIAL_CODES, 'Lista filtrada pelo perfil de acesso: perfil sem acesso recebe a lista vazia (ou sem os itens que não vê); o 403 vale quando a rota recusa a ação pedida');
const PRESET_MISSING = errorEnvelope(409, ['ACCESS_PRESET_MISSING'], 'A empresa não tem o perfil pronto do papel escolhido; o papel não foi trocado');

const TIMEZONE_LOCKED = errorEnvelope(409, ['FINANCE_PERIOD_TIMEZONE_LOCKED'], 'Troca de businessTimezone com mês fechado no financeiro; nada do pedido foi gravado. Reabra todos os meses, troque o fuso e feche de novo');

const FIXED: ReadonlyMap<string, Readonly<Record<number, ErrorResponse>>> = new Map([
  ['PATCH /api/users/:id/membership', { 409: PRESET_MISSING }],
  ['PATCH /api/companies/:id/settings', { 409: TIMEZONE_LOCKED }],
]);

function forbiddenFor(decision: RouteAccessDecision): ErrorResponse | undefined {
  if (decision.kind !== 'profile') return undefined;
  if (decision.probe === 'record') return ACCESS_DENIED_BY_RECORD;
  if (decision.probe === 'filter') return ACCESS_FILTERED;
  return ACCESS_DENIED;
}

function routeKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url.split('?')[0] ?? url}`;
}

/**
 * Monta a consulta "respostas de erro declaradas da rota" a partir de um inventário de acesso.
 * Exportada para o teste provar que rota futura (fragmento novo) herda o 403 sem lista manual.
 */
export function accessErrorResponsesFor(
  inventory: Readonly<Record<string, RouteAccessDecision>>,
): (method: string, url: string) => Readonly<Record<number, ErrorResponse>> {
  return (method, url) => {
    const key = routeKey(method, url);
    const decision = Object.hasOwn(inventory, key) ? inventory[key] : undefined;
    const forbidden = decision ? forbiddenFor(decision) : undefined;
    const fixed = FIXED.get(key) ?? {};
    return forbidden ? { ...fixed, 403: forbidden } : fixed;
  };
}

const documented = accessErrorResponsesFor(ROUTE_ACCESS_INVENTORY);

/** Respostas de erro declaradas para a rota (vazio quando não há). */
export function documentedErrorResponses(method: string, url: string): Readonly<Record<number, ErrorResponse>> {
  return documented(method, url);
}

/**
 * Uma resposta 403 escrita na própria rota vale quando cumpre o contrato do erro de acesso:
 * descrição, `error.required` com `code` e `message` e `error.code` com `enum` que inclui
 * `ACCESS_ACTION_DENIED` (as rotas da F2 declaram assim, com os códigos próprios do domínio).
 */
export function hasAccessErrorContract(response: unknown): boolean {
  if (!isRecord(response) || typeof response.description !== 'string' || response.description.trim() === '') return false;
  const properties = isRecord(response.properties) ? response.properties : undefined;
  const error = properties && isRecord(properties.error) ? properties.error : undefined;
  if (!error) return false;
  const required = Array.isArray(error.required) ? error.required : [];
  const errorProperties = isRecord(error.properties) ? error.properties : undefined;
  const code = errorProperties && isRecord(errorProperties.code) ? errorProperties.code : undefined;
  const codes = code && Array.isArray(code.enum) ? code.enum : [];
  return required.includes('code') && required.includes('message') && codes.includes('ACCESS_ACTION_DENIED');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
