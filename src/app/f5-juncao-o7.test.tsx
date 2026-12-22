import { readFileSync } from "node:fs";

import { screen } from "@testing-library/react";
import { Wrench } from "lucide-react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { originInfo } from "@/features/inventory/format";
import { fakeApi, installFake, makeReceipt, makeReturn, newFake, renderPurchases, type FakePurchases } from "@/features/purchases/test-utils";
import { api } from "@/lib/api";
import { PurchasesPage } from "@/pages/PurchasesPage";
import { ServiceOrderPage } from "@/pages/ServiceOrderPage";
import { ServiceOrdersPage } from "@/pages/ServiceOrdersPage";
import { SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "@/pages/settings/settings-navigation";
import type { FakeAccessOptions } from "@/test/access";
import { setViewport } from "@/test/parties";
import { deriveRouterRouteInventory } from "../../scripts/lib/router-route-inventory.mjs";
import { MENU_MODULE_IDS } from "../../backend/shared/src/menu-modules";

import { MODULE_REGISTRY } from "./modules/registry";

/*
 * Junção da onda 7 da F5 (F1 telas de compras, F2 telas de estoque, E5 telas da OS, H2 matriz de acesso), lado do navegador:
 *   - E5 no registro (menu por ramo, rota da lista) e no roteador (detalhe `/dashboard/ordens-de-servico/:id`);
 *   - F2: Configurações › Estoque (página própria, entrada no menu de Configurações e rota protegida);
 *   - os links do kardex e das reservas do estoque (F2) levam ao que a F1 e a E5 de fato leem;
 *   - a lista do servidor para fixar no menu conhece o módulo novo.
 * O ci.yml (H2) está em backend/tests/f5-juncao-o7.test.ts.
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const router = readFileSync("src/app/router.tsx", "utf8");
const OS = MODULE_REGISTRY.find((entry) => entry.id === "ordens-servico");

describe("junção F5 onda 7: E5 no menu e nas rotas", () => {
  it("o registro tem 'Ordens de serviço' entre Fornecedores e Documentos, com o acesso de service_orders.view", () => {
    expect(OS).toMatchObject({
      id: "ordens-servico", label: "Ordens de serviço", path: "/dashboard/ordens-de-servico", section: "operar",
      access: { resource: "service_orders", action: "view" }, showInMenu: true, availableFrom: "F5",
    });
    expect([...(OS?.menuBranches ?? [])]).toEqual(["servicos", "misto"]);
    const order = MODULE_REGISTRY.map((entry) => entry.id);
    expect(order.indexOf("ordens-servico")).toBe(order.indexOf("fornecedores") + 1);
    expect(order.indexOf("documentos")).toBe(order.indexOf("ordens-servico") + 1);
    expect(OS?.icon).toBe(Wrench);
  });

  it("a entrada carrega a tela da lista (ServiceOrdersPage)", async () => {
    const page = await OS!.page();
    expect(page.default).toBe(ServiceOrdersPage);
  });

  it("o servidor aceita fixar o módulo no menu (MENU_MODULE_IDS)", () => {
    expect(MENU_MODULE_IDS).toContain("ordens-servico");
  });

  it("o detalhe da OS é rota protegida pelo mesmo acesso, com a tela ServiceOrderPage", () => {
    expect(router).toMatch(/const ServiceOrderPage = lazyNamed\(\(\) => import\("@\/pages\/ServiceOrderPage"\), "ServiceOrderPage"\);/u);
    expect(router).toMatch(/protectedRoute\("dashboard\/ordens-de-servico\/:id", <ServiceOrderPage \/>, \{ access: \{ resource: "service_orders", action: "view" \} \}\)/u);
    expect(typeof ServiceOrderPage).toBe("function");
  });

  it("o inventário de rotas da auditoria tem o detalhe da OS com um id seguro (não existe; só leitura)", () => {
    const inventory = deriveRouterRouteInventory(router);
    expect(inventory).toContainEqual(expect.objectContaining({
      path: "/dashboard/ordens-de-servico/:id", scope: "authenticated", auditable: true,
      auditPath: "/dashboard/ordens-de-servico/00000000-0000-4000-8000-000000000000",
    }));
  });
});

describe("junção F5 onda 7: Configurações › Estoque (F2)", () => {
  it("entrada no menu de Configurações, grupo Operação, com inventory.view", () => {
    expect(SETTINGS_PAGE_LINKS).toContainEqual(expect.objectContaining({
      id: "estoque", label: "Estoque", to: "/dashboard/configuracoes/estoque", group: "Operação", access: { resource: "inventory", action: "view" },
    }));
    const ids = (can: (resource: string) => boolean) => visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("estoque");
    expect(ids((resource) => resource !== "inventory")).not.toContain("estoque");
  });

  it("rota protegida por inventory.view com a página InventorySettingsPage", () => {
    expect(router).toMatch(/const InventorySettingsPage = lazyNamed\(\(\) => import\("@\/pages\/settings\/InventorySettingsPage"\), "InventorySettingsPage"\);/u);
    expect(router).toMatch(/protectedRoute\("dashboard\/configuracoes\/estoque", <InventorySettingsPage \/>, \{ access: \{ resource: "inventory", action: "view" \} \}\)/u);
  });
});

describe("junção F5 onda 7: links do estoque (F2) para compras (F1) e OS (E5)", () => {
  const mockedApi = fakeApi(api);
  let server: FakePurchases;
  const RECEBIMENTO = makeReceipt({ id: "rec-juncao-o7" });
  const DEVOLUCAO = makeReturn({ id: "dev-juncao-o7" });

  beforeEach(() => {
    server = newFake({ receipts: [RECEBIMENTO], returns: [DEVOLUCAO] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installFake(mockedApi, server);
    mocks.access.options = {};
    setViewport(1280);
  });

  it("ordem de serviço → o detalhe /dashboard/ordens-de-servico/<id> (a rota da E5)", () => {
    expect(originInfo("ordem_servico", "os 1").to).toBe("/dashboard/ordens-de-servico/os%201");
    expect(`${OS!.path}/:id`).toBe("/dashboard/ordens-de-servico/:id");
  });

  it("recebimento de compra → Compras › Recebimentos com o recebimento aberto (a F1 lê ?recebimento=)", async () => {
    const to = originInfo("purchase_receipt", RECEBIMENTO.id).to!;
    expect(to).toBe(`/dashboard/compras?aba=recebimentos&recebimento=${RECEBIMENTO.id}`);
    renderPurchases(<PurchasesPage />, to);
    expect(await screen.findByRole("dialog", { name: "Recebimento de mercadoria" })).toBeInTheDocument();
    // O painel é modal: o resto da página fica escondido do leitor de tela enquanto ele está aberto.
    expect(screen.getByRole("tab", { name: "Recebimentos", selected: true, hidden: true })).toBeInTheDocument();
    expect(server.count("GET", new RegExp(`/api/purchases/receipts/${RECEBIMENTO.id}$`, "u"))).toBeGreaterThan(0);
  });

  it("devolução de compra → Compras › Devoluções com o id da devolução (detalhe lido por ?devolucao= desde a FIX-O7 P-d)", async () => {
    const to = originInfo("purchase_return", DEVOLUCAO.id).to!;
    expect(to).toBe(`/dashboard/compras?aba=devolucoes&devolucao=${DEVOLUCAO.id}`);
    renderPurchases(<PurchasesPage />, to);
    expect(await screen.findByRole("dialog", { name: "Devolução de compra" })).toBeInTheDocument();
    // Como no recebimento: o painel é modal e esconde o resto da página do leitor de tela.
    expect(screen.getByRole("tab", { name: "Devoluções", selected: true, hidden: true })).toBeInTheDocument();
  });

  it("inventário e produção (F3, onda 8) mantêm os parâmetros combinados", () => {
    expect(originInfo("contagem", "c1").to).toBe("/dashboard/estoque?aba=inventario&contagem=c1");
    expect(originInfo("producao", "p1").to).toBe("/dashboard/estoque?aba=producao&ordem=p1");
  });
});
