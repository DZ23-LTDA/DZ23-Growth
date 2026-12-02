import { describe, expect, it } from "vitest";
import { BACKEND_CONTRACT_PENDING_NAV_IDS, NAVIGATION } from "@/config/navigation";
import { getVisibleNavigationItems, isBackendContractPendingNavigationId, isItemVisible } from "@/lib/navigation";
import { menuEntries } from "@/app/modules/registry";
import type { User } from "@/types/auth";

const adminUser: User = {
  id: "user_admin",
  name: "Admin",
  email: "admin@example.com",
  role: "admin",
  permissions: [],
};

const superAdminUser: User = {
  ...adminUser,
  id: "user_super_admin",
  role: "super_admin",
  permissions: ["platform.admin"],
};

/** Operador com permissão de ver todos os módulos do app de empresa. */
const operatorUser: User = {
  id: "user_operator",
  name: "Operador",
  email: "operador@example.com",
  role: "employee",
  permissions: [],
};

/** F1-C5: quem decide é o acesso efetivo do servidor (`useAccess().can`), não o papel. */
const canEverything = () => true;

describe("navigation production visibility", () => {
  it("hides backend-pending modules in API mode", () => {
    const ids = getVisibleNavigationItems({ user: adminUser, apiMode: "api", can: canEverything }).map((item) => item.id);

    for (const pendingId of BACKEND_CONTRACT_PENDING_NAV_IDS) {
      expect(ids).not.toContain(pendingId);
    }

    // F2-J1: Contratos virou aba de Vendas (a rota antiga só redireciona); as telas da F2 entram.
    expect(ids).not.toContain("contratos");
    expect(ids).toEqual(expect.arrayContaining(["fornecedores", "funil", "comissoes"]));
    expect(ids).toContain("configuracoes");
    expect(ids).not.toContain("plans");
    expect(ids).not.toContain("marketplace");
    expect(ids).not.toContain("developers");
    expect(ids).not.toContain("whatsapp-providers");
    expect(ids).not.toContain("integrations");
  });

  it("keeps backend-pending modules available in mock mode for development", () => {
    const ids = getVisibleNavigationItems({ user: adminUser, apiMode: "mock", can: canEverything }).map((item) => item.id);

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

  it("derives the company menu from the module registry, in registry order", () => {
    const companyItems = NAVIGATION.filter((item) => !item.superAdminOnly);
    expect(companyItems.map((item) => item.id)).toEqual(menuEntries().map((entry) => entry.id));
    expect(companyItems.map((item) => item.path)).toEqual(menuEntries().map((entry) => entry.path));
  });

  it("no item depends on an installed module (D18)", () => {
    for (const item of NAVIGATION) {
      expect(item).not.toHaveProperty("requiredModule");
    }
  });

  it("gives the admin and an operator with view on everything the same menu ids", () => {
    const adminIds = getVisibleNavigationItems({ user: adminUser, apiMode: "api", can: canEverything }).map((item) => item.id);
    const operatorIds = getVisibleNavigationItems({ user: operatorUser, apiMode: "api", can: canEverything }).map((item) => item.id);

    expect(operatorIds).toEqual(adminIds);
    expect(adminIds).toEqual(menuEntries().map((entry) => entry.id));
  });

  it("hides a module only when the permission to view it is missing", () => {
    // F1-FIX7 item 8: o Financeiro abre com receber OU pagar; some só sem os dois.
    const withoutFinance = (resource: string) => resource !== "finance_receivables" && resource !== "finance_payables";
    const ids = getVisibleNavigationItems({ user: operatorUser, apiMode: "api", can: withoutFinance }).map((item) => item.id);

    expect(ids).not.toContain("financeiro");
    expect(ids).toContain("inicio");
  });

  // F1-FIX4 item 3: Configurações também é de todo membro (seções pessoais); as da empresa pedem
  // settings.view dentro da tela.
  it("without a known access, shows only the screens of every member (fails closed)", () => {
    const ids = getVisibleNavigationItems({ user: adminUser, apiMode: "api" }).map((item) => item.id);
    expect(ids).toEqual(["inicio", "configuracoes"]);
  });

  it("the platform administrator does not bypass the company access (the server decides)", () => {
    const ids = getVisibleNavigationItems({ user: superAdminUser, apiMode: "api", can: () => false }).map((item) => item.id);
    expect(ids).toContain("admin-tenants");
    expect(ids).not.toContain("financeiro");
  });

  it("keeps the platform area for the platform administrator only", () => {
    const superIds = getVisibleNavigationItems({ user: superAdminUser, apiMode: "api", can: canEverything }).map((item) => item.id);
    const adminIds = getVisibleNavigationItems({ user: adminUser, apiMode: "api", can: canEverything }).map((item) => item.id);

    expect(superIds).toContain("admin-tenants");
    expect(superIds).toContain("notas");
    expect(adminIds).not.toContain("admin-tenants");
  });

  it("publishes every path once (the admin-health/admin-monitoring duplicate of A11 is gone)", () => {
    const paths = NAVIGATION.map((item) => item.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it.each(["unknown", "free"] as const)("fails closed for a %s plan when an item requires Starter", (plan) => {
    const item = { ...NAVIGATION[0], planRequired: "starter" as const };

    expect(isItemVisible(item, { user: adminUser, plan, can: canEverything })).toBe(false);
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
      expect.objectContaining({ id: "clientes", path: "/dashboard/contatos" }),
      expect.objectContaining({ id: "tarefas", path: "/dashboard/tarefas" }),
      expect.objectContaining({ id: "agenda", path: "/dashboard/agenda" }),
      expect.objectContaining({ id: "atendimento", path: "/dashboard/mensagens" }),
      expect.objectContaining({ id: "funil", path: "/dashboard/funil" }),
      expect.objectContaining({ id: "fornecedores", path: "/dashboard/fornecedores" }),
      expect.objectContaining({ id: "comissoes", path: "/dashboard/comissoes" }),
    ]));
  });

  it("uses the simplified business menu labels and sections", () => {
    expect(NAVIGATION).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "inicio", label: "Início", group: "trabalho" }),
      expect.objectContaining({ id: "atendimento", label: "Atendimento", group: "trabalho", counter: "whatsapp" }),
      expect.objectContaining({ id: "tarefas", label: "Tarefas", group: "trabalho", counter: "tasks" }),
      expect.objectContaining({ id: "clientes", label: "Clientes", group: "vender" }),
      expect.objectContaining({ id: "vendas", label: "Vendas", group: "vender" }),
      expect.objectContaining({ id: "financeiro", label: "Financeiro", group: "financas" }),
      expect.objectContaining({ id: "configuracoes", label: "Configurações", group: "sistema" }),
    ]));
  });
});
