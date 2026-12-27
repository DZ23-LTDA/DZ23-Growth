import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';

type SmokeEndpoint = {
  method: 'GET' | 'POST';
  path: string;
  authenticated?: boolean;
  body?: unknown;
  query?: Record<string, string | undefined>;
};

type SmokeCheck = {
  name: string;
  method: SmokeEndpoint['method'];
  path: string;
  ok: boolean;
  status?: number;
  skipped?: boolean;
  errorCode?: string;
  detail?: string;
};

type SmokeTestResult = {
  ok: boolean;
  checkedAt: string;
  baseUrl?: string;
  checks: SmokeCheck[];
  warnings: string[];
};

type SmokeTestOptions = {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  fetchImpl?: typeof fetch;
};

type LoginEnvelope = {
  success?: boolean;
  data?: {
    accessToken?: string;
    refreshToken?: string;
    tenant?: {
      tenantId?: string;
    };
    companies?: Array<{
      companyId?: string;
    }>;
  };
};

type ApiEnvelope = {
  success?: boolean;
  data?: unknown;
};

type PublicCheckoutSmokeBody = {
  ownerEmail: string;
  ownerName: string;
  companyName: string;
  planCode: 'professional' | 'business';
  interval: 'monthly' | 'yearly';
  successUrl: string;
  cancelUrl: string;
  phone?: string;
  consents: { termsVersion: string; privacyVersion: string; acceptedAt: string };
  trial: false;
};

const publicChecks: SmokeEndpoint[] = [
  { method: 'GET', path: '/api/health' },
  { method: 'GET', path: '/api/live' },
  { method: 'GET', path: '/api/ready' },
  { method: 'GET', path: '/api/version' },
  { method: 'GET', path: '/api/billing/plans' },
];

const gitShaPattern = /^[a-f0-9]{7,40}$/iu;
const requiredSecurityHeaders = [
  'strict-transport-security',
  'x-frame-options',
  'content-security-policy',
  'x-content-type-options',
  'referrer-policy',
  'permissions-policy',
] as const;

const publicBundleForbiddenPatterns = [
  '@/mocks/tenant',
  'mock-company',
  'tenant_demo',
  'MockProvider',
  'mockUser',
  'mockCompanies',
  'mockMemberships',
  'mockTenants',
  'Mock Sofia',
  'DataProvider: mock',
  'mock-instance',
  'MOCK-QR-CODE',
  'TEF Mock',
  'Produto Demo',
  'PIN padrao demo',
  'PIN de desenvolvimento',
  'Simular pesagem',
  'Simular offline',
  'Conexao registrada no simulador local',
  'Teste registrado no simulador local',
  'Falha no teste do simulador local',
  'op_admin',
  '"1234"',
] as const;

function isSet(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function resolveAuthPassword(env: NodeJS.ProcessEnv): string | undefined {
  if (isSet(env.AUTH_PASSWORD)) {
    return env.AUTH_PASSWORD;
  }

  if (!isSet(env.AUTH_PASSWORD_FILE)) {
    return undefined;
  }

  return readFileSync(env.AUTH_PASSWORD_FILE, 'utf8').trim();
}

function safeBaseUrl(rawUrl: string | undefined): URL | null {
  if (!isSet(rawUrl)) {
    return null;
  }

  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

function joinUrl(baseUrl: URL, path: string): string {
  return new URL(path, baseUrl).toString();
}

function joinUrlWithQuery(baseUrl: URL, endpoint: SmokeEndpoint): string {
  const url = new URL(endpoint.path, baseUrl);
  for (const [key, value] of Object.entries(endpoint.query ?? {})) {
    if (isSet(value)) {
      url.searchParams.set(key, value);
    }
  }

  return url.toString();
}

function validateHttpSecurityPolicy(check: SmokeCheck, response: Response): SmokeCheck {
  if (!check.ok) {
    return check;
  }

  const cacheControl = response.headers.get('cache-control');
  if (!cacheControl?.toLowerCase().includes('no-store')) {
    return {
      ...check,
      ok: false,
      errorCode: 'CACHE_CONTROL_NOT_NO_STORE',
      detail: 'response must include Cache-Control: no-store',
    };
  }

  const missingHeaders = requiredSecurityHeaders.filter((header) => !response.headers.has(header));
  if (missingHeaders.length > 0) {
    return {
      ...check,
      ok: false,
      errorCode: 'SECURITY_HEADERS_MISSING',
      detail: `missing headers: ${missingHeaders.join(', ')}`,
    };
  }

  return check;
}

function sanitizedRequestFailureDetail(error: unknown): string {
  const values: string[] = [];
  let current: unknown = error;

  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, unknown>;
    for (const key of ['code', 'name', 'message']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        values.push(value.toLowerCase());
      }
    }
    current = record.cause;
  }

  const summary = values.join(' ');

  if (summary.includes('cert') || summary.includes('tls') || summary.includes('ssl') || summary.includes('trust')) {
    return 'TLS_OR_CERTIFICATE_FAILURE';
  }

  if (summary.includes('enotfound') || summary.includes('dns') || summary.includes('getaddrinfo')) {
    return 'DNS_FAILURE';
  }

  if (
    summary.includes('econnrefused')
    || summary.includes('econnreset')
    || summary.includes('etimedout')
    || summary.includes('timeout')
    || summary.includes('socket')
  ) {
    return 'CONNECTION_FAILURE';
  }

  return 'REQUEST_FAILED';
}

