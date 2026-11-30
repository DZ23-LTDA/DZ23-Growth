import { describe, expect, it } from "vitest";
import { BACKEND_CONTRACT_PENDING_NAV_IDS, NAVIGATION } from "@/config/navigation";
import { getVisibleNavigationItems, isBackendContractPendingNavigationId, isItemVisible } from "@/lib/navigation";
import { permissionsForRole, type User } from "@/types/auth";

const adminUser: User = {
  id: "user_admin",
  name: "Admin",
  email: "admin@example.com",
  role: "admin",
  permissions: permissionsForRole("admin"),
};

const superAdminUser: User = {
  ...adminUser,
  id: "user_super_admin",
  role: "super_admin",
  permissions: permissionsForRole("super_admin"),
};

const activeModules = {
  "api-dev": true,
  agents: true,
  contracts: true,
  documents: true,
  "financial-docs": true,
  fiscal: true,
  "knowledge-base": true,
} satisfies Record<string, boolean>;

describe("navigation production visibility", () => {
  it("hides backend-pending modules in API mode", () => {
    const ids = getVisibleNavigationItems({
      user: adminUser,
      activeModules,
      apiMode: "api",
    }).map((item) => item.id);

    for (const pendingId of BACKEND_CONTRACT_PENDING_NAV_IDS) {
      expect(ids).not.toContain(pendingId);
    }

    expect(ids).toContain("contracts");
    expect(ids).not.toContain("plans");
    expect(ids).not.toContain("marketplace");
    expect(ids).not.toContain("developers");
    expect(ids).not.toContain("whatsapp-providers");
    expect(ids).toContain("settings");
    expect(ids).not.toContain("integrations");
  });

  it("keeps backend-pending modules available in mock mode for development", () => {
    const ids = getVisibleNavigationItems({
      user: adminUser,
      activeModules,
      apiMode: "mock",
    }).map((item) => item.id);

    for (const pendingId of BACKEND_CONTRACT_PENDING_NAV_IDS) {
      expect(ids).toContain(pendingId);
    }
  });

  it("uses a shared backend-pending predicate for sidebar and direct-route guards", () => {
    for (const pendingId of BACKEND_CONTRACT_PENDING_NAV_IDS) {
      expect(isBackendContractPendingNavigationId(pendingId, "api")).toBe(true);
      expect(isBackendContractPendingNavigationId(pendingId, "mock")).toBe(false);
    }

    expect(isBackendContractPendingNavigationId("plans", "api")).toBe(false);
  });

  it("does not expose an uninstalled workspace module to a platform administrator", () => {
    const ids = getVisibleNavigationItems({
      user: superAdminUser,
      activeModules: { ...activeModules, fiscal: false },
      apiMode: "api",
    }).map((item) => item.id);

    expect(ids).not.toContain("fiscal");
    expect(ids).toContain("admin-tenants");
  });

  it.each(["unknown", "free"] as const)("fails closed for a %s plan when an item requires Starter", (plan) => {
    const item = { ...NAVIGATION[0], planRequired: "starter" as const };

    expect(isItemVisible(item, { user: adminUser, activeModules, plan })).toBe(false);
  });

  it("does not label the Admin Master integrations route as marketplace", () => {
    expect(NAVIGATION).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "admin-integrations",
          label: "Integrações Admin",
          path: "/dashboard/administracao/integracoes",
        }),
      ]),
    );
    expect(NAVIGATION).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Marketplace Admin",
          path: "/dashboard/administracao/integracoes",
        }),
      ]),
    );
  });

  it("publishes only canonical dashboard paths for authenticated navigation", () => {
    expect(NAVIGATION.every((item) => item.path === "/dashboard" || item.path.startsWith("/dashboard/"))).toBe(true);
    expect(NAVIGATION).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "contacts", path: "/dashboard/contatos" }),
      expect.objectContaining({ id: "tasks", path: "/dashboard/tarefas" }),
      expect.objectContaining({ id: "calendar", path: "/dashboard/agenda" }),
      expect.objectContaining({ id: "inbox", path: "/dashboard/mensagens" }),
      expect.objectContaining({ id: "contracts", path: "/dashboard/contratos" }),
    ]));
  });

  it("uses the simplified business menu labels", () => {
    expect(NAVIGATION).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "dashboard", label: "Início", group: "main" }),
      expect.objectContaining({ id: "inbox", label: "Atendimento", group: "main", counter: "whatsapp" }),
      expect.objectContaining({ id: "whatsapp", showInSidebar: false }),
      expect.objectContaining({ id: "contacts", label: "Contatos", group: "sales" }),
      expect.objectContaining({ id: "crm", label: "CRM", group: "sales" }),
      expect.objectContaining({ id: "integrations", label: "Integrador", group: "platform" }),
      expect.objectContaining({ id: "monitoring", label: "Status e logs", group: "platform" }),
    ]));
  });
});
