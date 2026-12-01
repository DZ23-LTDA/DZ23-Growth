import { expect, test, type APIRequestContext, type APIResponse } from "@playwright/test";
import { readFileSync } from "node:fs";
import { exigeAlvoExplicito, urlDaApiDoE2E } from "./helpers/alvo-explicito";

// F1-FIX10: fala com a API de produção; sem alvo explícito o e2e local pula este arquivo.
exigeAlvoExplicito();

const apiBaseUrl = urlDaApiDoE2E();

type Identity = {
  accessToken: string;
  tenantId: string;
  companyId: string;
};

const companyScopedReadRoutes = [
  { name: "dashboard", path: "/api/dashboard/summary", params: { timezone: "America/Sao_Paulo" } },
  { name: "license status", path: "/api/license/status" },
  { name: "license features", path: "/api/license/features" },
  { name: "license limits", path: "/api/license/limits" },
  { name: "contacts", path: "/api/contacts", params: { page: "1", pageSize: "1" } },
  { name: "deals", path: "/api/deals", params: { page: "1", pageSize: "1" } },
  { name: "modules", path: "/api/modules", params: { page: "1", pageSize: "1" } },
] as const;

test.describe("DZ23 production tenant boundary", () => {
  test("operator and platform owner cannot read each other's company-scoped data", async ({ request }) => {
    const operator = await login(request, {
      email: required("E2E_TEST_EMAIL"),
      password: password("E2E_TEST_PASSWORD", "E2E_TEST_PASSWORD_FILE"),
    });
    const platformOwner = await login(request, {
      email: required("E2E_ADMIN_EMAIL"),
      password: password("E2E_ADMIN_PASSWORD", "E2E_ADMIN_PASSWORD_FILE"),
    });

    expect(operator.tenantId).not.toBe(platformOwner.tenantId);
    expect(operator.companyId).not.toBe(platformOwner.companyId);

    for (const route of companyScopedReadRoutes) {
      await expectOwnCompanyRead(request, operator, route);
      await expectOwnCompanyRead(request, platformOwner, route);
      await expectForeignCompanyReadDenied(request, operator, platformOwner.companyId, route);
      await expectForeignCompanyReadDenied(request, platformOwner, operator.companyId, route);
    }
    await expectTenantHeaderCannotSwitchIdentity(request, operator, platformOwner.tenantId);
    await expectWorkspaceObjectAndWriteIsolation(request, operator, platformOwner);
  });
});

async function expectWorkspaceObjectAndWriteIsolation(
  request: APIRequestContext,
  operator: Identity,
  platformOwner: Identity,
) {
  const marker = `codex-tenant-boundary-${Date.now()}`;
  const created: Array<{ identity: Identity; id: string }> = [];

  try {
    const operatorReportId = await createQaReport(request, operator, `${marker}-operator`);
    created.push({ identity: operator, id: operatorReportId });
    const platformReportId = await createQaReport(request, platformOwner, `${marker}-platform`);
    created.push({ identity: platformOwner, id: platformReportId });

    await expectOwnObjectRead(request, operator, operatorReportId);
    await expectOwnObjectRead(request, platformOwner, platformReportId);
    await expectForeignCompanyMutationDenied(request, operator, platformOwner.companyId, "POST");
    await expectForeignCompanyMutationDenied(request, operator, platformOwner.companyId, "PATCH", platformReportId);
    await expectForeignCompanyMutationDenied(request, operator, platformOwner.companyId, "DELETE", platformReportId);
    await expectForeignCompanyMutationDenied(request, platformOwner, operator.companyId, "POST");
    await expectForeignCompanyMutationDenied(request, platformOwner, operator.companyId, "PATCH", operatorReportId);
    await expectForeignCompanyMutationDenied(request, platformOwner, operator.companyId, "DELETE", operatorReportId);
    await expectObjectHiddenInsideOwnScope(request, operator, platformReportId);
    await expectObjectHiddenInsideOwnScope(request, platformOwner, operatorReportId);
  } finally {
    await Promise.all(created.map(({ identity, id }) => deleteQaReport(request, identity, id)));
  }
}

async function createQaReport(request: APIRequestContext, identity: Identity, name: string): Promise<string> {
  const response = await request.post(`${apiBaseUrl}/api/reports`, {
    params: { companyId: identity.companyId },
    data: { recordType: "security_validation", name, createdAt: new Date().toISOString() },
    headers: authenticatedHeaders(identity),
  });
  expect(response.status(), "QA report creation must work in the identity's own company").toBe(200);
  const body = await response.json() as { data?: { id?: string } };
  expect(body.data?.id).toEqual(expect.any(String));
  return body.data!.id!;
}

async function expectOwnObjectRead(request: APIRequestContext, identity: Identity, id: string) {
  const response = await request.get(`${apiBaseUrl}/api/reports/${id}`, {
    params: { companyId: identity.companyId },
    headers: authenticatedHeaders(identity),
  });
  expect(response.status()).toBe(200);
}