function shouldScanPublicSiteBundle(env: NodeJS.ProcessEnv): boolean {
  return env.SMOKE_PUBLIC_SITE_BUNDLE_SCAN === 'true';
}

function publicScriptUrlsFromHtml(siteUrl: URL, html: string): string[] {
  const scripts = new Set<string>();
  const scriptPattern = /<script\b[^>]*\bsrc\s*=\s*(["'])(?<src>.*?)\1[^>]*>/giu;
  let match = scriptPattern.exec(html);

  while (match) {
    const src = match.groups?.src?.trim();
    if (src) {
      try {
        const scriptUrl = new URL(src, siteUrl);
        if (scriptUrl.pathname.endsWith('.js')) {
          scripts.add(scriptUrl.toString());
        }
      } catch {
        // Ignore malformed script references; the frontend smoke checks real fetches below.
      }
    }
    match = scriptPattern.exec(html);
  }

  return [...scripts];
}

async function scanPublicSiteBundle(
  siteUrl: URL,
  html: string,
  fetchImpl: typeof fetch,
  check: SmokeCheck,
): Promise<SmokeCheck> {
  const scriptUrls = publicScriptUrlsFromHtml(siteUrl, html);
  if (scriptUrls.length === 0) {
    return {
      ...check,
      detail: 'public bundle scan enabled; no javascript assets were found',
    };
  }

  for (const scriptUrl of scriptUrls) {
    try {
      const response = await fetchImpl(scriptUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/javascript,text/javascript,*/*',
        },
      });

      if (!response.ok) {
        return {
          ...check,
          ok: false,
          errorCode: 'PUBLIC_BUNDLE_ASSET_FETCH_FAILED',
          detail: 'public frontend bundle asset could not be fetched',
        };
      }

      const content = await response.text();
      if (publicBundleForbiddenPatterns.some((pattern) => content.includes(pattern))) {
        return {
          ...check,
          ok: false,
          errorCode: 'PUBLIC_BUNDLE_FORBIDDEN_ARTIFACT',
          detail: 'public frontend bundle contains forbidden development artifacts',
        };
      }
    } catch (error) {
      return {
        ...check,
        ok: false,
        errorCode: 'PUBLIC_BUNDLE_ASSET_FETCH_FAILED',
        detail: sanitizedRequestFailureDetail(error),
      };
    }
  }

  return {
    ...check,
    detail: `public bundle scan passed for ${scriptUrls.length} javascript asset(s)`,
  };
}

async function runPublicSiteSmoke(
  rawUrl: string | undefined,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv,
): Promise<SmokeCheck | null> {
  if (!isSet(rawUrl)) {
    return null;
  }

  const siteUrl = safeBaseUrl(rawUrl);
  if (!siteUrl) {
    return {
      name: 'PUBLIC_SITE_URL',
      method: 'GET',
      path: '/',
      ok: false,
      errorCode: 'PUBLIC_SITE_URL_INVALID',
    };
  }

  try {
    const scanBundle = shouldScanPublicSiteBundle(env);
    const response = await fetchImpl(siteUrl.toString(), {
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
      },
    });

    const html = scanBundle && response.ok ? await response.text() : '';
    const check = validateHttpSecurityPolicy({
      name: 'GET public site',
      method: 'GET',
      path: siteUrl.origin,
      ok: response.ok,
      status: response.status,
      ...(response.ok ? {} : { errorCode: 'HTTP_STATUS_NOT_OK' }),
    }, response);

    if (!scanBundle || !check.ok) {
      return check;
    }

    return scanPublicSiteBundle(siteUrl, html, fetchImpl, check);
  } catch (error) {
    return {
      name: 'GET public site',
      method: 'GET',
      path: siteUrl.origin,
      ok: false,
      errorCode: 'REQUEST_FAILED',
      detail: sanitizedRequestFailureDetail(error),
    };
  }
}

function publicSiteUrls(env: NodeJS.ProcessEnv): string[] {
  const urls = [
    ...(env.SMOKE_PUBLIC_SITE_URLS ?? '').split(','),
    env.SMOKE_PUBLIC_SITE_URL ?? '',
  ]
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  return [...new Set(urls)];
}

function resolveAuthOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.SMOKE_AUTH_ORIGIN?.trim();
  const candidate = explicit || publicSiteUrls(env)[0] || 'https://app.dz23.com.br';

  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

async function runEndpoint(
  baseUrl: URL,
  endpoint: SmokeEndpoint,
  fetchImpl: typeof fetch,
  accessToken?: string,
  requestOrigin?: string,
  requestCookie?: string,
): Promise<SmokeCheck> {
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (endpoint.body) {
      headers['Content-Type'] = 'application/json';
    }

    if (endpoint.authenticated && accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    if (requestOrigin) {
      headers.Origin = requestOrigin;
    }
    if (requestCookie) {
      headers.Cookie = requestCookie;
    }

    const requestInit: RequestInit = {
      method: endpoint.method,
      headers,
      ...(endpoint.body ? { body: JSON.stringify(endpoint.body) } : {}),
    };
    const response = await fetchImpl(joinUrlWithQuery(baseUrl, endpoint), requestInit);

    const check = {
      name: `${endpoint.method} ${endpoint.path}`,
      method: endpoint.method,
      path: endpoint.path,
      ok: response.ok,
      status: response.status,
      ...(response.ok ? {} : { errorCode: 'HTTP_STATUS_NOT_OK' }),
    };

    return endpoint.path === '/api/health'
      ? validateHttpSecurityPolicy(check, response)
      : check;
  } catch {
    return {
      name: `${endpoint.method} ${endpoint.path}`,
      method: endpoint.method,
      path: endpoint.path,
      ok: false,
      errorCode: 'REQUEST_FAILED',
    };
  }
}

function normalizeBillingPortalCheck(check: SmokeCheck): SmokeCheck {
  if (check.path !== '/api/billing/portal/session') {
    return check;
  }

  if (check.ok) {
    return check;
  }

  if (check.status && [400, 404, 409].includes(check.status)) {
    const { errorCode: _errorCode, ...controlledCheck } = check;

    return {
      ...controlledCheck,
      ok: true,
      detail: 'controlled portal unavailable state; Stripe customer may not exist yet',
    };
  }

  return check;
}

type AuthSmokeContext = {
  accessToken: string;
  refreshCookie?: string;
  tenantId?: string;
  companyId?: string;
};

function responseCookieHeader(response: Response): string | undefined {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies = headers.getSetCookie?.() ?? [response.headers.get('set-cookie') ?? ''];
  const cookiePairs = setCookies
    .map((value) => value.split(';', 1)[0]?.trim() ?? '')
    .filter((value) => value.includes('='));
  return cookiePairs.length > 0 ? cookiePairs.join('; ') : undefined;
}

async function login(
  baseUrl: URL,
  email: string,
  password: string,
  fetchImpl: typeof fetch,
  requestOrigin: string,
): Promise<{ check: SmokeCheck; auth?: AuthSmokeContext }> {
  try {
    const response = await fetchImpl(joinUrl(baseUrl, '/api/auth/login'), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: requestOrigin,
      },
      body: JSON.stringify({ email, password }),
    });
    const check: SmokeCheck = {
      name: 'POST /api/auth/login',
      method: 'POST',
      path: '/api/auth/login',
      ok: response.ok,
      status: response.status,
      ...(response.ok ? {} : { errorCode: 'HTTP_STATUS_NOT_OK' }),
    };

    if (!response.ok) {
      return { check };
    }

    const body = await response.json() as LoginEnvelope;
    const accessToken = body.data?.accessToken;
    if (!body.success || !isSet(accessToken)) {
      return {
        check: {
          ...check,
          ok: false,
          errorCode: 'AUTH_LOGIN_INVALID_RESPONSE',
        },
      };
    }
    const refreshCookie = responseCookieHeader(response)
      ?? (body.data?.refreshToken ? `__Host-dz23_rt=${body.data.refreshToken}` : undefined);

    return {
      check,
      auth: {
        accessToken,
        ...(refreshCookie ? { refreshCookie } : {}),
        ...(body.data?.tenant?.tenantId ? { tenantId: body.data.tenant.tenantId } : {}),
        ...(body.data?.companies?.[0]?.companyId ? { companyId: body.data.companies[0].companyId } : {}),
      },
    };
  } catch {
    return {
      check: {
        name: 'POST /api/auth/login',
        method: 'POST',
        path: '/api/auth/login',
        ok: false,
        errorCode: 'REQUEST_FAILED',
      },
    };
  }
}

function dataFromEnvelope(value: unknown): unknown {
  if (value && typeof value === 'object' && 'data' in value) {
    return (value as ApiEnvelope).data;
  }

  return value;
}

function readStringPath(value: unknown, path: string): string | undefined {
  const found = path.split('.').reduce<unknown>((current, key) => {
    if (current && typeof current === 'object' && key in current) {
      return (current as Record<string, unknown>)[key];
    }

    return undefined;
  }, value);

  return typeof found === 'string' && found.trim().length > 0 ? found : undefined;
}

function validateVersionCheck(check: SmokeCheck, data: unknown, env: NodeJS.ProcessEnv): SmokeCheck {
  if (!check.ok) {
    return check;
  }

  const build = readStringPath(data, 'build');
  if (!build || !gitShaPattern.test(build)) {
    return {
      ...check,
      ok: false,
      errorCode: 'API_VERSION_BUILD_SHA_INVALID',
      detail: 'api version build must be the deployed git commit hash',
    };
  }

  if (isSet(env.SMOKE_EXPECT_BUILD_SHA) && build.toLowerCase() !== env.SMOKE_EXPECT_BUILD_SHA.trim().toLowerCase()) {
    return {
      ...check,
      ok: false,
      errorCode: 'API_VERSION_BUILD_SHA_MISMATCH',
      detail: 'api version build does not match SMOKE_EXPECT_BUILD_SHA',
    };
  }

  return check;
}

async function runJsonEndpoint(
  baseUrl: URL,
  endpoint: SmokeEndpoint,
  fetchImpl: typeof fetch,
  accessToken?: string,
  requestOrigin?: string,
  requestCookie?: string,
): Promise<{ check: SmokeCheck; data?: unknown; responseCookie?: string }> {
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (endpoint.body) {
      headers['Content-Type'] = 'application/json';
    }
    if (endpoint.authenticated && accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    if (requestOrigin) {
      headers.Origin = requestOrigin;
    }
    if (requestCookie) {
      headers.Cookie = requestCookie;
    }

    const response = await fetchImpl(joinUrlWithQuery(baseUrl, endpoint), {
      method: endpoint.method,
      headers,
      ...(endpoint.body ? { body: JSON.stringify(endpoint.body) } : {}),
    });
    const rawBody = await response.text();
    const parsed = rawBody.length > 0 ? JSON.parse(rawBody) as unknown : undefined;
    const responseCookie = responseCookieHeader(response);

    return {
      check: {
        name: `${endpoint.method} ${endpoint.path}`,
        method: endpoint.method,
        path: endpoint.path,
        ok: response.ok,
        status: response.status,
        ...(response.ok ? {} : { errorCode: 'HTTP_STATUS_NOT_OK' }),
      },
      data: dataFromEnvelope(parsed),
      ...(responseCookie ? { responseCookie } : {}),
    };
  } catch {
    return {
      check: {
        name: `${endpoint.method} ${endpoint.path}`,
        method: endpoint.method,
        path: endpoint.path,
        ok: false,
        errorCode: 'REQUEST_FAILED',
      },
    };
  }
}

function publicCheckoutBody(env: NodeJS.ProcessEnv, checkedAt: string): PublicCheckoutSmokeBody {
  const suffix = checkedAt.replace(/\D/g, '').slice(0, 14);
  const planCode = env.SMOKE_PUBLIC_PLAN_CODE === 'business' ? 'business' : 'professional';
  const interval = env.SMOKE_PUBLIC_BILLING_INTERVAL === 'yearly' ? 'yearly' : 'monthly';

  return {
    ownerEmail: env.SMOKE_PUBLIC_OWNER_EMAIL ?? `smoke-public-${suffix}@dz23.local`,
    ownerName: env.SMOKE_PUBLIC_OWNER_NAME ?? 'DZ23 Public Smoke',
    companyName: env.SMOKE_PUBLIC_COMPANY_NAME ?? `DZ23 Public Smoke ${suffix}`,
    planCode,
    interval,
    successUrl: env.SMOKE_PUBLIC_SUCCESS_URL ?? 'https://app.dz23.com.br/checkout/success?smoke=public',
    cancelUrl: env.SMOKE_PUBLIC_CANCEL_URL ?? 'https://app.dz23.com.br/checkout/cancel?smoke=public',
    consents: {
      termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
      privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
      acceptedAt: checkedAt,
    },
    // O teste grátis pede o código do e-mail; a fumaça confere o caminho de contratação sem teste.
    trial: false,
    ...(isSet(env.SMOKE_PUBLIC_PHONE) ? { phone: env.SMOKE_PUBLIC_PHONE } : {}),
  };
}

async function runPublicCheckoutSmoke(
  baseUrl: URL,
  env: NodeJS.ProcessEnv,
  checkedAt: string,
  fetchImpl: typeof fetch,
): Promise<SmokeCheck> {
  if (env.SMOKE_PUBLIC_CHECKOUT !== 'true') {
    return {
      name: 'POST /api/billing/checkout/public-session',
      method: 'POST',
      path: '/api/billing/checkout/public-session',
      ok: true,
      skipped: true,
      detail: 'set SMOKE_PUBLIC_CHECKOUT=true to create a public Stripe Checkout Session',
    };
  }

  const result = await runJsonEndpoint(baseUrl, {
    method: 'POST',
    path: '/api/billing/checkout/public-session',
    body: publicCheckoutBody(env, checkedAt),
  }, fetchImpl);
  if (env.SMOKE_PUBLIC_EXPECT_CONFLICT === 'true') {
    return {
      ...result.check,
      ok: result.check.status === 409,
      ...(result.check.status === 409 ? {} : { errorCode: 'PUBLIC_CHECKOUT_CONFLICT_NOT_REJECTED' }),
      detail: 'expected existing-owner email conflict before Stripe Checkout Session creation',
    };
  }

  const checkoutSessionId = readStringPath(result.data, 'checkoutSessionId');
  const checkoutUrl = readStringPath(result.data, 'url');

  if (result.check.ok && (!checkoutSessionId || !checkoutUrl)) {
    return {
      ...result.check,
      ok: false,
      errorCode: 'PUBLIC_CHECKOUT_INVALID_RESPONSE',
    };
  }

  return result.check;
}

async function runAuthenticatedSmoke(
  baseUrl: URL,
  auth: AuthSmokeContext,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  requestOrigin: string,
): Promise<SmokeCheck[]> {
  const checks: SmokeCheck[] = [];
  const me = await runJsonEndpoint(baseUrl, {
    method: 'GET',
    path: '/api/auth/me',
    authenticated: true,
  }, fetchImpl, auth.accessToken, requestOrigin);
  checks.push(me.check);

  const meData = me.data;
  const tenantId = auth.tenantId ?? readStringPath(meData, 'tenant.tenantId');
  const companyId = auth.companyId
    ?? readStringPath(meData, 'companies.0.companyId')
    ?? readStringPath(meData, 'currentSession.companyId');
  const sessionId = readStringPath(meData, 'currentSession.sessionId');

  checks.push((await runEndpoint(baseUrl, {
    method: 'GET',
    path: '/api/auth/sessions',
    authenticated: true,
  }, fetchImpl, auth.accessToken, requestOrigin)));

  checks.push((await runEndpoint(baseUrl, {
    method: 'GET',
    path: '/api/license/status',
    authenticated: true,
    query: { companyId },
  }, fetchImpl, auth.accessToken, requestOrigin)));

  checks.push((await runEndpoint(baseUrl, {
    method: 'GET',
    path: '/api/license/features',
    authenticated: true,
    query: { companyId },
  }, fetchImpl, auth.accessToken, requestOrigin)));

  checks.push((await runEndpoint(baseUrl, {
    method: 'GET',
    path: '/api/license/limits',
    authenticated: true,
    query: { companyId },
  }, fetchImpl, auth.accessToken, requestOrigin)));

  checks.push((await runEndpoint(baseUrl, {
    method: 'POST',
    path: '/api/license/check-feature',
    authenticated: true,
    body: {
      featureKey: env.SMOKE_FEATURE_KEY ?? 'sofia.ai',
      companyId,
    },
  }, fetchImpl, auth.accessToken, requestOrigin)));

  checks.push((await runEndpoint(baseUrl, {
    method: 'POST',
    path: '/api/sofia/chat',
    authenticated: true,
    body: {
      type: 'text',
      text: env.SMOKE_SOFIA_TEXT ?? 'Smoke operacional DZ23: responda apenas ok.',
      ...(companyId ? { channelKey: companyId } : {}),
    },
  }, fetchImpl, auth.accessToken, requestOrigin)));

  const checkoutEnabled = env.SMOKE_CHECKOUT === 'true';
  if (checkoutEnabled && tenantId && companyId) {
    checks.push((await runEndpoint(baseUrl, {
      method: 'POST',
      path: '/api/billing/checkout/session',
      authenticated: true,
      body: {
        tenantId,
        companyId,
        planCode: env.SMOKE_PLAN_CODE ?? 'professional',
        interval: env.SMOKE_BILLING_INTERVAL ?? 'monthly',
        successUrl: env.SMOKE_SUCCESS_URL ?? 'https://app.dz23.com.br/planos?checkout=success',
        cancelUrl: env.SMOKE_CANCEL_URL ?? 'https://app.dz23.com.br/planos?checkout=cancel',
      },
    }, fetchImpl, auth.accessToken, requestOrigin)));

    checks.push(normalizeBillingPortalCheck(await runEndpoint(baseUrl, {
      method: 'POST',
      path: '/api/billing/portal/session',
      authenticated: true,
      body: {
        tenantId,
        companyId,
        returnUrl: env.SMOKE_RETURN_URL ?? 'https://app.dz23.com.br/planos',
      },
    }, fetchImpl, auth.accessToken, requestOrigin)));
  } else {
    checks.push({
      name: 'POST /api/billing/checkout/session',
      method: 'POST',
      path: '/api/billing/checkout/session',
      ok: true,
      skipped: true,
      detail: checkoutEnabled ? 'tenant/company unavailable' : 'set SMOKE_CHECKOUT=true to create a Stripe Checkout Session',
    });
  }

  if (auth.refreshCookie && sessionId) {
    const refresh = await runJsonEndpoint(baseUrl, {
      method: 'POST',
      path: '/api/auth/refresh',
      body: {
        sessionId,
      },
    }, fetchImpl, undefined, requestOrigin, auth.refreshCookie);
    checks.push(refresh.check);
    const refreshedAccessToken = readStringPath(refresh.data, 'accessToken') ?? auth.accessToken;
    const rotatedRefreshCookie = refresh.responseCookie ?? auth.refreshCookie;

    checks.push((await runEndpoint(baseUrl, {
      method: 'POST',
      path: '/api/auth/logout',
      authenticated: true,
      body: { sessionId },
    }, fetchImpl, refreshedAccessToken, requestOrigin, rotatedRefreshCookie)));

    const postLogout = await runEndpoint(baseUrl, {
      method: 'GET',
      path: '/api/auth/me',
      authenticated: true,
    }, fetchImpl, refreshedAccessToken, requestOrigin);
    checks.push({
      ...postLogout,
      name: 'GET /api/auth/me after logout',
      ok: postLogout.status === 401,
      ...(postLogout.status === 401 ? {} : { errorCode: 'AUTH_ME_AFTER_LOGOUT_NOT_REJECTED' }),
    });
  } else {
    checks.push({
      name: 'POST /api/auth/refresh',
      method: 'POST',
      path: '/api/auth/refresh',
      ok: true,
      skipped: true,
      detail: 'refresh token or current session id unavailable',
    });
  }

  return checks;
}

export function formatSmokeTestResult(result: SmokeTestResult): string {
  return JSON.stringify({
    ok: result.ok,
    checkedAt: result.checkedAt,
    baseUrl: result.baseUrl,
    checks: result.checks,
    warnings: result.warnings,
  }, null, 2);
}

export async function runProductionSmokeTest(options: SmokeTestOptions = {}): Promise<SmokeTestResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const checkedAt = (options.now ?? new Date()).toISOString();
  const baseUrl = safeBaseUrl(env.API_BASE_URL ?? env.API_PUBLIC_URL);
  const checks: SmokeCheck[] = [];
  const warnings: string[] = [];

  if (!baseUrl) {
    return {
      ok: false,
      checkedAt,
      checks: [{
        name: 'API_BASE_URL or API_PUBLIC_URL',
        method: 'GET',
        path: '/',
        ok: false,
        errorCode: 'API_BASE_URL_INVALID',
      }],
      warnings,
    };
  }

  for (const endpoint of publicChecks) {
    if (endpoint.path === '/api/version') {
      const version = await runJsonEndpoint(baseUrl, endpoint, fetchImpl);
      checks.push(validateVersionCheck(version.check, version.data, env));
      continue;
    }

    checks.push(await runEndpoint(baseUrl, endpoint, fetchImpl));
  }

  for (const publicSiteUrl of publicSiteUrls(env)) {
    const publicSiteCheck = await runPublicSiteSmoke(publicSiteUrl, fetchImpl, env);
    if (publicSiteCheck) {
      checks.push(publicSiteCheck);
    }
  }

  checks.push(await runPublicCheckoutSmoke(baseUrl, env, checkedAt, fetchImpl));

  const hasEmail = isSet(env.AUTH_EMAIL);
  const resolvedAuthPassword = resolveAuthPassword(env);
  const hasPassword = isSet(resolvedAuthPassword);

  if (hasEmail && hasPassword) {
    const authOrigin = resolveAuthOrigin(env);
    if (!authOrigin) {
      checks.push({
        name: 'SMOKE_AUTH_ORIGIN',
        method: 'POST',
        path: '/api/auth/login',
        ok: false,
        errorCode: 'SMOKE_AUTH_ORIGIN_INVALID',
      });
      return {
        ok: false,
        checkedAt,
        baseUrl: baseUrl.origin,
        checks,
        warnings,
      };
    }
    const auth = await login(baseUrl, env.AUTH_EMAIL as string, resolvedAuthPassword, fetchImpl, authOrigin);
    checks.push(auth.check);

    if (auth.auth) {
      checks.push(...await runAuthenticatedSmoke(baseUrl, auth.auth, env, fetchImpl, authOrigin));
    }
  } else if (hasEmail || isSet(env.AUTH_PASSWORD) || isSet(env.AUTH_PASSWORD_FILE)) {
    checks.push({
      name: 'AUTH_CREDENTIALS',
      method: 'POST',
      path: '/api/auth/login',
      ok: false,
      errorCode: 'AUTH_CREDENTIALS_INCOMPLETE',
    });
  } else {
    warnings.push('AUTH_EMAIL/AUTH_PASSWORD or AUTH_PASSWORD_FILE not provided; login and /api/auth/me checks were skipped.');
    checks.push({
      name: 'POST /api/auth/login',
      method: 'POST',
      path: '/api/auth/login',
      ok: true,
      skipped: true,
    });
  }

  return {
    ok: checks.every((check) => check.ok),
    checkedAt,
    baseUrl: baseUrl.origin,
    checks,
    warnings,
  };
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

async function runCli(): Promise<void> {
  const result = await runProductionSmokeTest();
  const output = formatSmokeTestResult(result);

  if (result.ok) {
    console.log(output);
    return;
  }

  console.error(output);
  process.exit(1);
}

if (isDirectExecution) {
  void runCli();
}
