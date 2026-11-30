import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  formatSmokeTestResult,
  runProductionSmokeTest,
} from '../scripts/production-smoke-test.js';

const secureHeaders = {
  'cache-control': 'no-store',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-frame-options': 'SAMEORIGIN',
  'content-security-policy': "default-src 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=()',
};

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      ...secureHeaders,
      'content-type': 'application/json',
      ...init.headers,
    },
  });
}

function versionResponse(build = 'abcdef1234567890abcdef1234567890abcdef12'): Response {
  return jsonResponse({
    success: true,
    data: {
      version: '1.0.0',
      build,
      environment: 'production',
    },
  });
}

function htmlResponse(init: {
  status?: number;
  cacheControl?: string;
  headers?: Record<string, string>;
  body?: string;
} = {}): Response {
  return new Response(init.body ?? '<!doctype html><html lang="pt-BR"></html>', {
    status: init.status ?? 200,
    headers: {
      ...secureHeaders,
      'content-type': 'text/html; charset=utf-8',
      'cache-control': init.cacheControl ?? 'no-store',
      ...init.headers,
    },
  });
}

function jsonResponseMissingHeader(headerName: string): Response {
  const headers = Object.fromEntries(
    Object.entries({
      ...secureHeaders,
      'content-type': 'application/json',
    }).filter(([key]) => key !== headerName),
  );

  return new Response(JSON.stringify({ success: true, data: {} }), {
    status: 200,
    headers,
  });
}

