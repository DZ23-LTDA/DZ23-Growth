/**
 * F7-C2 (REQ-F7-030): o erro da API v1 é sempre `{ code, message, request_id }`. Aqui os erros do resto do sistema viram esse formato:
 * - o registro que não existe, o de outra empresa e o que a pessoa não pode ver respondem o MESMO 404;
 * - o que é de dentro (5xx) sai com texto fixo; o que é do pedido sai com o texto da tela, em português;
 * - campo inválido é dito pelo nome público (`sale_price_cents`), sem o valor recebido.
 */
import { ZodError } from 'zod';

import { normalizeError } from '../../core/errors.js';
import { DelegatedAuthError } from '../../oauth-server/delegated-principal.js';

const MESSAGES = {
  PUBLIC_API_CREDENTIAL_REQUIRED: [401, 'Envie a chave de API ou o token do aplicativo no cabeçalho Authorization: Bearer.'],
  PUBLIC_API_KEY_INVALID: [401, 'Esta chave de API não existe. Confira se ela foi copiada inteira.'],
  PUBLIC_API_KEY_REVOKED: [401, 'Esta chave de API foi desativada. Crie outra no portal do desenvolvedor do DZ23.'],
  PUBLIC_API_KEY_EXPIRED: [401, 'Esta chave de API venceu. Crie outra no portal do desenvolvedor do DZ23.'],
  PUBLIC_API_KEY_WITHOUT_OWNER: [403, 'Não há registro de quem criou esta chave de API, então ela não funciona. Crie outra no portal do desenvolvedor do DZ23.'],
  PUBLIC_API_KEY_OWNER_LEFT: [403, 'Quem criou esta chave de API não tem mais acesso a esta empresa. Outra pessoa da empresa precisa criar uma chave nova no portal do desenvolvedor do DZ23.'],
  PUBLIC_API_KEY_ADDRESS_DENIED: [403, 'Esta chave de API não pode ser usada deste endereço de rede. Ajuste a lista de endereços da chave no DZ23.'],
  PUBLIC_API_PERMISSION_MISSING: [403, 'Esta credencial não recebeu a permissão desta rota.'],
  PUBLIC_API_TEST_KEY_ON_REAL_COMPANY: [403, 'Chave de teste só funciona em uma empresa de teste. Use uma chave de produção ou crie a chave na empresa de teste.'],
  PUBLIC_API_LIVE_KEY_ON_TEST_COMPANY: [403, 'Chave de produção não funciona em uma empresa de teste. Crie uma chave de teste.'],
  PUBLIC_API_COMPANY_SUSPENDED: [403, 'Esta empresa está suspensa no DZ23. A credencial volta a funcionar quando ela for reativada.'],
  PUBLIC_API_COMPANY_CLOSED: [403, 'Esta empresa foi encerrada no DZ23.'],
  PUBLIC_API_ACCESS_DENIED: [403, 'O perfil da pessoa responsável por esta credencial não permite esta ação.'],
  PUBLIC_API_MODULE_DISABLED: [403, 'O módulo deste assunto está desligado nesta empresa.'],
  PUBLIC_API_PLAN_REQUIRED: [403, 'O plano atual da empresa não inclui este recurso.'],
  PUBLIC_API_NOT_FOUND: [404, 'Registro não encontrado.'],
  PUBLIC_API_ROUTE_NOT_FOUND: [404, 'Esta rota não existe na versão 1 da API.'],
  PUBLIC_API_VALIDATION: [400, 'O pedido tem campo inválido.'],
  PUBLIC_API_CURSOR_INVALID: [400, 'O cursor não vale para esta consulta. Comece de novo sem cursor, com os mesmos filtros até o fim.'],
  PUBLIC_API_IDEMPOTENCY_KEY_REQUIRED: [400, 'Envie o cabeçalho Idempotency-Key, de 8 a 200 letras, números, ponto, hífen, dois-pontos ou sublinhado. Use a mesma chave para repetir o mesmo pedido.'],
  PUBLIC_API_IDEMPOTENCY_KEY_REUSED: [409, 'Esta Idempotency-Key já foi usada com outro pedido. Use uma chave nova.'],
  PUBLIC_API_IDEMPOTENCY_IN_PROGRESS: [409, 'O pedido com esta Idempotency-Key ainda está em andamento. Tente de novo em instantes.'],
  PUBLIC_API_KIND_NOT_ALLOWED: [409, 'A API v1 só cria e altera orçamento e pedido. A venda confirmada muda pela tela do DZ23.'],
  PUBLIC_API_RATE_LIMITED: [429, 'Muitas chamadas em pouco tempo. Espere o tempo do cabeçalho Retry-After e tente de novo.'],
  PUBLIC_API_DAILY_READS: [429, 'Esta credencial já leu o máximo de linhas de hoje. A contagem recomeça amanhã, no horário da empresa.'],
  PUBLIC_API_TEMPORARILY_UNAVAILABLE: [503, 'O DZ23 não conseguiu atender agora. Tente de novo em instantes; nas gravações, com a mesma Idempotency-Key.'],
  PUBLIC_API_INTERNAL: [500, 'Algo deu errado no DZ23. Informe o request_id ao suporte.'],
} as const satisfies Record<string, readonly [number, string]>;

