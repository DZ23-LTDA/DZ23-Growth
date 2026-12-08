import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(resolve(process.cwd(), "scripts/production-route-audit.mjs"), "utf8");

describe("production route audit authorization contract", () => {
  it("fails closed when a regular identity reaches an admin surface", () => {
    expect(source).toContain("readAuthenticatedIdentity(page)");
    expect(source).toContain("hasSuperAdminRestrictedState");
    expect(source).toContain('severity: "BLOCKER"');
    expect(source).toContain("non-privileged identity reached an admin route");
  });

  it("also detects a platform administrator rejected by the frontend guard", () => {
    // ADM-SEP: papel único platform_owner; super_admin só como apelido legado de leitura.
    expect(source).toContain('const PLATFORM_ROLE_NAMES = new Set(["platform_owner", "super_admin"]);');
    expect(source).toContain("PLATFORM_ROLE_NAMES.has(authenticatedIdentity.role)");
    expect(source).toContain("platform administrator was denied by the frontend admin guard");
  });

  it("audits the Admin Master on its own host, never inside the common app", () => {
    expect(source).toContain('adminBaseUrl: stripTrailingSlash(process.env.ADMIN_BASE_URL ?? "https://adm.dz23.com.br")');
    expect(source).toContain("visitRoute(page, `${config.adminBaseUrl}${route}`, \"admin\")");
    expect(source).not.toContain("visitRoute(page, `${config.appBaseUrl}${route}`, \"admin\")");
  });

  it("loads its route inventory from the real router instead of hardcoded route lists", () => {
    expect(source).toContain('readRouterRouteInventory()');
    expect(source).toContain('auditablePaths("authenticated")');
    expect(source).not.toContain('const authenticatedRoutes = [');
    expect(source).not.toContain('"/admin-master/overview"');
    expect(source).toContain("ROUTE_AUDIT_INVENTORY_ONLY");
  });

  it("classifies visible controls conservatively without claiming untested actions work or are no-ops", () => {
    expect(source).toContain("classifyVisibleControls(targetPage)");
    expect(source).toContain('"ACTION_ENABLED_UNVERIFIED"');
    expect(source).toContain('"DISABLED_UNEXPLAINED"');
    expect(source).not.toContain('classification = "WORKING"');
    expect(source).not.toContain('classification = "NO_OP"');
  });

  it("only reports WORKING after an allowlisted click changes observable ARIA and target state", () => {
    expect(source).toContain("decideSafeInteraction(descriptor)");
    expect(source).toContain("observableInteractionStateChanged(before, after, decision.kind)");
    expect(source).toContain('verified ? "WORKING" : "BROKEN_INTERACTION"');
    expect(source).toContain('classification: "ACTION_ENABLED_UNVERIFIED"');
  });
});
