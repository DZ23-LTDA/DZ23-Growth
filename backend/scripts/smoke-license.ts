import { randomBytes } from 'node:crypto';

import { Client } from 'pg';

import {
  Argon2PasswordVerifier,
  CredentialRepositoryFactory,
  CredentialsService,
} from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  CreateInitialPlatformOwnerUseCase,
  DrizzlePlatformOwnerRepository,
} from '../api/src/platform/initial-owner/index.js';

import { cleanupOperationalTestUser, type CleanupResult } from './smoke-license-cleanup.js';

type ApiEnvelope<TData = unknown> = {
  success?: boolean;
  data?: TData;
  error?: {
    code?: string;
    message?: string;
  };
  requestId?: string;
};

type LoginData = {
  accessToken?: string;
  refreshToken?: string;
};

type MeData = {
  user?: {
    userId?: string;
    id?: string;
    email?: string;
    status?: string;
  };
  tenant?: {
    tenantId?: string;
    id?: string;
  };
  companies?: Array<{
    companyId?: string;
    id?: string;
  }>;
  effectiveRole?: string;
  permissions?: string[];
};

type SessionsData = {
  sessions?: Array<{
    sessionId?: string;
    current?: boolean;
  }>;
};

type BillingPlansData = {
  plans?: Array<{
    code?: string;
    limits?: Record<string, unknown>;
  }>;
};

type LicenseStatusData = {
  allowed?: boolean;
  status?: string;
  reasonCode?: string;
};

type LicenseFeaturesData = {
  features?: Array<{
    featureKey?: string;
    allowed?: boolean;
    source?: string;
    reasonCode?: string;
  }>;
};

type LicenseLimitsData = {
  allowed?: boolean;
  limits?: Record<string, unknown>;
  reasonCode?: string;
};

type CheckFeatureData = {
  allowed?: boolean;
  featureKey?: string;
  source?: string;
  reasonCode?: string;
};

type CheckoutData = {
  checkoutSessionId?: string;
  url?: string;
};

type SmokeResult = {
  ok: boolean;
  checks: Record<string, unknown>;
};

class SmokeFailure extends Error {
  constructor(readonly check: string, readonly code: string) {
    super(`${check}:${code}`);
    this.name = 'SmokeFailure';
  }
}

const config = ConfigService.fromEnv();
const database = new DatabaseService(config);
const apiBaseUrl = trimTrailingSlash(config.get('API_PUBLIC_URL'));
const appBaseUrl = trimTrailingSlash(config.get('APP_PUBLIC_URL'));
const safeResults: SmokeResult = {
  ok: false,
  checks: {},
};

let e2eUserId: string | undefined;