export type PublicApiErrorCode = keyof typeof MESSAGES;
export const PUBLIC_API_ERROR_CODES = Object.freeze(Object.keys(MESSAGES) as PublicApiErrorCode[]);
export const publicApiErrorStatus = (code: PublicApiErrorCode): number => MESSAGES[code][0];

export class PublicApiError extends Error {
  readonly statusCode: number;
  readonly expose = true;
  readonly responseHeaders?: Record<string, string>;

  constructor(readonly code: PublicApiErrorCode, options: { detail?: string; retryAfterSeconds?: number; cause?: unknown } = {}) {
    super(options.detail ? `${MESSAGES[code][1]} ${options.detail}` : MESSAGES[code][1], options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PublicApiError';
    this.statusCode = MESSAGES[code][0];
    if (options.retryAfterSeconds !== undefined) this.responseHeaders = { 'Retry-After': String(Math.max(1, Math.ceil(options.retryAfterSeconds))) };
  }
}

export interface PublicErrorAnswer {
  statusCode: number;
  code: string;
  message: string;
  headers: Record<string, string>;
}

const snake = (name: string): string => name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
const fieldPath = (path: readonly PropertyKey[]): string => path.map((part) => (typeof part === 'string' ? snake(part) : String(part))).join('.');

/** Só o nome do campo e a regra; nunca o valor que chegou. */
export function validationDetail(error: ZodError): string {
  const parts = error.issues.slice(0, 5).map((issue) => {
    if (issue.code === 'unrecognized_keys') return `campo que não existe: ${issue.keys.slice(0, 5).map((key) => key.slice(0, 60)).join(', ')}`;
    const custom = /[ãçéíóúâêôàá]|^Use |^Informe /iu.test(issue.message) ? ` (${issue.message})` : '';
    return `${fieldPath(issue.path) || 'corpo'}${custom}`;
  });
  return `Confira: ${[...new Set(parts)].join('; ')}.`;
}

const fixed = (code: PublicApiErrorCode, detail?: string, headers: Record<string, string> = {}): PublicErrorAnswer => (
  { statusCode: MESSAGES[code][0], code, message: detail ? `${MESSAGES[code][1]} ${detail}` : MESSAGES[code][1], headers }
);

export function toPublicError(error: unknown): PublicErrorAnswer {
  if (error instanceof ZodError) return fixed('PUBLIC_API_VALIDATION', validationDetail(error));
  const { statusCode, code, message, details, headers = {} } = normalizeError(error);
  if (error instanceof PublicApiError) return { statusCode, code, message, headers };
  if (error instanceof DelegatedAuthError) {
    if (error.code === 'OAUTH_TOKEN_REQUIRED') return fixed('PUBLIC_API_CREDENTIAL_REQUIRED');
    if (error.code === 'OAUTH_RECORD_NOT_FOUND') return fixed('PUBLIC_API_NOT_FOUND');
    if (error.code === 'OAUTH_INSUFFICIENT_SCOPE') return fixed('PUBLIC_API_PERMISSION_MISSING', error.requiredScope ? `Falta: ${error.requiredScope}.` : undefined);
    if (error.code === 'OAUTH_ACCESS_UNAVAILABLE') return fixed('PUBLIC_API_TEMPORARILY_UNAVAILABLE', undefined, { 'Retry-After': '5' });
    return { statusCode, code, message, headers };
  }
  if (statusCode >= 500) return statusCode === 503 ? fixed('PUBLIC_API_TEMPORARILY_UNAVAILABLE', undefined, { 'Retry-After': '5', ...headers }) : fixed('PUBLIC_API_INTERNAL');
  if (statusCode === 404) return fixed('PUBLIC_API_NOT_FOUND');
  if (statusCode === 429) return fixed('PUBLIC_API_RATE_LIMITED', undefined, headers);
  if (code.startsWith('ACCESS_') || code.startsWith('AUTH_PERMISSION') || code === 'WORKSPACE_RECORD_COMPANY_DENIED') return fixed('PUBLIC_API_ACCESS_DENIED');
  if (code.startsWith('WORKSPACE_MODULE_')) return fixed('PUBLIC_API_MODULE_DISABLED');
  if (code.startsWith('BILLING_')) return fixed('PUBLIC_API_PLAN_REQUIRED');
  if (code === 'VALIDATION_ERROR' || code.startsWith('FST_')) return { ...fixed('PUBLIC_API_VALIDATION'), statusCode };
  return { statusCode, code, message: withFields(message, details), headers };
}

/** Recusa do domínio (422/409): o texto da tela mais os campos apontados, já com o nome público. */
function withFields(message: string, details: Record<string, unknown>): string {
  const issues = Array.isArray(details.issues) ? details.issues : [];
  const parts = issues.slice(0, 5).flatMap((issue: unknown) => {
    if (typeof issue !== 'object' || issue === null) return [];
    const { field, message: text } = issue as { field?: unknown; message?: unknown };
    return typeof text === 'string' ? [typeof field === 'string' ? `${snake(field)}: ${text}` : text] : [];
  });
  return parts.length > 0 ? `${message} ${parts.join(' ')}` : message;
}
