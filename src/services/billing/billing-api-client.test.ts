import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { BillingApiClient, intervalFromCycle } from "./billing-api-client";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

describe("BillingApiClient", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("fetches public billing plans without auth and unwraps the backend envelope", async () => {
    mockedApi.get.mockResolvedValueOnce({
      success: true,
      data: {
        plans: [
          {
            id: "plan_professional",
            code: "professional",
            name: "Professional",
            status: "active",
            limits: { users: 10 },
            permissions: ["billing.manage"],
            createdAt: "2026-07-07T00:00:00.000Z",
            updatedAt: "2026-07-07T00:00:00.000Z",
          },
        ],
      },
    });

    await expect(BillingApiClient.listPlans()).resolves.toHaveLength(1);
    expect(mockedApi.get).toHaveBeenCalledWith("/api/billing/plans", {
      retry: false,
      skipAuth: true,
    });
  });

  it("loads license status, features and limits for the selected company with controlled errors", async () => {
    mockedApi.get
      .mockResolvedValueOnce({
        success: true,
        data: {
          allowed: true,
          status: "active",
          reasonCode: "BILLING_LICENSE_ACTIVE",
          planCode: "business",
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          features: [
            {
              allowed: true,
              enabled: true,
              featureKey: "sofia.ai",
              source: "plan",
              reasonCode: "BILLING_FEATURE_ENABLED",
              license: {
                allowed: true,
                status: "active",
                reasonCode: "BILLING_LICENSE_ACTIVE",
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          allowed: true,
          limits: { users: 25 },
          reasonCode: "BILLING_LIMITS_RESOLVED",
          license: {
            allowed: true,
            status: "active",
            reasonCode: "BILLING_LICENSE_ACTIVE",
          },
        },
      });

    await expect(BillingApiClient.getLicenseStatus("company_1")).resolves.toMatchObject({
      allowed: true,
      planCode: "business",
    });
    await expect(BillingApiClient.getLicenseFeatures("company_1")).resolves.toMatchObject([
      { featureKey: "sofia.ai", allowed: true },
    ]);
    await expect(BillingApiClient.getLicenseLimits("company_1")).resolves.toMatchObject({
      limits: { users: 25 },
    });

    expect(mockedApi.get).toHaveBeenNthCalledWith(1, "/api/license/status", {
      query: { companyId: "company_1" },
      retry: false,
      skipGlobalErrorHandler: true,
    });
    expect(mockedApi.get).toHaveBeenNthCalledWith(2, "/api/license/features", {
      query: { companyId: "company_1" },
      retry: false,
      skipGlobalErrorHandler: true,
    });
    expect(mockedApi.get).toHaveBeenNthCalledWith(3, "/api/license/limits", {
      query: { companyId: "company_1" },
      retry: false,
      skipGlobalErrorHandler: true,
    });
  });

  it("checks a feature through the backend license guard", async () => {
    mockedApi.post.mockResolvedValueOnce({
      success: true,
      data: {
        allowed: false,
        enabled: false,
        featureKey: "remote-support",
        source: "none",
        reasonCode: "BILLING_FEATURE_NOT_CONFIGURED",
        license: {
          allowed: true,
          status: "active",
          reasonCode: "BILLING_LICENSE_ACTIVE",
        },
      },
    });

    await expect(BillingApiClient.checkFeature("remote-support", "company_1")).resolves.toMatchObject({
      allowed: false,
      featureKey: "remote-support",
    });

    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/license/check-feature",
      { featureKey: "remote-support", companyId: "company_1" },
      { retry: false, skipGlobalErrorHandler: true },
    );
  });

  it("creates authenticated checkout sessions using the official backend route", async () => {
    mockedApi.post.mockResolvedValueOnce({
      success: true,
      data: {
        checkoutSessionId: "cs_test_charge_123",
        url: "https://checkout.stripe.com/c/pay/session",
        provider: "stripe",
        expiresAt: "2026-07-07T01:00:00.000Z",
      },
    });

    await expect(BillingApiClient.createCheckoutSession({
      tenantId: "tenant_1",
      companyId: "company_1",
      planCode: "professional",
      interval: "monthly",
      successUrl: "https://app.dz23.com.br/checkout/success",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel",
    })).resolves.toEqual({
      sessionId: "cs_test_charge_123",
      checkoutUrl: "https://checkout.stripe.com/c/pay/session",
      provider: "stripe",
      expiresAt: "2026-07-07T01:00:00.000Z",
    });

    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/billing/checkout/session",
      expect.objectContaining({ planCode: "professional", interval: "monthly" }),
      { retry: false },
    );
  });

  it("creates public checkout sessions without auth and rejects malformed checkout responses", async () => {
    mockedApi.post
      .mockResolvedValueOnce({
        sessionId: "cs_test_public_123",
        checkoutUrl: "https://checkout.stripe.com/c/pay/public",
        provider: "stripe",
      })
      .mockResolvedValueOnce({
        success: true,
        data: { checkoutSessionId: "cs_missing_url" },
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          checkoutSessionId: "cs_missing_provider",
          url: "https://checkout.stripe.com/c/pay/missing-provider",
        },
      });

    await expect(BillingApiClient.createPublicCheckoutSession({
      ownerEmail: "owner@example.com",
      ownerName: "Owner",
      companyName: "DZ23",
      planCode: "business",
      interval: "yearly",
      successUrl: "https://app.dz23.com.br/checkout/success",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel",
      consents: { termsVersion: "2026-07-28", privacyVersion: "2026-07-28", acceptedAt: "2026-11-28T10:00:00.000Z" },
    })).resolves.toMatchObject({
      sessionId: "cs_test_public_123",
      checkoutUrl: "https://checkout.stripe.com/c/pay/public",
      provider: "stripe",
    });

    await expect(BillingApiClient.createCheckoutSession({
      tenantId: "tenant_1",
      companyId: "company_1",
      planCode: "professional",
      interval: "monthly",
      successUrl: "https://app.dz23.com.br/checkout/success",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel",
    })).rejects.toThrow("CHECKOUT_INVALID_RESPONSE");

    await expect(BillingApiClient.createCheckoutSession({
      tenantId: "tenant_1",
      companyId: "company_1",
      planCode: "professional",
      interval: "monthly",
      successUrl: "https://app.dz23.com.br/checkout/success",
      cancelUrl: "https://app.dz23.com.br/checkout/cancel",
    })).rejects.toThrow("CHECKOUT_INVALID_RESPONSE");

    expect(mockedApi.post).toHaveBeenNthCalledWith(
      1,
      "/api/billing/checkout/public-session",
      expect.objectContaining({ ownerEmail: "owner@example.com", interval: "yearly" }),
      { retry: false, skipAuth: true },
    );
  });

  it("creates portal sessions and maps billing cycles to backend intervals", async () => {
    mockedApi.post.mockResolvedValueOnce({
      success: true,
      data: {
        portalSessionId: "bps_123",
        url: "https://billing.stripe.com/session",
      },
    });

    await expect(BillingApiClient.createPortalSession({
      tenantId: "tenant_1",
      companyId: "company_1",
      returnUrl: "https://app.dz23.com.br/planos",
    })).resolves.toEqual({
      portalSessionId: "bps_123",
      url: "https://billing.stripe.com/session",
    });

    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/billing/portal/session",
      expect.objectContaining({ companyId: "company_1" }),
      { retry: false, skipGlobalErrorHandler: true },
    );
    expect(intervalFromCycle("monthly")).toBe("monthly");
    expect(intervalFromCycle("yearly")).toBe("yearly");
  });
});