try {
  const suffix = randomBytes(5).toString('hex');
  const password = generatePassword();
  const tenantSlug = `dz23-license-smoke-${suffix}`;
  const companySlug = `dz23-license-company-${suffix}`;
  const email = `license-smoke-${suffix}@dz23.local`;

  const owner = await createE2ePlatformOwner({
    email,
    password,
    tenantSlug,
    companySlug,
  });
  if (!owner.success) {
    throw new SmokeFailure('e2eUserCreated', owner.code);
  }

  e2eUserId = owner.user.id;
  safeResults.checks.e2eUserCreated = {
    ok: true,
    created: owner.created,
    idsMasked: true,
  };

  const login = await post<LoginData>('/api/auth/login', {
    email,
    password,
    tenantSlug,
    companySlug,
  });
  assertOk(login, 'login');
  const accessToken = requireString(login.body.data?.accessToken, 'loginAccessToken');
  const refreshToken = requireString(login.body.data?.refreshToken, 'loginRefreshToken');
  safeResults.checks.login = {
    ok: true,
    status: login.status,
    hasAccessToken: true,
    hasRefreshToken: true,
  };

  const me = await get<MeData>('/api/auth/me', accessToken);
  assertOk(me, 'authMe');
  const tenantId = requireString(me.body.data?.tenant?.tenantId ?? me.body.data?.tenant?.id, 'tenantId');
  const companyId = requireString(
    me.body.data?.companies?.find((company) => typeof company.companyId === 'string')?.companyId
      ?? me.body.data?.companies?.[0]?.id,
    'companyId',
  );
  const effectiveRole = requireString(me.body.data?.effectiveRole, 'effectiveRole');
  if (effectiveRole !== 'platform_owner') {
    throw new SmokeFailure('platformOwnerRole', 'ROLE_NOT_PLATFORM_OWNER');
  }
  safeResults.checks.authMe = {
    ok: true,
    status: me.status,
    userStatus: me.body.data?.user?.status,
    effectiveRole,
    hasPlatformAdminPermission: me.body.data?.permissions?.includes('platform:admin') ?? false,
    hasTenantId: true,
    hasCompanyId: true,
  };

  const sessions = await get<SessionsData>('/api/auth/sessions', accessToken);
  assertOk(sessions, 'authSessions');
  const sessionId = requireString(
    sessions.body.data?.sessions?.find((session) => session.current)?.sessionId
      ?? sessions.body.data?.sessions?.[0]?.sessionId,
    'sessionId',
  );
  safeResults.checks.authSessions = {
    ok: true,
    status: sessions.status,
    hasCurrentSession: true,
  };

  const plans = await get<BillingPlansData>('/api/billing/plans');
  assertOk(plans, 'billingPlans');
  const planCodes = new Set((plans.body.data?.plans ?? []).map((plan) => plan.code));
  for (const code of ['starter', 'professional', 'business', 'enterprise']) {
    if (!planCodes.has(code)) {
      throw new SmokeFailure('billingPlans', `PLAN_${code.toUpperCase()}_MISSING`);
    }
  }
  const professional = (plans.body.data?.plans ?? []).find((plan) => plan.code === 'professional');
  // As seis chaves de D18 (PlanLimitKey).
  const requiredLimits = [
    'users',
    'companies',
    'whatsappNumbers',
    'fiscalDocumentsPerMonth',
    'sofiaMessagesPerMonth',
    'storageGb',
  ];
  const missingLimits = requiredLimits.filter((key) => !(key in (professional?.limits ?? {})));
  if (missingLimits.length > 0) {
    throw new SmokeFailure('billingPlans', `MISSING_LIMITS_${missingLimits.join('_')}`);
  }
  safeResults.checks.billingPlans = {
    ok: true,
    status: plans.status,
    planCount: plans.body.data?.plans?.length ?? 0,
    requiredLimitsPresent: true,
  };

  const auditBefore = await countAdminBypassEvents(tenantId, companyId);

  const licenseStatus = await get<LicenseStatusData>(
    `/api/license/status?companyId=${encodeURIComponent(companyId)}`,
    accessToken,
  );
  assertOk(licenseStatus, 'licenseStatus');
  safeResults.checks.licenseStatus = {
    ok: true,
    status: licenseStatus.status,
    licenseAllowed: licenseStatus.body.data?.allowed ?? false,
    licenseStatus: licenseStatus.body.data?.status,
    reasonCode: licenseStatus.body.data?.reasonCode,
    controlledWithoutSubscription: licenseStatus.body.data?.reasonCode === 'BILLING_LICENSE_NOT_FOUND',
  };

  const licenseFeatures = await get<LicenseFeaturesData>(
    `/api/license/features?companyId=${encodeURIComponent(companyId)}`,
    accessToken,
  );
  assertOk(licenseFeatures, 'licenseFeatures');
  safeResults.checks.licenseFeatures = {
    ok: true,
    status: licenseFeatures.status,
    featureCount: licenseFeatures.body.data?.features?.length ?? 0,
  };

  const licenseLimits = await get<LicenseLimitsData>(
    `/api/license/limits?companyId=${encodeURIComponent(companyId)}`,
    accessToken,
  );
  assertOk(licenseLimits, 'licenseLimits');
  if (licenseLimits.body.data?.allowed !== true) {
    throw new SmokeFailure('licenseLimits', 'PLATFORM_OWNER_LIMITS_NOT_ALLOWED');
  }
  safeResults.checks.licenseLimits = {
    ok: true,
    status: licenseLimits.status,
    allowed: true,
    source: licenseLimits.body.data?.reasonCode,
    limitsKeys: Object.keys(licenseLimits.body.data?.limits ?? {}).sort(),
  };

  const featureAllowed = await post<CheckFeatureData>(
    '/api/license/check-feature',
    {
      companyId,
      featureKey: 'sofia.ai',
    },
    accessToken,
  );
  assertOk(featureAllowed, 'featureAllowed');
  if (featureAllowed.body.data?.allowed !== true) {
    throw new SmokeFailure('featureAllowed', 'SOFIA_AI_NOT_ALLOWED');
  }
  safeResults.checks.featureAllowed = {
    ok: true,
    status: featureAllowed.status,
    allowed: true,
    featureKey: featureAllowed.body.data?.featureKey,
    source: featureAllowed.body.data?.source,
    reasonCode: featureAllowed.body.data?.reasonCode,
  };

  const premiumFeatureBypass = await post<CheckFeatureData>(
    '/api/license/check-feature',
    {
      companyId,
      featureKey: 'support.priority',
    },
    accessToken,
  );
  assertOk(premiumFeatureBypass, 'premiumFeatureBypass');
  if (premiumFeatureBypass.body.data?.source !== 'admin_bypass') {
    throw new SmokeFailure('premiumFeatureBypass', 'ADMIN_BYPASS_NOT_RECORDED_SOURCE');
  }
  safeResults.checks.premiumFeatureBypass = {
    ok: true,
    status: premiumFeatureBypass.status,
    allowed: premiumFeatureBypass.body.data?.allowed === true,
    source: premiumFeatureBypass.body.data?.source,
    reasonCode: premiumFeatureBypass.body.data?.reasonCode,
    note: 'Premium feature is not blocked for platform_owner; admin bypass is expected.',
  };

  const auditAfter = await countAdminBypassEvents(tenantId, companyId);
  if (auditAfter <= auditBefore) {
    throw new SmokeFailure('adminBypassAudit', 'ADMIN_BYPASS_AUDIT_NOT_INCREMENTED');
  }
  safeResults.checks.adminBypassAudit = {
    ok: true,
    eventCountIncreased: true,
  };

  const checkout = await post<CheckoutData>(
    '/api/billing/checkout/session',
    {
      tenantId,
      companyId,
      planCode: 'professional',
      interval: 'monthly',
      successUrl: `${appBaseUrl}/billing/success`,
      cancelUrl: `${appBaseUrl}/billing/cancel`,
    },
    accessToken,
  );
  assertOk(checkout, 'checkout');
  safeResults.checks.checkout = {
    ok: true,
    status: checkout.status,
    hasCheckoutSessionId: typeof checkout.body.data?.checkoutSessionId === 'string',
    hasRedirectUrl: typeof checkout.body.data?.url === 'string',
  };

  const refresh = await post<LoginData>('/api/auth/refresh', {
    sessionId,
    refreshToken,
  });
  assertOk(refresh, 'refresh');
  const refreshedAccessToken = requireString(refresh.body.data?.accessToken, 'refreshAccessToken');
  safeResults.checks.refresh = {
    ok: true,
    status: refresh.status,
    hasAccessToken: true,
    hasRefreshToken: typeof refresh.body.data?.refreshToken === 'string',
  };

  const logout = await post<{ loggedOut?: boolean; revokedAllDevices?: boolean }>(
    '/api/auth/logout',
    {
      sessionId,
      revokeAllDevices: false,
    },
    refreshedAccessToken,
  );
  assertOk(logout, 'logout');
  safeResults.checks.logout = {
    ok: true,
    status: logout.status,
    loggedOut: logout.body.data?.loggedOut === true,
  };

  const meAfterLogout = await get('/api/auth/me', refreshedAccessToken);
  if (meAfterLogout.status !== 401) {
    throw new SmokeFailure('authMeAfterLogout', `EXPECTED_401_GOT_${meAfterLogout.status}`);
  }
  safeResults.checks.authMeAfterLogout = {
    ok: true,
    status: meAfterLogout.status,
  };

  safeResults.ok = true;
} catch (error) {
  safeResults.ok = false;
  safeResults.checks.failure = sanitizeError(error);
  process.exitCode = 1;
} finally {
  const cleanup = await cleanupE2eUser();
  safeResults.checks.cleanup = {
    attempted: cleanup.attempted,
    credentialRevoked: cleanup.attempted && cleanup.proven,
    ...(cleanup.proven ? {} : { code: cleanup.reason }),
    temporaryFilesRemoved: true,
  };
  if (cleanup.attempted && !cleanup.proven) {
    safeResults.ok = false;
    process.exitCode = 1;
  }
  await database.shutdown();
  console.log(JSON.stringify(safeResults, null, 2));
}

