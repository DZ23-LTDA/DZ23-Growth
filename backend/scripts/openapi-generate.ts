import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';

type OpenApiDocument = {
  openapi?: string;
  paths?: Record<string, unknown>;
  components?: {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
  servers?: Array<{ url?: string }>;
};

const operationMethods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

const requiredPaths = [
  '/api/health',
  '/api/live',
  '/api/ready',
  '/api/version',
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/sessions',
  '/api/billing/plans',
  '/api/billing/checkout/session',
  '/api/billing/checkout/public-session',
  '/api/billing/checkout/trial-verification',
  '/api/billing/portal/session',
  '/api/license/status',
  '/api/license/features',
  '/api/license/limits',
  '/api/license/check-feature',
  '/api/onboarding/operational/complete',
  '/api/sofia/chat',
  '/api/sofia/message',
  '/api/webhooks/meta/whatsapp',
  '/api/webhooks/evolution/whatsapp',
  '/api/webhooks/stripe',
  '/api/webhooks/stripe/connect',
] as const;

const requiredSchemas = ['ApiSuccessEnvelope', 'ApiErrorEnvelope', 'PaginationMeta'] as const;
const forbiddenTextPatterns = [
  /sk-(proj|or|ant)-/iu,
  /whsec_[a-z0-9]/iu,
  /rk_live_[a-z0-9]/iu,
  /pk_live_[a-z0-9]/iu,
  /EAAV[A-Za-z0-9]/u,
  /GOCSPX-/u,
  /glsa_[A-Za-z0-9]/u,
  /"re_[A-Za-z0-9]{16,}/u,
  /postgresql:\/\/[^:\s]+:[^@\s]+@/iu,
  /redis:\/\/[^:\s]+:[^@\s]+@/iu,
] as const;

const args = new Set(process.argv.slice(2));
const shouldWrite = args.has('--write');
const shouldCheck = args.has('--check') || !shouldWrite;
const artifactPath = resolve(process.cwd(), 'docs', 'openapi', 'dz23-api-1.0.openapi.json');

const document = await generateOpenApiDocument();
const issues = validateOpenApiDocument(document);

if (issues.length > 0) {
  console.error(JSON.stringify({ ok: false, artifactPath, issues }, null, 2));
  process.exit(1);
}

if (shouldWrite) {
  const content = `${JSON.stringify(document, null, 2)}\n`;
  await mkdir(dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, content, 'utf8');
}

if (shouldCheck) {
  const artifact = JSON.parse(await readFile(artifactPath, 'utf8')) as OpenApiDocument;
  const artifactIssues = validateOpenApiDocument(artifact);
  const current = stableStringify(document);
  const stored = stableStringify(artifact);

  if (artifactIssues.length > 0 || current !== stored) {
    console.error(JSON.stringify({
      ok: false,
      artifactPath,
      issues: [
        ...artifactIssues,
        ...(current !== stored ? ['OPENAPI_ARTIFACT_OUT_OF_DATE'] : []),
      ],
    }, null, 2));
    process.exit(1);
  }
}

console.log(JSON.stringify({
  ok: true,
  artifactPath,
  pathCount: Object.keys(document.paths ?? {}).length,
  mode: shouldWrite ? 'write' : 'check',
}, null, 2));

async function generateOpenApiDocument(): Promise<OpenApiDocument> {
  const config = ConfigService.fromEnv({
    ...process.env,
    ...placeholderEnv(),
  });
  const app = await buildApp(config);

  try {
    await app.ready();
    return app.swagger() as OpenApiDocument;
  } finally {
    await app.close();
  }
}

function validateOpenApiDocument(document: OpenApiDocument): string[] {
  const issues: string[] = [];
  const paths = document.paths ?? {};
  const schemas = document.components?.schemas ?? {};
  const securitySchemes = document.components?.securitySchemes ?? {};
  const serialized = JSON.stringify(document);

  if (!document.openapi?.startsWith('3.')) {
    issues.push('OPENAPI_VERSION_INVALID');
  }

  for (const path of requiredPaths) {
    if (!(path in paths)) {
      issues.push(`OPENAPI_PATH_MISSING:${path}`);
    }
  }

  for (const schema of requiredSchemas) {
    if (!(schema in schemas)) {
      issues.push(`OPENAPI_SCHEMA_MISSING:${schema}`);
    }
  }

  if (!('bearerAuth' in securitySchemes)) {
    issues.push('OPENAPI_SECURITY_SCHEME_MISSING:bearerAuth');
  }

  validateOperationalOnboardingContract(paths, issues);
  validateOperationMetadata(paths, issues);
  validateOperationContracts(paths, securitySchemes, issues);

  if ((document.servers ?? []).some((server) => server.url?.includes('localhost'))) {
    issues.push('OPENAPI_SERVER_LOCALHOST_FORBIDDEN');
  }

  for (const pattern of forbiddenTextPatterns) {
    if (pattern.test(serialized)) {
      issues.push('OPENAPI_SENSITIVE_VALUE_PATTERN');
      break;
    }
  }

  return issues;
}

function validateOperationContracts(
  paths: Record<string, unknown>,
  securitySchemes: Record<string, unknown>,
  issues: string[],
): void {
  for (const [path, pathItemValue] of Object.entries(paths)) {
    const pathItem = asRecord(pathItemValue);
    for (const method of operationMethods) {
      if (!(method in pathItem)) continue;
      const operation = asRecord(pathItem[method]);
      const responses = asRecord(operation.responses);
      const defaultResponse = asRecord(responses.default);
      const errorSchema = asRecord(asRecord(asRecord(defaultResponse.content)['application/json']).schema);
      if (errorSchema.$ref !== '#/components/schemas/ApiErrorEnvelope') {
        issues.push(`OPENAPI_OPERATION_ERROR_RESPONSE_MISSING:${method.toUpperCase()}:${path}`);
      }

      if ('requestBody' in operation) {
        const requestBody = asRecord(operation.requestBody);
        const mediaSchema = asRecord(asRecord(asRecord(requestBody.content)['application/json']).schema);
        if (Object.keys(mediaSchema).length === 0) {
          issues.push(`OPENAPI_OPERATION_REQUEST_SCHEMA_MISSING:${method.toUpperCase()}:${path}`);
        }
      }

      if (Array.isArray(operation.security)) {
        for (const requirement of operation.security) {
          for (const scheme of Object.keys(asRecord(requirement))) {
            if (!(scheme in securitySchemes)) {
              issues.push(`OPENAPI_OPERATION_SECURITY_SCHEME_UNKNOWN:${method.toUpperCase()}:${path}:${scheme}`);
            }
          }
        }
      }
    }
  }
}

function validateOperationMetadata(paths: Record<string, unknown>, issues: string[]): void {
  for (const [path, pathItemValue] of Object.entries(paths)) {
    const pathItem = asRecord(pathItemValue);
    for (const method of operationMethods) {
      if (!(method in pathItem)) continue;
      const operation = asRecord(pathItem[method]);
      const tags = Array.isArray(operation.tags) ? operation.tags : [];
      const summary = typeof operation.summary === 'string' ? operation.summary.trim() : '';

      if (tags.length === 0 || tags.some((tag) => typeof tag !== 'string' || tag.trim().length === 0)) {
        issues.push(`OPENAPI_OPERATION_TAGS_MISSING:${method.toUpperCase()}:${path}`);
      }
      if (!summary) {
        issues.push(`OPENAPI_OPERATION_SUMMARY_MISSING:${method.toUpperCase()}:${path}`);
      }
    }
  }
}

function validateOperationalOnboardingContract(paths: Record<string, unknown>, issues: string[]): void {
  const operation = asRecord(asRecord(paths['/api/onboarding/operational/complete']).post);
  const responses = asRecord(operation.responses);
  const successResponse = asRecord(responses['200']);
  const content = asRecord(successResponse.content);
  const schema = asRecord(asRecord(content['application/json']).schema);
  const dataSchema = asRecord(asRecord(schema.properties).data);
  const dataProperties = asRecord(dataSchema.properties);
  const required = Array.isArray(dataSchema.required) ? dataSchema.required : [];
  const activationStatus = asRecord(dataProperties.activationStatus);
  const activationStates = Array.isArray(activationStatus.enum) ? activationStatus.enum : [];
  const unavailableModules = asRecord(dataProperties.unavailableModules);
  const unavailableModuleItem = asRecord(unavailableModules.items);
  const unavailableModuleRequired = Array.isArray(unavailableModuleItem.required) ? unavailableModuleItem.required : [];

  for (const field of ['activationStatus', 'activatedModules', 'unavailableModules', 'nichePackage']) {
    if (!required.includes(field)) issues.push(`OPENAPI_ONBOARDING_RESPONSE_FIELD_REQUIRED:${field}`);
  }

  for (const state of ['channel_pending', 'profile_complete', 'plan_upgrade_required']) {
    if (!activationStates.includes(state)) issues.push(`OPENAPI_ONBOARDING_ACTIVATION_STATUS_MISSING:${state}`);
  }

  if (unavailableModules.type !== 'array' || unavailableModuleItem.type !== 'object') {
    issues.push('OPENAPI_ONBOARDING_UNAVAILABLE_MODULES_SCHEMA_INVALID');
  }

  for (const field of ['moduleId', 'featureKey', 'reasonCode']) {
    if (!unavailableModuleRequired.includes(field)) issues.push(`OPENAPI_ONBOARDING_UNAVAILABLE_MODULE_FIELD_REQUIRED:${field}`);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortObject(value));
}

function sortObject(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObject);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortObject(item)]),
    );
  }

  return value;
}

