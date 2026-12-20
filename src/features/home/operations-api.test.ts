import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, ok } from "@/test/parties";

import { getCostAlerts, getEnterableNotesCount, getExpiryAlerts, getPosOverview, getPurchaseCounters } from "./operations-api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

/*
 * Triagem O9 (G-12, G-01, G-14): as leituras do Início e do sino usam o número que o SERVIDOR contou e lançam erro quando a
 * resposta vem fora do formato (a linha mostra "tentar de novo"); nunca viram "nenhum" ou zero em silêncio.
 */
const mocked = apiMock(api);
const serve = (data: unknown) => mocked.get.mockResolvedValue(ok(data));

const COUNTERS = { rascunho: 1, aguardando_aprovacao: 2, aprovado: 3, parcialmente_recebido: 4, recebido: 5, cancelado: 6 };
const alert = (n: number) => ({ id: `c${n}`, productName: `Produto ${n}`, message: `Custo de Produto ${n} subiu 12%`, increaseBp: 1200 });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("alertas de custo (G-12, G-01)", () => {
  it("o total é o count do servidor, não o tamanho da página: 100 itens e count 120 → 120", async () => {
    serve({ items: Array.from({ length: 100 }, (_, index) => alert(index + 1)), count: 120, costVisible: true });
    const result = await getCostAlerts();
    expect(result.count).toBe(120);
    expect(result.items).toHaveLength(100);
    expect(result.costVisible).toBe(true);
    expect(mocked.get).toHaveBeenCalledWith("/api/purchases/costs/alerts", expect.objectContaining({ query: { limit: 100 }, skipGlobalErrorHandler: true }));
  });

  it("sem permissão de custo: o zero e a lista vazia do servidor", async () => {
    serve({ items: [], count: 0, costVisible: false });
    expect(await getCostAlerts()).toEqual({ items: [], count: 0, costVisible: false });
  });

  it.each([
    ["sem a lista", { count: 1, costVisible: true }, /lista de alertas de custo/u],
    ["lista que não é lista", { items: "x", count: 1, costVisible: true }, /lista de alertas de custo/u],
    ["costVisible que não é booleano", { items: [], count: 0, costVisible: "sim" }, /permissão de ver custo/u],
    ["sem o count", { items: [alert(1)], costVisible: true }, /total de alertas de custo/u],
    ["count negativo", { items: [], count: -1, costVisible: true }, /total de alertas de custo/u],
  ])("fora do formato (%s) lança erro, nunca 'nenhum alerta'", async (_label, data, message) => {
    serve(data);
    await expect(getCostAlerts()).rejects.toThrow(message);
  });
});

describe("lotes vencendo (G-01)", () => {
  it("lista e total do servidor", async () => {
    const alerts = [{ id: "a1", lotCode: "L1", productName: "Iogurte", daysLeft: 2, title: "Lote L1 de Iogurte vence em 2 dias" }];
    serve({ count: 9, alerts });
    expect(await getExpiryAlerts(1)).toEqual({ count: 9, alerts });
  });

  it.each([
    ["sem a lista", { count: 3 }],
    ["lista que não é lista", { count: 3, alerts: { id: "a1" } }],
  ])("fora do formato (%s) lança erro, nunca 'nenhum lote'", async (_label, data) => {
    serve(data);
    await expect(getExpiryAlerts(1)).rejects.toThrow(/lista de lotes vencendo/u);
  });
});

describe("contadores de compra (G-14)", () => {
  it("devolve os contadores do servidor (uma linha basta) sem trocar nenhum valor", async () => {
    serve({ items: [], total: 0, counters: COUNTERS, partial: false });
    expect(await getPurchaseCounters()).toEqual(COUNTERS);
    expect(mocked.get).toHaveBeenCalledWith("/api/purchases/orders", expect.objectContaining({ query: { limit: 1, offset: 0 }, skipGlobalErrorHandler: true }));
  });

  it.each(["aguardando_aprovacao", "aprovado", "parcialmente_recebido"] as const)("sem %s lança erro (o sino e o cartão não somem com o aviso)", async (field) => {
    const counters = Object.fromEntries(Object.entries(COUNTERS).filter(([status]) => status !== field));
    serve({ items: [], total: 0, counters, partial: false });
    await expect(getPurchaseCounters()).rejects.toThrow(/Resposta do servidor sem o total de pedidos/u);
  });

  it.each([
    ["sem counters", { items: [], total: 0, partial: false }],
    ["contador que não é número", { items: [], total: 0, counters: { ...COUNTERS, aprovado: "3" }, partial: false }],
  ])("%s lança erro", async (_label, data) => {
    serve(data);
    await expect(getPurchaseCounters()).rejects.toThrow(/Resposta do servidor sem o total de pedidos/u);
  });
});

describe("notas para dar entrada (junção FIX-O9: mesmo defeito do G-01)", () => {
  it("o total é o do servidor", async () => {
    serve({ items: [], total: 4 });
    expect(await getEnterableNotesCount()).toBe(4);
    expect(mocked.get).toHaveBeenCalledWith("/api/fiscal/v2/received", expect.objectContaining({ query: { model: "nfe", providerStatus: "autorizada", entered: "nao", limit: 1, offset: 0 } }));
  });

  it.each([
    ["sem o total", { items: [] }, /total de notas para dar entrada/u],
    ["total que não é número", { items: [], total: "4" }, /total de notas para dar entrada/u],
    ["total nulo", { items: [], total: null }, /total de notas para dar entrada/u],
    ["lista que não é lista", { items: "x", total: 4 }, /lista de notas para dar entrada/u],
  ])("fora do formato (%s) lança erro, nunca zero", async (_label, data, message) => {
    serve(data);
    await expect(getEnterableNotesCount()).rejects.toThrow(message);
  });
});

describe("visão do caixa (junção FIX-O9: mesmo defeito do G-01)", () => {
  const overview = (longOpen: Record<string, unknown>) => ({
    generatedAt: "2026-12-19T20:00:00.000Z",
    openShifts: { count: 2, longOpen: { thresholdHours: 14, count: 1, ...longOpen } },
    offlinePending: { count: 0 },
  });

  it("devolve os turnos longos que o servidor listou", async () => {
    const items = [{ id: "t1", terminalId: null, terminalName: "Caixa 1 SINTETICO", operator: "Ana SINTETICO", openedAt: "2026-12-19T04:30:00.000Z", hoursOpen: 15 }];
    serve(overview({ items }));
    expect((await getPosOverview()).openShifts.longOpen.items).toEqual(items);
  });

  it.each([
    ["sem a lista", {}],
    ["lista que não é lista", { items: { id: "t1" } }],
  ])("fora do formato (%s) lança erro, nunca lista vazia", async (_label, longOpen) => {
    serve(overview(longOpen));
    await expect(getPosOverview()).rejects.toThrow(/lista de turnos abertos há muito tempo/u);
  });
});