async function createE2ePlatformOwner(input: {
  email: string;
  password: string;
  tenantSlug: string;
  companySlug: string;
}) {
  const credentials = new CredentialsService(new CredentialRepositoryFactory(config, database));
  const useCase = new CreateInitialPlatformOwnerUseCase({
    repository: new DrizzlePlatformOwnerRepository(database),
    credentials,
    passwordVerifier: new Argon2PasswordVerifier(),
  });

  return useCase.execute({
    email: input.email,
    name: 'DZ23 License Smoke',
    password: input.password,
    tenantName: 'DZ23 License Smoke',
    tenantSlug: input.tenantSlug,
    companyName: 'DZ23 License Smoke Company',
    companySlug: input.companySlug,
    nodeEnv: config.get('NODE_ENV'),
    confirm: true,
    dryRun: false,
  });
}

async function get<TData = unknown>(path: string, accessToken?: string): Promise<{
  status: number;
  body: ApiEnvelope<TData>;
}> {
  return request<TData>('GET', path, undefined, accessToken);
}

async function post<TData = unknown>(
  path: string,
  body: Record<string, unknown>,
  accessToken?: string,
): Promise<{
  status: number;
  body: ApiEnvelope<TData>;
}> {
  return request<TData>('POST', path, body, accessToken);
}

