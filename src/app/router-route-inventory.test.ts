import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deriveRouterRouteInventory } from "../../scripts/lib/router-route-inventory.mjs";
import { getProvider } from "@/services/integrations.service";

const source = readFileSync("src/app/router.tsx", "utf8");

describe("router-derived production audit inventory", () => {
  it("derives public, authenticated and Admin Master routes (own host) from the real routers", () => {
    const inventory = deriveRouterRouteInventory(source);

    expect(inventory).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/", scope: "marketing", auditable: true }),
      expect.objectContaining({ path: "/auth/login", scope: "public-app", auditable: true }),
      expect.objectContaining({ path: "/dashboard/vendas", scope: "authenticated", auditable: true }),
      // ADM-SEP: o Admin Master vive no próprio domínio, com as telas na raiz (AdminMasterRoot).
      expect.objectContaining({ path: "/visao-geral", scope: "admin", auditable: true, declaredBy: "admin-master-root" }),
      expect.objectContaining({ path: "/usuarios", scope: "admin", auditable: true }),
    ]));
    expect(inventory.some((route) => route.path.startsWith("/admin-master/"))).toBe(false);
    // O app comum não registra nenhuma tela da plataforma, em nenhum escopo.
    expect(inventory.some((route) => route.path.startsWith("/dashboard/administracao"))).toBe(false);
    expect(inventory.filter((route) => route.scope !== "admin").some((route) => /^\/admin(\/|$)/u.test(route.path))).toBe(false);
  });

  it("audits parameterized routes only through their explicit safe fixtures", () => {
    const inventory = deriveRouterRouteInventory(source);
    expect(inventory).toContainEqual(expect.objectContaining({
      path: "/dashboard/configuracoes/integracoes/:provider",
      scope: "authenticated",
      auditable: true,
      auditPath: "/dashboard/configuracoes/integracoes/resend",
    }));
    // F4-I2: o detalhe da nota é auditado com um id que não existe (só leitura: a tela diz "nota não encontrada").
    expect(inventory).toContainEqual(expect.objectContaining({
      path: "/dashboard/fiscal/:id",
      scope: "authenticated",
      auditable: true,
      auditPath: "/dashboard/fiscal/00000000-0000-4000-8000-000000000000",
    }));
    // A rota auditada abre um provedor que existe no catálogo da v1 e não inicia OAuth ao abrir.
    const resend = getProvider("resend");
    expect(resend?.id).toBe("resend");
    // F0-B7 (auditoria da B6): a fixture precisa de fato não ser OAuth (o comentário acima só dizia).
    expect(resend?.primaryAuth).toBe("api_key");
    expect(resend?.authKinds).not.toContain("oauth2");
    expect(resend?.authKinds).not.toContain("oauth");
    expect(inventory.filter((route) => route.path.includes(":")).every(
      (route) => route.auditable && route.auditPath !== undefined && !route.auditPath.includes(":"),
    )).toBe(true);
  });

  it("contains no duplicate scope/path pair", () => {
    const inventory = deriveRouterRouteInventory(source);
    expect(new Set(inventory.map((route) => `${route.scope}:${route.path}`)).size).toBe(inventory.length);
  });
});
