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
  const source = schema ?? {};
  const normalizedMethods = (Array.isArray(method) ? method : [method])
    .map((item) => item.toUpperCase())
    .filter((item) => HTTP_METHODS.has(item));

  return {
    ...source,
    tags: hasNonEmptyStrings(source.tags) ? source.tags : [inferTag(url)],
    summary: nonEmptyString(source.summary) ?? `${summaryVerb(normalizedMethods)} ${displayPath(url)}`,
  };
}

export function enrichOpenApiDocument(document: OpenApiDocument): OpenApiDocument {
  const paths = document.paths ?? {};
  for (const pathItemValue of Object.values(paths)) {
    if (!isRecord(pathItemValue)) continue;
    for (const method of OPENAPI_OPERATION_METHODS) {
      const operation = pathItemValue[method];
      if (!isRecord(operation)) continue;
      const responses = isRecord(operation.responses) ? operation.responses : {};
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
