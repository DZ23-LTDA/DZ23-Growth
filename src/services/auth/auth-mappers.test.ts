import { describe, expect, it } from "vitest";
import { MePayloadSchema, UserSchema } from "@/lib/contracts";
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

  it("F1-E2: a empresa ativa é a `activeCompanyId` do servidor, não a primeira da lista", () => {
    // O servidor ordena `companies` por nome; depois da troca para a B, a A continua primeiro.
    const session = normalizeAuthSession({
      accessToken: "token-b",
      sessionId: "sess-b",
      user: { userId: "u1", name: "Dona", status: "active" },
      companies: [
        { id: "empresa-a", companyId: "empresa-a", tenantId: "t1", name: "Alfa Comércio", businessBranch: null, role: "company_owner" },
        { id: "empresa-b", companyId: "empresa-b", tenantId: "t2", name: "Beta Serviços", businessBranch: "servicos", role: "company_owner" },
      ],
      activeCompanyId: "empresa-b",
      memberships: { tenantRole: "tenant_owner", companyRole: "company_owner", status: "active", roles: [] },
      effectiveRole: "tenant_owner",
    });

    expect(session.tenant?.company.id).toBe("empresa-b");
    expect(session.tenant?.company.name).toBe("Beta Serviços");
    expect(session.tenant?.membership.companyId).toBe("empresa-b");
    expect(session.sessionId).toBe("sess-b");
    expect(session.companies.map((company) => company.id)).toEqual(["empresa-a", "empresa-b"]);
    expect(session.companies[1].businessBranch).toBe("servicos");
    expect(session.companies[0].businessBranch).toBeNull();
  });
});

describe("normalizeAuthSession — acesso efetivo do /me (F1-C5)", () => {
  const access = {
    profileId: "p-vendedor",
    profileName: "Vendedor",
    isOwner: false,
    grants: [{ resource: "customers", actions: ["view", "create"], ownOnly: false }],
    scopes: { bankAccountIds: ["ba1"], costCenterIds: "all" },
  };

  it("guarda o acesso efetivo junto da empresa da sessão", () => {
    const session = normalizeAuthSession({
      effectiveRole: "sales",
      user: { id: "user_9", email: "vendedor@example.com" },
      companies: [{ companyId: "company_a" }, { companyId: "company_b" }],
      activeCompanyId: "company_b",
      access,
    });

    expect(session.access).toEqual(access);
    expect(session.accessCompanyId).toBe("company_b");
    expect(() => MePayloadSchema.parse(session)).not.toThrow();
  });

  it("descarta acesso malformado (recurso ou ação desconhecidos) em vez de inventar permissão", () => {
    const session = normalizeAuthSession({
      user: { id: "user_9", email: "vendedor@example.com" },
      companies: [{ companyId: "company_a" }],
      access: { ...access, grants: [{ resource: "tudo", actions: ["view"], ownOnly: false }] },
    });

    expect(session.access).toBeNull();
    expect(session.accessCompanyId).toBeNull();
  });

  it("sem acesso no /me, fica nulo (a tela mostra erro com ação, nunca libera)", () => {
    const session = normalizeAuthSession({
      user: { id: "user_9", email: "vendedor@example.com" },
      companies: [{ companyId: "company_a" }],
    });

    expect(session.access).toBeNull();
  });

  it("mantém só permissões da plataforma; nada de matriz de papel no navegador", () => {
    const session = normalizeAuthSession({
      effectiveRole: "tenant_owner",
      user: { id: "user_9", email: "dono@example.com" },
      companies: [{ companyId: "company_a" }],
      permissions: ["company.read", "contacts:read", "platform:read"],
    });

    expect(session.permissions).toEqual(["platform.read"]);
    expect(session.user.permissions).toEqual(["platform.read"]);
  });

  it("canManageBilling vem da permissão do servidor e sobrevive ao contrato da sessão", () => {
    const user = (permissions: string[]) => UserSchema.parse(normalizeAuthSession({
      effectiveRole: "tenant_owner", user: { id: "user_9", email: "dono@example.com" }, companies: [{ companyId: "company_a" }], permissions,
    }).user);
    expect(user(["billing:read", "billing:manage"]).canManageBilling).toBe(true);
    expect(user(["billing:read"]).canManageBilling).toBe(false);
  });

  it("FIX-TELAS3 item 4: company.menuPinned do /me chega em cada empresa (lista de ids; ausente = vazia) e passa no contrato", () => {
    const session = normalizeAuthSession({
      effectiveRole: "tenant_owner",
      user: { id: "user_9", email: "owner@example.com" },
      companies: [
        { id: "empresa-a", companyId: "empresa-a", name: "Alfa", menuPinned: ["estoque", "caixa", 7, null] },
        { id: "empresa-b", companyId: "empresa-b", name: "Beta" },
      ],
    });
    expect(session.companies[0]?.menuPinned).toEqual(["estoque", "caixa"]);
    expect(session.companies[1]?.menuPinned).toEqual([]);
    expect(session.tenant?.company.menuPinned).toEqual(["estoque", "caixa"]);
    const parsed = MePayloadSchema.parse(session);
    expect(parsed.companies[0]?.menuPinned).toEqual(["estoque", "caixa"]);
    expect(parsed.tenant?.company.menuPinned).toEqual(["estoque", "caixa"]);
  });
});
