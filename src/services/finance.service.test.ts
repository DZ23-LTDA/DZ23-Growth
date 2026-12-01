import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

const financeProvider = {
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  search: vi.fn(),
  paginate: vi.fn(),
  useAll: vi.fn(),
};

vi.mock("@/services/providers", () => ({
  DataProvider: {
    finance: financeProvider,
  },
}));

describe("financeService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("updates invoice status through the REST provider", async () => {
    const { financeService } = await import("./finance.service");
    financeProvider.getById.mockResolvedValueOnce({
      id: "inv-1",
      events: [{ at: "2026-07-13T00:00:00.000Z", kind: "created", message: "Criado" }],
    });
    financeProvider.update.mockResolvedValueOnce({ id: "inv-1", status: "paga" });

    await financeService.setInvoiceStatus("inv-1", "paga");

    expect(financeProvider.update).toHaveBeenCalledWith(
      "inv-1",
      expect.objectContaining({
        status: "paga",
        paidAt: expect.any(String),
        events: [
          { at: "2026-07-13T00:00:00.000Z", kind: "created", message: "Criado" },
          expect.objectContaining({ kind: "paid", message: "Status alterado para paga" }),
        ],
      }),
    );
  });

  it("creates paid receivables from POS sales through the REST provider", async () => {
    const { financeService } = await import("./finance.service");
    financeProvider.create.mockResolvedValueOnce({ id: "fin-1" });

    await financeService.createFromSale({ customer: "Consumidor", total: 120, saleId: "sale-1" });

    expect(financeProvider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "Consumidor",
        description: "Venda PDV #sale-1",
        amount: 120,
        status: "paga",
        direction: "receber",
        origin: "pdv",
      }),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  it("loads tenant-wide finance taxonomy through the REST contract", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      return json({ data: { items: [{ id: path.includes("categories") ? "category-1" : "center-1", name: path.includes("categories") ? "Vendas" : "Matriz" }], total: 1, page: 1, pageSize: 100 } });
    }));
    const { financeService } = await import("./finance.service");

    await expect(financeService.listCategories()).resolves.toEqual(["Vendas"]);
    await expect(financeService.listCostCenters()).resolves.toEqual(["Matriz"]);
  });

  it("uses the backend page limit and loads every finance taxonomy page", async () => {
    const urls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      urls.push(url);
      const page = Number(url.searchParams.get("page"));
      return json({ data: {
        items: page === 1 ? [{ id: "category-1", name: "Vendas" }] : [{ id: "category-2", name: "Serviços" }],
        total: 2,
        page,
        pageSize: 100,
      } });
    }));
    const { financeService } = await import("./finance.service");

    await expect(financeService.listCategories()).resolves.toEqual(["Vendas", "Serviços"]);
    expect(urls.map((url) => url.search)).toEqual(["?page=1&pageSize=100", "?page=2&pageSize=100"]);
  });

  it("creates and removes finance taxonomy through tenant-scoped REST resources", async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { const url = new URL(String(input)); const method = init?.method ?? "GET"; const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined; calls.push({ path: url.pathname, method, body }); if (method === "GET") return json({ data: { items: [{ id: "category-1", name: "Vendas" }], total: 1, page: 1, pageSize: 100 } }); return json({ data: method === "POST" ? { id: "category-1", name: "Vendas" } : { deleted: true } }); }));
    const { financeService } = await import("./finance.service");

    await financeService.addCategory("Vendas");
    await financeService.removeCategory("Vendas");
    expect(calls).toEqual([
      { path: "/api/finance-categories", method: "POST", body: { name: "Vendas" } },
      { path: "/api/finance-categories", method: "GET", body: undefined },
      { path: "/api/finance-categories/category-1", method: "DELETE", body: undefined },
    ]);
  });
});

function json(body: unknown) { return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }); }

describe("withCostCenterId (F1-C3)", () => {
  it("grava o id do centro de custo escolhido pelo nome, para o servidor aplicar o escopo do perfil", async () => {
    const { withCostCenterId } = await import("./finance.service");
    const entries = [{ id: "cc-1", name: "Loja" }, { id: "cc-2", name: "Fábrica" }];
    expect(withCostCenterId({ description: "x", costCenter: "Fábrica" }, entries)).toEqual({ description: "x", costCenter: "Fábrica", costCenterId: "cc-2" });
  });

  it("sem centro de custo, ou nome que não existe no catálogo, não envia id (o servidor nunca recebe id inventado)", async () => {
    const { withCostCenterId } = await import("./finance.service");
    const entries = [{ id: "cc-1", name: "Loja" }];
    expect(withCostCenterId({ description: "x", costCenter: undefined, costCenterId: "velho" }, entries)).toEqual({ description: "x", costCenter: undefined, costCenterId: undefined });
    expect(withCostCenterId({ costCenter: "Sumiu" }, entries)).toEqual({ costCenter: "Sumiu", costCenterId: undefined });
  });
});
