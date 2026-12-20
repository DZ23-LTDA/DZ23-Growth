import { describe, expect, it } from "vitest";

import { F5_INVENTORY_TAB_IDS, F5_POS_TAB_IDS, F5_PURCHASE_TAB_IDS, mainRoutePaths, mainRoutes } from "../../e2e/helpers/main-routes";
import { F5_SEED_PURCHASE_ORDER_ID, F5_SEED_SERVICE_ORDER_ID, F5_SEED_SHIFT_ID } from "../../e2e/helpers/f5-seed";
import { f5FixtureFor } from "../../e2e/helpers/f5-fixtures";
import { INVENTORY_TABS } from "@/features/inventory/tabs";
import { PURCHASE_TABS } from "@/features/purchases/tabs";
import { POS_TABS } from "@/features/pos/tabs";

/**
 * F5-J1: a lista de rotas principais dos e2e (a11y, 390 px e o verificador de responsividade) traz as telas novas da F5: cada aba de
 * Compras, Estoque e Caixa, a lista e o detalhe das ordens de serviço (com a OS do seed da API simulada) e a Agenda. A lista de abas do
 * helper não importa as telas (o Node do verificador não as resolve), então este teste a compara com as abas de verdade: aba nova sem
 * entrada no helper falha aqui. Dados SINTETICOS.
 */
describe("e2e: rotas principais da F5 (F5-J1)", () => {
  it("as abas listadas no helper são exatamente as abas de Compras, Estoque e Caixa, na ordem da tela", () => {
    expect([...F5_PURCHASE_TAB_IDS]).toEqual(PURCHASE_TABS.map((tab) => tab.id));
    expect([...F5_INVENTORY_TAB_IDS]).toEqual([...INVENTORY_TABS].sort((a, b) => a.order - b.order).map((tab) => tab.id));
    expect([...F5_POS_TAB_IDS]).toEqual(POS_TABS.map((tab) => tab.id));
  });

  it("cada aba vira uma rota com ?aba= na URL e o caminho sem consulta", () => {
    const routes = mainRoutes();
    for (const [path, tabs] of [["/dashboard/compras", F5_PURCHASE_TAB_IDS], ["/dashboard/estoque", F5_INVENTORY_TAB_IDS], ["/dashboard/caixa", F5_POS_TAB_IDS]] as const) {
      for (const tab of tabs) {
        const route = routes.find((item) => item.url === `${path}?aba=${tab}`);
        expect(route, `${path}?aba=${tab}`).toBeDefined();
        expect(route?.path).toBe(path);
        expect(route?.origin).toBe("extra");
      }
    }
  });

  it("traz a Agenda, a lista de OS (do menu) e o detalhe da OS do seed; Configurações da F5 também", () => {
    const byUrl = new Map(mainRoutes().map((route) => [route.url, route]));
    expect(byUrl.get("/dashboard/agenda")?.origin).toBe("menu");
    expect(byUrl.get("/dashboard/ordens-de-servico")?.origin).toBe("menu");
    expect(byUrl.get(`/dashboard/ordens-de-servico/${F5_SEED_SERVICE_ORDER_ID}`)?.origin).toBe("extra");
    for (const path of ["/dashboard/configuracoes/estoque", "/dashboard/configuracoes/caixa", "/dashboard/configuracoes/agenda"]) {
      expect(byUrl.get(path)?.origin, path).toBe("extra");
    }
    expect(byUrl.get("/dashboard/compras")?.origin).toBe("menu");
    expect(byUrl.get("/dashboard/estoque")?.origin).toBe("menu");
    expect(byUrl.get("/dashboard/caixa")?.origin).toBe("menu");
  });

  it("url e id nunca se repetem; sem consulta, url é o próprio caminho; os caminhos de mainRoutePaths não repetem", () => {
    const routes = mainRoutes();
    expect(new Set(routes.map((route) => route.url)).size).toBe(routes.length);
    expect(new Set(routes.map((route) => route.id)).size).toBe(routes.length);
    for (const route of routes) {
      expect(route.url === route.path || route.url.startsWith(`${route.path}?aba=`), route.url).toBe(true);
      expect(route.path, route.url).not.toContain("?");
    }
    const paths = mainRoutePaths();
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe("e2e: seed da F5 na API simulada (F5-J1)", () => {
  /** O que o seed devolve, só com os campos que o teste lê. */
  interface Seed {
    items?: Array<{ id?: string; onHandMilli?: number; availableMilli?: number; stockValueCents?: number; averageUnitCost?: string; totalCents?: number; goodsCents?: number; freightCents?: number; status?: string }>;
    orders?: unknown[];
    order?: { id?: string; status?: string; totalCents: number; items?: Array<{ totalCents: number }> };
    shift?: { status?: string } | null;
    appointments?: unknown[];
  }
  const get = (path: string, query = "") => f5FixtureFor(path, new URLSearchParams(query)) as Seed | undefined;

  it("tem depósito, saldo com custo, pedido, OS, agenda e turno fechado, e só responde caminhos da F5", () => {
    expect(get("/api/inventory/v2/locations")?.items).toHaveLength(1);
    expect(get("/api/inventory/v2/balances")?.items?.[0]).toMatchObject({ onHandMilli: 10000, availableMilli: 10000, stockValueCents: 100000, averageUnitCost: "100.0000" });
    expect(get("/api/purchases/orders")?.items?.[0]).toMatchObject({ id: F5_SEED_PURCHASE_ORDER_ID, totalCents: 102000, status: "aprovado" });
    expect(get(`/api/purchases/orders/${F5_SEED_PURCHASE_ORDER_ID}`)?.order?.id).toBe(F5_SEED_PURCHASE_ORDER_ID);
    expect(get(`/api/service-orders/${F5_SEED_SERVICE_ORDER_ID}`)?.order).toMatchObject({ id: F5_SEED_SERVICE_ORDER_ID, status: "aberta", totalCents: 23000 });
    expect(get("/api/service-orders")?.orders).toHaveLength(1);
    expect(get(`/api/pos/v2/shifts/${F5_SEED_SHIFT_ID}`)?.shift?.status).toBe("fechado");
    expect(get("/api/pos/v2/shifts/current")).toEqual({ shift: null });
    expect(get("/api/appointments", "from=2026-12-14T03:00:00.000Z&to=2026-12-21T03:00:00.000Z")?.appointments).toHaveLength(1);
    expect(get("/api/fiscal/documents")).toBeUndefined();
    expect(get("/api/contacts")).toBeUndefined();
  });

  it("dinheiro é inteiro em centavos e o total da OS fecha com as linhas", () => {
    const order = get(`/api/service-orders/${F5_SEED_SERVICE_ORDER_ID}`)!.order!;
    for (const item of order.items!) expect(Number.isInteger(item.totalCents)).toBe(true);
    expect(order.items!.reduce((sum, item) => sum + item.totalCents, 0)).toBe(order.totalCents);
    const purchase = get("/api/purchases/orders")!.items![0]!;
    expect(purchase.goodsCents! + purchase.freightCents!).toBe(purchase.totalCents);
  });
});