describe('production smoke test', () => {
  it('fails with an invalid API_BASE_URL', async () => {
    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'not-a-url',
      },
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual([
      expect.objectContaining({
        errorCode: 'API_BASE_URL_INVALID',
      }),
    ]);
  });


  it('uses API_PUBLIC_URL when API_BASE_URL is not provided', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }));

    const result = await runProductionSmokeTest({
      env: {
        API_PUBLIC_URL: 'https://api.dz23.com.br',
      },
      fetchImpl,
      now: new Date('2026-07-02T12:00:00.000Z'),
    });

    expect(result.ok).toBe(true);
    expect(result.baseUrl).toBe('https://api.dz23.com.br');
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('passes public checks with fetch mocked and skips auth by default', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
      },
      fetchImpl,
      now: new Date('2026-07-02T12:00:00.000Z'),
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/api/health', ok: true }),
      expect.objectContaining({ path: '/api/live', ok: true }),
      expect.objectContaining({ path: '/api/ready', ok: true }),
      expect.objectContaining({ path: '/api/version', ok: true }),
      expect.objectContaining({ path: '/api/billing/plans', ok: true }),
      expect.objectContaining({ path: '/api/billing/checkout/public-session', skipped: true }),
      expect.objectContaining({ path: '/api/auth/login', skipped: true }),
    ]));
  });

  it('fails public checks when /api/version does not expose a deployed git build sha', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse('coolify-staging-dry-run'))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: '/api/version',
        ok: false,
        errorCode: 'API_VERSION_BUILD_SHA_INVALID',
      }),
    ]));
    expect(formatSmokeTestResult(result)).not.toContain('coolify-staging-dry-run');
  });

  it('optionally validates the public landing site when configured', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(htmlResponse());

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URL: 'https://www.dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://www.dz23.com.br/',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'GET public site',
        path: 'https://www.dz23.com.br',
        ok: true,
        status: 200,
      }),
    ]));
  });

  it('can scan public frontend bundle assets for forbidden production artifacts', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(htmlResponse({
        body: '<!doctype html><script type="module" src="/assets/index-clean.js"></script>',
      }))
      .mockResolvedValueOnce(new Response('console.log("dz23 production bundle");', {
        status: 200,
        headers: { 'content-type': 'application/javascript' },
      }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URL: 'https://app.dz23.com.br',
        SMOKE_PUBLIC_SITE_BUNDLE_SCAN: 'true',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    expect(fetchImpl).toHaveBeenNthCalledWith(7, 'https://app.dz23.com.br/assets/index-clean.js', expect.objectContaining({
      method: 'GET',
    }));
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'GET public site',
        path: 'https://app.dz23.com.br',
        ok: true,
        detail: 'public bundle scan passed for 1 javascript asset(s)',
      }),
    ]));
  });

  it('fails public frontend bundle smoke without printing forbidden artifact values', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(htmlResponse({
        body: '<!doctype html><script type="module" src="/assets/index-stale.js"></script>',
      }))
      .mockResolvedValueOnce(new Response('const provider = "MockProvider";', {
        status: 200,
        headers: { 'content-type': 'application/javascript' },
      }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URL: 'https://app.dz23.com.br',
        SMOKE_PUBLIC_SITE_BUNDLE_SCAN: 'true',
      },
      fetchImpl,
    });

    const output = formatSmokeTestResult(result);

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'GET public site',
        path: 'https://app.dz23.com.br',
        ok: false,
        errorCode: 'PUBLIC_BUNDLE_FORBIDDEN_ARTIFACT',
      }),
    ]));
    expect(output).not.toContain('MockProvider');
  });

  it('can validate multiple public site URLs in one smoke run', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(htmlResponse())
      .mockResolvedValueOnce(htmlResponse())
      .mockResolvedValueOnce(htmlResponse());

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URLS: 'https://app.dz23.com.br, https://www.dz23.com.br, https://dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(fetchImpl).toHaveBeenNthCalledWith(6, 'https://app.dz23.com.br/', expect.objectContaining({ method: 'GET' }));
    expect(fetchImpl).toHaveBeenNthCalledWith(7, 'https://www.dz23.com.br/', expect.objectContaining({ method: 'GET' }));
    expect(fetchImpl).toHaveBeenNthCalledWith(8, 'https://dz23.com.br/', expect.objectContaining({ method: 'GET' }));
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'GET public site', path: 'https://app.dz23.com.br', ok: true }),
      expect.objectContaining({ name: 'GET public site', path: 'https://www.dz23.com.br', ok: true }),
      expect.objectContaining({ name: 'GET public site', path: 'https://dz23.com.br', ok: true }),
    ]));
  });

  it('fails the public landing site check when TLS or networking fails', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockRejectedValueOnce(new Error('certificate chain is not trusted'));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URL: 'https://www.dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'GET public site',
        ok: false,
        errorCode: 'REQUEST_FAILED',
        detail: 'TLS_OR_CERTIFICATE_FAILURE',
      }),
    ]));
    expect(formatSmokeTestResult(result)).not.toContain('certificate chain is not trusted');
  });

  it('sanitizes DNS and connection failures without printing raw request errors', async () => {
    const dnsFailure = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND www.dz23.com.br'), { code: 'ENOTFOUND' }),
    });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockRejectedValueOnce(dnsFailure);

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URL: 'https://www.dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'GET public site',
        ok: false,
        errorCode: 'REQUEST_FAILED',
        detail: 'DNS_FAILURE',
      }),
    ]));
    expect(formatSmokeTestResult(result)).not.toContain('ENOTFOUND');
    expect(formatSmokeTestResult(result)).not.toContain('getaddrinfo');
  });

  it('requires no-store cache policy on the public landing document', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(htmlResponse({ cacheControl: 'public, max-age=3600' }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_SITE_URL: 'https://www.dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'GET public site',
        ok: false,
        errorCode: 'CACHE_CONTROL_NOT_NO_STORE',
      }),
    ]));
  });

  it('requires security headers on public API health responses', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponseMissingHeader('strict-transport-security'))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: '/api/health',
        ok: false,
        errorCode: 'SECURITY_HEADERS_MISSING',
      }),
    ]));
  });

  it('runs public checkout smoke only when enabled', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: {
          checkoutSessionId: 'cs_public_smoke',
          url: 'https://checkout.stripe.test/public-session',
        },
      }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_CHECKOUT: 'true',
        SMOKE_PUBLIC_PLAN_CODE: 'business',
        SMOKE_PUBLIC_BILLING_INTERVAL: 'yearly',
      },
      fetchImpl,
      now: new Date('2026-07-02T12:00:00.000Z'),
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://api.dz23.com.br/api/billing/checkout/public-session',
      expect.objectContaining({
        method: 'POST',
      }),
    );

    const publicCheckoutRequest = fetchImpl.mock.calls[5]?.[1] as RequestInit;
    const body = JSON.parse(publicCheckoutRequest.body as string) as Record<string, unknown>;

    expect(body).toEqual(expect.objectContaining({
      ownerEmail: 'smoke-public-20260702120000@dz23.local',
      ownerName: 'DZ23 Public Smoke',
      companyName: 'DZ23 Public Smoke 20260702120000',
      planCode: 'business',
      interval: 'yearly',
      successUrl: 'https://app.dz23.com.br/checkout/success?smoke=public',
      cancelUrl: 'https://app.dz23.com.br/checkout/cancel?smoke=public',
    }));
    expect(formatSmokeTestResult(result)).not.toContain('cs_public_smoke');
    expect(formatSmokeTestResult(result)).not.toContain('checkout.stripe.test');
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/api/billing/checkout/public-session', ok: true, status: 200 }),
    ]));
  });

  it('can validate the expected duplicate public checkout conflict without requiring Stripe URL output', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(jsonResponse({
        success: false,
        error: {
          code: 'BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED',
          message: 'Billing onboarding email is already registered.',
        },
      }, { status: 409 }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        SMOKE_PUBLIC_CHECKOUT: 'true',
        SMOKE_PUBLIC_EXPECT_CONFLICT: 'true',
        SMOKE_PUBLIC_OWNER_EMAIL: 'existing-owner@dz23.com.br',
      },
      fetchImpl,
      now: new Date('2026-07-02T12:00:00.000Z'),
    });

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: '/api/billing/checkout/public-session',
        ok: true,
        status: 409,
        detail: 'expected existing-owner email conflict before Stripe Checkout Session creation',
      }),
    ]));
    expect(formatSmokeTestResult(result)).not.toContain('existing-owner@dz23.com.br');
  });

  it('treats unavailable billing portal as a controlled smoke state when checkout is enabled', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: {
          accessToken: 'AccessTokenWithCheckout',
          refreshToken: 'RefreshTokenWithCheckout',
          tenant: { tenantId: 'tenant-1' },
          companies: [{ companyId: 'company-1' }],
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: {
          user: { userId: 'user-1' },
          tenant: { tenantId: 'tenant-1' },
          companies: [{ companyId: 'company-1' }],
          currentSession: { sessionId: 'session-1' },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { sessions: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, status: 'active' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { features: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, limits: {} } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, featureKey: 'sofia.ai' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { action: 'answer' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { checkoutUrl: 'https://checkout.stripe.test/session' } }))
      .mockResolvedValueOnce(jsonResponse({
        success: false,
        error: { code: 'BILLING_PORTAL_UNAVAILABLE', message: 'Portal unavailable.' },
      }, { status: 400 }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { accessToken: 'RefreshedTokenWithCheckout' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { loggedOut: true } }))
      .mockResolvedValueOnce(jsonResponse({ success: false }, { status: 401 }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        AUTH_EMAIL: 'owner@dz23.com.br',
        AUTH_PASSWORD: 'NeverPrintCheckoutPassword',
        SMOKE_CHECKOUT: 'true',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: '/api/billing/portal/session',
        ok: true,
        status: 400,
        detail: 'controlled portal unavailable state; Stripe customer may not exist yet',
      }),
    ]));
    expect(formatSmokeTestResult(result)).not.toContain('NeverPrintCheckoutPassword');
    expect(formatSmokeTestResult(result)).not.toContain('checkout.stripe.test');
  });

  it('sanitizes output and never prints password or tokens', async () => {
    const password = 'NeverPrintThisPasswordValue';
    const accessToken = 'NeverPrintThisAccessTokenValue';
    const refreshToken = 'NeverPrintThisRefreshTokenValue';
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: {
          accessToken,
          refreshToken,
          tenant: { tenantId: 'tenant-1' },
          companies: [{ companyId: 'company-1' }],
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        data: {
          user: { userId: 'user-1' },
          tenant: { tenantId: 'tenant-1' },
          companies: [{ companyId: 'company-1' }],
          currentSession: { sessionId: 'session-1' },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { sessions: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, status: 'active' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { features: [] } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, limits: {} } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, featureKey: 'sofia.ai' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { action: 'answer' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { accessToken: 'RefreshedTokenValue' } }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { loggedOut: true } }))
      .mockResolvedValueOnce(jsonResponse({ success: false }, { status: 401 }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        AUTH_EMAIL: 'owner@dz23.com.br',
        AUTH_PASSWORD: password,
      },
      fetchImpl,
    });

    const output = formatSmokeTestResult(result);

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(16);
    expect(output).not.toContain(password);
    expect(output).not.toContain(accessToken);
    expect(output).not.toContain(refreshToken);
    expect(output).not.toContain('Authorization');
    expect(output).toContain('/api/auth/me');
    expect(output).toContain('/api/license/status');
    expect(output).toContain('/api/sofia/chat');
    expect(fetchImpl.mock.calls[5]?.[1]?.headers).toMatchObject({
      Origin: 'https://app.dz23.com.br',
    });
  });

  it('fails closed before login when the explicit smoke auth origin is invalid', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
      .mockResolvedValueOnce(versionResponse())
      .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }));

    const result = await runProductionSmokeTest({
      env: {
        API_BASE_URL: 'https://api.dz23.com.br',
        AUTH_EMAIL: 'owner@dz23.com.br',
        AUTH_PASSWORD: 'NeverPrintOriginPassword',
        SMOKE_AUTH_ORIGIN: 'javascript:alert(1)',
      },
      fetchImpl,
    });

    expect(result.ok).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(result.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ errorCode: 'SMOKE_AUTH_ORIGIN_INVALID' }),
    ]));
    expect(formatSmokeTestResult(result)).not.toContain('NeverPrintOriginPassword');
  });

  it('accepts AUTH_PASSWORD_FILE for authenticated smoke without printing password', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'dz23-production-smoke-'));
    const passwordFile = join(tempDir, 'password.txt');
    const password = 'NeverPrintThisPasswordFileValue';
    writeFileSync(passwordFile, password, 'utf8');

    try {
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: {} }))
        .mockResolvedValueOnce(versionResponse())
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { plans: [] } }))
        .mockResolvedValueOnce(jsonResponse({
          success: true,
          data: {
            accessToken: 'AccessTokenFromPasswordFile',
            refreshToken: 'RefreshTokenFromPasswordFile',
            tenant: { tenantId: 'tenant-1' },
            companies: [{ companyId: 'company-1' }],
          },
        }))
        .mockResolvedValueOnce(jsonResponse({
          success: true,
          data: {
            user: { userId: 'user-1' },
            tenant: { tenantId: 'tenant-1' },
            companies: [{ companyId: 'company-1' }],
            currentSession: { sessionId: 'session-1' },
          },
        }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { sessions: [] } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, status: 'active' } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { features: [] } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, limits: {} } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { allowed: true, featureKey: 'sofia.ai' } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { action: 'answer' } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { accessToken: 'RefreshedTokenFromPasswordFile' } }))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: { loggedOut: true } }))
        .mockResolvedValueOnce(jsonResponse({ success: false }, { status: 401 }));

      const result = await runProductionSmokeTest({
        env: {
          API_BASE_URL: 'https://api.dz23.com.br',
          AUTH_EMAIL: 'owner@dz23.com.br',
          AUTH_PASSWORD_FILE: passwordFile,
        },
        fetchImpl,
      });

      const loginCallBody = JSON.parse(fetchImpl.mock.calls[5]?.[1]?.body as string) as { password?: string };
      const output = formatSmokeTestResult(result);

      expect(result.ok).toBe(true);
      expect(loginCallBody.password).toBe(password);
      expect(output).not.toContain(password);
      expect(output).not.toContain('AccessTokenFromPasswordFile');
      expect(output).not.toContain('RefreshTokenFromPasswordFile');
      expect(output).not.toContain('Authorization');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