async function expectObjectHiddenInsideOwnScope(
  request: APIRequestContext,
  identity: Identity,
  foreignObjectId: string,
) {
  const response = await request.get(`${apiBaseUrl}/api/reports/${foreignObjectId}`, {
    params: { companyId: identity.companyId },
    headers: authenticatedHeaders(identity),
  });
  expect(response.status(), "A foreign object id must not resolve inside the caller's own scope").toBe(404);
  await expectNoDataPayload(response);
}

async function expectForeignCompanyMutationDenied(
  request: APIRequestContext,
  identity: Identity,
  foreignCompanyId: string,
  method: "POST" | "PATCH" | "DELETE",
  id?: string,
) {
  const url = `${apiBaseUrl}/api/reports${id ? `/${id}` : ""}`;
  const response = await request.fetch(url, {
    method,
    params: { companyId: foreignCompanyId },
    ...(method === "POST" ? { data: { recordType: "security_validation", name: "foreign-write-must-fail" } } : {}),
    ...(method === "PATCH" ? { data: { name: "foreign-update-must-fail" } } : {}),
    headers: authenticatedHeaders(identity),
  });
  expect(response.status(), `${method} must reject a foreign company`).toBe(403);
  await expectNoDataPayload(response);
}

async function deleteQaReport(request: APIRequestContext, identity: Identity, id: string) {
  const response = await request.delete(`${apiBaseUrl}/api/reports/${id}`, {
    params: { companyId: identity.companyId },
    headers: authenticatedHeaders(identity),
  });
  expect(response.status(), "QA security-validation report cleanup must succeed").toBe(200);
}

async function expectNoDataPayload(response: APIResponse) {
  const body = await response.json() as { success?: boolean; data?: unknown };
  expect(body.success).not.toBe(true);
  expect(body.data ?? null).toBeNull();
}

async function login(
  request: APIRequestContext,
  credentials: { email: string; password: string },
): Promise<Identity> {
  const response = await request.post(`${apiBaseUrl}/api/auth/login`, {
    data: credentials,
    headers: { origin: "https://app.dz23.com.br" },
  });
  expect(response.status()).toBe(200);
  const body = await response.json() as {
    data?: { accessToken?: string; tenant?: { tenantId?: string }; companies?: Array<{ companyId?: string }> };
  };
  const accessToken = body.data?.accessToken;
  const tenantId = body.data?.tenant?.tenantId;
  const companyId = body.data?.companies?.[0]?.companyId;
  expect(accessToken).toEqual(expect.any(String));
  expect(tenantId).toEqual(expect.any(String));
  expect(companyId).toEqual(expect.any(String));
  return { accessToken: accessToken!, tenantId: tenantId!, companyId: companyId! };
}

async function expectTenantHeaderCannotSwitchIdentity(
  request: APIRequestContext,
  identity: Identity,
  foreignTenantId: string,
) {
  const response = await request.get(`${apiBaseUrl}/api/auth/me`, {
    headers: { ...authenticatedHeaders(identity), "x-tenant-id": foreignTenantId },
  });
  expect([200, 403]).toContain(response.status());
  const body = await response.json() as { data?: { tenant?: { tenantId?: string } } };
  if (response.status() === 200) {
    expect(body.data?.tenant?.tenantId).toBe(identity.tenantId);
    expect(body.data?.tenant?.tenantId).not.toBe(foreignTenantId);
  }
}

type CompanyScopedReadRoute = typeof companyScopedReadRoutes[number];

async function expectOwnCompanyRead(
  request: APIRequestContext,
  identity: Identity,
  route: CompanyScopedReadRoute,
) {
  const response = await companyScopedRead(request, identity, identity.companyId, route);
  expect(response.status(), `${route.name} must accept the identity's own company`).toBe(200);
  const body = await response.json() as { success?: boolean; data?: unknown };
  expect(body.success).toBe(true);
  expect(body.data).toBeDefined();
}

async function expectForeignCompanyReadDenied(
  request: APIRequestContext,
  identity: Identity,
  foreignCompanyId: string,
  route: CompanyScopedReadRoute,
) {
  const response = await companyScopedRead(request, identity, foreignCompanyId, route);
  expect(response.status(), `${route.name} must reject a foreign company`).toBe(403);
  await expectNoDataPayload(response);
}

function companyScopedRead(
  request: APIRequestContext,
  identity: Identity,
  companyId: string,
  route: CompanyScopedReadRoute,
) {
  return request.get(`${apiBaseUrl}${route.path}`, {
    params: { companyId, ...(route.params ?? {}) },
    headers: authenticatedHeaders(identity),
  });
}

function authenticatedHeaders(identity: Identity) {
  return {
    authorization: `Bearer ${identity.accessToken}`,
    origin: "https://app.dz23.com.br",
  };
}

function password(valueName: string, fileName: string): string {
  const direct = process.env[valueName];
  if (direct) return direct;
  const path = required(fileName);
  const value = readFileSync(path, "utf8").trim();
  if (!value) throw new Error(`${fileName}_EMPTY`);
  return value;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}
