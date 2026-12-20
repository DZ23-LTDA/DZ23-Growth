import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CHECKLIST_TEMPLATES_PATH, OS_PATH } from "@/features/service-orders/labels";
import { SETTINGS_PAGE_LINKS } from "@/pages/settings/settings-navigation";
import { deriveRouterRouteInventory } from "../../scripts/lib/router-route-inventory.mjs";

/**
 * FIX-O11C (REQ-F5-081): a tela de modelos de checklist da OS mora dentro das ordens de serviço, protegida por
 * `service_orders: ver`, antes da rota dinâmica `:id`, e SEM item novo no menu principal (DEC-63) nem em Configurações.
 */
const router = readFileSync("src/app/router.tsx", "utf8");

describe("FIX-O11C: rota dos modelos de checklist da OS", () => {
  it("fica dentro das ordens de serviço", () => {
    expect(CHECKLIST_TEMPLATES_PATH).toBe(`${OS_PATH}/modelos-de-checklist`);
    expect(CHECKLIST_TEMPLATES_PATH).toBe("/dashboard/ordens-de-servico/modelos-de-checklist");
  });

  it("rota protegida por service_orders.view com a ChecklistModelosPage, declarada antes de `ordens-de-servico/:id`", () => {
    expect(router).toMatch(/const ChecklistModelosPage = lazyNamed\(\(\) => import\("@\/pages\/ChecklistModelosPage"\), "ChecklistModelosPage"\);/u);
    const rota = 'protectedRoute("dashboard/ordens-de-servico/modelos-de-checklist", <ChecklistModelosPage />, { access: { resource: "service_orders", action: "view" } })';
    expect(router).toContain(rota);
    expect(router.indexOf(rota)).toBeLessThan(router.indexOf('protectedRoute("dashboard/ordens-de-servico/:id"'));
  });

  it("o inventário de rotas da auditoria conhece a rota nova (estática, auditável)", () => {
    expect(deriveRouterRouteInventory(router)).toContainEqual(expect.objectContaining({ path: CHECKLIST_TEMPLATES_PATH, scope: "authenticated", auditable: true }));
  });

  it("não cria entrada em Configurações (menu enxuto por ramo)", () => {
    expect(SETTINGS_PAGE_LINKS.map((link) => link.to)).not.toContain(CHECKLIST_TEMPLATES_PATH);
  });
});