function placeholderEnv(): NodeJS.ProcessEnv {
  return {
    APP_PUBLIC_URL: 'https://app.dz23.com.br',
    API_PUBLIC_URL: 'https://api.dz23.com.br',
    API_INTERNAL_URL: 'http://dz23-api:3333',
    AUTH_PUBLIC_URL: 'https://api.dz23.com.br/auth',
    STORAGE_INTERNAL_URL: 'http://minio-dz23:9000',
    QDRANT_INTERNAL_URL: 'http://qdrant-dz23:6333',
    EVOLUTION_INTERNAL_URL: 'http://evolution:8080',
    MINIO_INTERNAL_ENDPOINT: 'http://minio-dz23:9000',
    MINIO_BUCKET_DZ23_STORAGE: 'dz23-storage',
    STORAGE_PROVIDER: 's3',
    DATABASE_URL: 'postgresql://placeholder_user:placeholder_password@127.0.0.1:1/dz23',
    DATABASE_POOL_MAX: '3',
    DATABASE_POOL_MIN: '0',
    DATABASE_IDLE_TIMEOUT: '1000',
    DATABASE_CONNECTION_TIMEOUT: '100',
    DATABASE_STATEMENT_TIMEOUT: '100',
    DATABASE_IDLE_IN_TRANSACTION_TIMEOUT: '1000',
    DATABASE_LOCK_TIMEOUT: '100',
    DATABASE_SSL: 'false',
    DATABASE_RETRY_ATTEMPTS: '1',
    DATABASE_RETRY_BACKOFF: '0',
    JWT_SECRET: 'placeholder-jwt-secret-at-least-32-chars',
    JWT_ISSUER: 'dz23-api',
    JWT_AUDIENCE: 'dz23-app',
    JWT_ALLOWED_ALGORITHMS: 'HS256',
    JWT_CLOCK_TOLERANCE_SECONDS: '30',
    REDIS_URL: 'redis://localhost:6379',
    REDIS_TLS: 'false',
    REDIS_CONNECTION_TIMEOUT: '100',
    REDIS_COMMAND_TIMEOUT: '100',
    REDIS_RETRY_ATTEMPTS: '1',
    REDIS_RETRY_BACKOFF: '0',
    REDIS_KEY_PREFIX: 'dz23:openapi:',
    MINIO_ENDPOINT: 'http://minio-dz23:9000',
    MINIO_ACCESS_KEY: 'placeholder-minio-access-key',
    MINIO_SECRET_KEY: 'placeholder-minio-secret-key',
    MINIO_REGION: 'us-east-1',
    MINIO_USE_SSL: 'false',
    STORAGE_SIGNED_URL_TTL_SECONDS: '900',
    QDRANT_URL: 'http://qdrant-dz23:6333',
    QDRANT_API_KEY: 'placeholder-qdrant-api-key',
    QDRANT_COLLECTION_PREFIX: 'dz23',
    QDRANT_VECTOR_SIZE: '8',
    QDRANT_DISTANCE: 'Cosine',
    QDRANT_TIMEOUT_MS: '100',
    QDRANT_RETRY_ATTEMPTS: '1',
    QDRANT_RETRY_BACKOFF_MS: '0',
    AI_MEMORY_ENABLED: 'true',
    AI_MEMORY_DEFAULT_TOP_K: '3',
    AI_MEMORY_SCORE_THRESHOLD: '0.7',
    EVOLUTION_URL: 'http://evolution:8080',
    WHATSAPP_VERIFY_TOKEN: 'placeholder-whatsapp-verify-token',
    WHATSAPP_APP_SECRET: '',
    NODE_ENV: 'test',
    HOST: '0.0.0.0',
    PORT: '3333',
    LOG_LEVEL: 'silent',
    SERVICE_NAME: 'dz23-backend',
    SERVICE_VERSION: '1.0.0',
    BUILD_SHA: 'placeholder-build-sha',
    CORS_ORIGIN: 'https://app.dz23.com.br',
    RATE_LIMIT_MAX: '300',
    RATE_LIMIT_SESSION_MAX: '1200',
    RATE_LIMIT_WINDOW: '1 minute',
    METRICS_ENABLED: 'true',
    TRACING_ENABLED: 'false',
    FEATURE_FLAGS_ENABLED: 'false',
    BILLING_ENABLED: 'true',
    INTERNAL_ROUTES_ENABLED: 'false',
    INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'test,development',
    INTERNAL_SERVICE_TOKEN: 'placeholder-internal-service-token-at-least-32-chars',
    INTERNAL_SERVICE_NAME: 'dz23-internal',
    INTERNAL_SERVICE_ALLOWED_NAMES: 'dz23-internal',
    INTERNAL_ROUTES_ALLOWED_IPS: '',
    INTERNAL_ROUTES_ALLOWED_CIDRS: '',
    INTERNAL_TRUST_PROXY_HEADERS: 'false',
    INTERNAL_TRUSTED_PROXY_CIDRS: '',
  };
}
