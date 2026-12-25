import { documentedErrorResponses, hasAccessErrorContract } from './openapi-access-responses.js';
import { withDocumentedBody } from './openapi-request-body.js';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const TAG_ALIASES: Readonly<Record<string, string>> = {
  'integration-connections': 'integrations',
  'operational-onboarding': 'onboarding',
};

const SUMMARY_VERBS: Readonly<Record<string, string>> = {
  GET: 'Read',
  POST: 'Submit to',
  PUT: 'Replace at',
  PATCH: 'Update',
  DELETE: 'Delete from',
  HEAD: 'Inspect',
  OPTIONS: 'Inspect options for',
};

export type OpenApiRouteSchema = Record<string, unknown> & {
  tags?: string[];
  summary?: string;
};

export type OpenApiDocument = {
  paths?: Record<string, unknown>;
};

const OPENAPI_OPERATION_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

const normalizedErrorResponse = {
  description: 'Error response normalized by the global API error handler.',
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/ApiErrorEnvelope' },
    },
  },
} as const;

export function enrichOpenApiRouteSchema(
  schema: OpenApiRouteSchema | undefined,
  url: string,
  method: string | string[],
): OpenApiRouteSchema {
  const source: OpenApiRouteSchema = withDocumentedBody(schema ?? {});
  const normalizedMethods = (Array.isArray(method) ? method : [method])
    .map((item) => item.toUpperCase())
    .filter((item) => HTTP_METHODS.has(item));

  // F1-FIX13: erros conhecidos da rota (403 do perfil de acesso, 409 do perfil pronto ausente).
  const declared = normalizedMethods.reduce<Record<number, unknown>>((all, item) => ({ ...all, ...documentedErrorResponses(item, url) }), {});
  const existing = isRecord(source.response) ? source.response : {};
  return {
    ...source,
    tags: hasNonEmptyStrings(source.tags) ? source.tags : [inferTag(url)],
    summary: nonEmptyString(source.summary) ?? `${summaryVerb(normalizedMethods)} ${displayPath(url)}`,
    ...(Object.keys(declared).length > 0 ? { response: mergeDeclaredResponses(declared, existing) } : {}),
  };
}

/**
 * F1-FIX14: a resposta já escrita na rota vale, MENOS quando é genérica (sem descrição), como o
 * `403: { type: 'object' }` das automações: aí vale a declarada (403 ACCESS_ACTION_DENIED).
 * F2-H5: no 403 do perfil, a da rota só vale se cumprir o contrato do erro de acesso (`code` e
 * `message` obrigatórios e `enum` com `ACCESS_ACTION_DENIED`); senão vale a do inventário.
 */
function mergeDeclaredResponses(declared: Record<number, unknown>, existing: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...declared, ...existing };
  for (const [status, response] of Object.entries(declared)) {
    const current = existing[status];
    const keep = status === '403' ? hasAccessErrorContract(current) : isRecord(current) && nonEmptyString(current.description) !== undefined;
    if (!keep) merged[status] = response;
  }
  return merged;
}

const RETRY_AFTER = { 'Retry-After': { description: 'Segundos até poder tentar de novo.', schema: { type: 'integer', minimum: 0 } } };

export function enrichOpenApiDocument(document: OpenApiDocument): OpenApiDocument {
  const paths = document.paths ?? {};
  for (const pathItemValue of Object.values(paths)) {
    if (!isRecord(pathItemValue)) continue;
    for (const method of OPENAPI_OPERATION_METHODS) {
      const operation = pathItemValue[method];
      if (!isRecord(operation)) continue;
      let responses = isRecord(operation.responses) ? operation.responses : {};
      // F1-FIX13: rota sem resposta própria que só declara erros (403/409) mantém o "200 Default
      // Response" que o swagger põe quando a rota não declara nada.
      if (!Object.keys(responses).some((status) => /^2\d\d$/u.test(status))) {
        responses = { 200: { description: 'Default Response' }, ...responses };
        operation.responses = responses;
      }
      // PEND-204: todo limite diz quando tentar de novo, e o contrato conta isso num lugar só.
      if (isRecord(responses[429])) {
        const limited = responses[429];
        responses = { ...responses, 429: { ...limited, headers: { ...RETRY_AFTER, ...(isRecord(limited.headers) ? limited.headers : {}) } } };
        operation.responses = responses;
      }
      if (!('default' in responses)) {
        operation.responses = { ...responses, default: normalizedErrorResponse };
      }
    }
  }
  return document;
}

function inferTag(url: string): string {
  const segments = routeSegments(url);
  const first = segments[0] ?? 'system';
  return TAG_ALIASES[first] ?? first;
}

function displayPath(url: string): string {
  const path = url.split('?')[0] ?? url;
  return path.startsWith('/') ? path : `/${path}`;
}

function routeSegments(url: string): string[] {
  return displayPath(url)
    .split('/')
    .filter(Boolean)
    .filter((segment) => segment !== 'api' && !segment.startsWith(':') && !segment.startsWith('{'));
}

function summaryVerb(methods: string[]): string {
  if (methods.length !== 1) return 'Handle request for';
  return SUMMARY_VERBS[methods[0] ?? ''] ?? 'Handle request for';
}

function hasNonEmptyStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => nonEmptyString(item) !== undefined);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
