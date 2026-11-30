import { describe, expect, it } from "vitest";
import { MePayloadSchema } from "@/lib/contracts";
import { normalizeAuthSession } from "./auth-mappers";

describe("normalizeAuthSession", () => {
  it("does not fabricate a company name or Starter plan when backend only returns a company id", () => {
    const session = normalizeAuthSession({
      accessToken: "access",
      refreshToken: "refresh",
      expiresAt: "2026-07-14T00:00:00.000Z",
      sessionId: "session_1",
      effectiveRole: "viewer",
      user: {
        id: "user_1",
        email: "teste@teste.com.br",
        name: "Teste",
        status: "active",
      },
      companies: [{ companyId: "company_1" }],
      permissions: [],
    });

    expect(session.companies[0]).toMatchObject({
      id: "company_1",
      name: "Empresa não identificada",
      plan: "unknown",
      createdAt: null,
    });
    expect(() => MePayloadSchema.parse(session)).not.toThrow();
  });

  it("maps paid backend plan codes to supported frontend tiers", () => {
    const session = normalizeAuthSession({
      effectiveRole: "tenant_owner",
      user: { id: "user_2", email: "owner@example.com" },
      companies: [{ id: "company_2", name: "Growth Company", planCode: "business" }],
    });

    expect(session.companies[0]?.plan).toBe("growth");
  });

  it("maps the production /auth/me tenantId and companyId contract", () => {
    const session = normalizeAuthSession({
      effectiveRole: "operator",
      user: {
        userId: "user_3",
        name: "Operador",
        status: "active",
      },
      tenant: {
        tenantId: "tenant_1",
      },
      companies: [{ companyId: "company_1" }],
      memberships: {
        tenantRole: "operator",
        companyRole: "operator",
        status: "active",
        roles: ["operator"],
      },
      permissions: ["company.read", "user.read.self"],
    }, "operador@example.com");

    expect(session.user.tenantId).toBe("tenant_1");
    expect(session.companies[0]?.id).toBe("company_1");
    expect(session.tenant?.company.id).toBe("company_1");
    expect(session.effectiveRole).toBe("operator");
  });

  it("preserves the server-authoritative onboarding decision and safe next route", () => {
    const session = normalizeAuthSession({
      onboardingRequired: true,
      nextRoute: "/onboarding",
      effectiveRole: "tenant_owner",
      user: { id: "owner_1", email: "owner@example.com" },
      companies: [{ companyId: "company_1" }],
    });

    expect(session.onboardingRequired).toBe(true);
    expect(session.nextRoute).toBe("/onboarding");
  });

  it("rejects an external next route from the auth payload", () => {
    const session = normalizeAuthSession({
      onboardingRequired: false,
      nextRoute: "https://evil.example",
      user: { id: "user_4", email: "user@example.com" },
    });

    expect(session.nextRoute).toBeNull();
  });
});