async function request<TData>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  accessToken?: string,
): Promise<{
  status: number;
  body: ApiEnvelope<TData>;
}> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  return {
    status: response.status,
    body: await parseJson<TData>(response),
  };
}

async function parseJson<TData>(response: Response): Promise<ApiEnvelope<TData>> {
  try {
    return await response.json() as ApiEnvelope<TData>;
  } catch {
    return {
      success: false,
      error: {
        code: 'SMOKE_RESPONSE_NOT_JSON',
        message: 'Response body was not JSON.',
      },
    };
  }
}

function assertOk(response: { status: number; body: ApiEnvelope }, check: string): void {
  if (response.status >= 200 && response.status < 300 && response.body.success !== false) {
    return;
  }

  throw new SmokeFailure(check, response.body.error?.code ?? `HTTP_${response.status}`);
}

function requireString(value: unknown, check: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }

  throw new SmokeFailure(check, 'VALUE_MISSING');
}

async function countAdminBypassEvents(tenantId: string, companyId: string): Promise<number> {
  const client = new Client({ connectionString: config.get('DATABASE_URL') });
  await client.connect();
  try {
    const result = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM billing_events
       WHERE tenant_id = $1
         AND company_id = $2
         AND event_type = 'license_admin_bypass'`,
      [tenantId, companyId],
    );

    return Number(result.rows[0]?.count ?? '0');
  } finally {
    await client.end();
  }
}

async function cleanupE2eUser(): Promise<CleanupResult> {
  // F0-C4b item 14: a limpeza do usuário E2E não é executável pelo dz23_app; roda com o migrador.
  // F0-B7: sem prova de limpeza o smoke falha (ver smoke-license-cleanup.ts).
  return cleanupOperationalTestUser({
    userId: e2eUserId,
    migrationUrl: config.get('DATABASE_MIGRATION_URL'),
    createClient: (connectionString) => new Client({ connectionString }),
  });
}

function generatePassword(): string {
  return `Dz23!${randomBytes(18).toString('base64url')}Aa1`;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/u, '');
}

function sanitizeError(error: unknown): Record<string, string> {
  if (error instanceof SmokeFailure) {
    return {
      check: error.check,
      code: error.code,
    };
  }

  return {
    check: 'smokeLicense',
    code: 'SMOKE_LICENSE_FAILED',
  };
}
