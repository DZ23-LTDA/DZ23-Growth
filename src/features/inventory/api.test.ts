import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, apiMock, ok } from "@/test/parties";

import {
  completeTransfer, createMovement, getInventorySettings, getTransfer, inventoryErrorInfo, listBalances, listBusinessUnits, listLots,
  listMovements, openCount, previewProductionReverse, recordCount, reverseMovement, reverseProduction, unwrap, updateInventorySettings,
} from "./api";
import { id } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

const mocked = apiMock(api);

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  vi.mocked(api.put).mockReset();
});

describe("api do estoque", () => {
  it("unwrap tira o envelope { success, data }", () => {
    expect(unwrap<{ a: number }>({ success: true, data: { a: 1 } })).toEqual({ a: 1 });
    expect(unwrap<{ a: number }>({ a: 2 })).toEqual({ a: 2 });
  });

  it("listBalances manda só os filtros preenchidos e devolve a página do servidor", async () => {
    mocked.get.mockResolvedValue(ok({ items: [], page: 1, pageSize: 50, total: 0, costVisible: true }));
    const result = await listBalances({ locationId: id(1), belowMinimum: true, productId: "", page: 2 });
    const [path, options] = mocked.get.mock.calls[0]! as [string, { query: Record<string, unknown> }];
    expect(path).toBe("/api/inventory/v2/balances");
    expect(options.query).toEqual({ locationId: id(1), belowMinimum: "true", page: 2 });
    expect(result).toMatchObject({ items: [], total: 0, costVisible: true });
  });

  it("listBalances sem 'abaixo do mínimo' não manda o filtro", async () => {
    mocked.get.mockResolvedValue(ok({ items: [], total: 0 }));
    await listBalances({ belowMinimum: false });
    expect((mocked.get.mock.calls[0]![1] as { query: Record<string, unknown> }).query).toEqual({});
  });

  it("listMovements usa o cursor do servidor e o limite", async () => {
    mocked.get.mockResolvedValue(ok({ items: [], nextCursor: "abc", costVisible: false }));
    const page = await listMovements({ productId: id(11), cursor: "xyz", limit: 25 });
    expect((mocked.get.mock.calls[0]![1] as { query: Record<string, unknown> }).query).toEqual({ productId: id(11), cursor: "xyz", limit: 25 });
    expect(page).toEqual({ items: [], nextCursor: "abc", costVisible: false });
  });

  it("listLots passa a data limite de validade", async () => {
    mocked.get.mockResolvedValue(ok({ items: [], total: 0 }));
    await listLots({ expiringBefore: "2027-01-14", pageSize: 200 });
    expect((mocked.get.mock.calls[0]![1] as { query: Record<string, unknown> }).query).toEqual({ expiringBefore: "2027-01-14", pageSize: 200 });
  });

  it("createMovement envia a chave de idempotência dentro do corpo", async () => {
    mocked.post.mockResolvedValue(ok({ movements: [], replayed: false, costVisible: true }));
    await createMovement({ idempotencyKey: "chave-de-teste-0001", kind: "output", productId: id(11), locationId: id(1), qtyMilli: 1_000, reason: "Quebra" });
    expect(mocked.post.mock.calls[0]![0]).toBe("/api/inventory/v2/movements");
    expect(mocked.post.mock.calls[0]![1]).toMatchObject({ idempotencyKey: "chave-de-teste-0001", qtyMilli: 1_000 });
  });

  it("reverseMovement e completeTransfer mandam o previewHash e a chave", async () => {
    mocked.post.mockResolvedValue(ok({ movements: [], replayed: false, costVisible: true, transfer: { id: id(1) } }));
    await reverseMovement(id(5), { idempotencyKey: "chave-de-teste-0002", previewHash: "a".repeat(64), reason: "Erro" });
    expect(mocked.post.mock.calls[0]![0]).toBe(`/api/inventory/v2/movements/${id(5)}/reverse`);
    // FIX-O7 G-22: o corpo do estorno é conferido inteiro (sem o previewHash o servidor não sabe qual prévia a pessoa viu).
    expect(mocked.post.mock.calls[0]![1]).toEqual({ idempotencyKey: "chave-de-teste-0002", previewHash: "a".repeat(64), reason: "Erro" });
    await completeTransfer(id(6), { idempotencyKey: "chave-de-teste-0003", previewHash: "b".repeat(64) });
    expect(mocked.post.mock.calls[1]![0]).toBe(`/api/inventory/v2/transfers/${id(6)}/complete`);
    expect(mocked.post.mock.calls[1]![1]).toEqual({ idempotencyKey: "chave-de-teste-0003", previewHash: "b".repeat(64) });
  });
});

describe("FIX-O8: estorno da produção, inventário parcial e lote novo na contagem", () => {
  it("P-F3-c: a prévia do estorno lê o caminho certo e devolve os movimentos do servidor", async () => {
    mocked.get.mockResolvedValue(ok({ order: { id: id(8) }, previewHash: "a".repeat(64), sufficient: true, outputAvailableQtyMilli: 4_000, movements: [{ id: id(9), kind: "production_output" }], costVisible: true }));
    const preview = await previewProductionReverse(id(8));
    expect(mocked.get.mock.calls[0]![0]).toBe(`/api/inventory/v2/production-orders/${id(8)}/reverse-preview`);
    expect(preview).toMatchObject({ previewHash: "a".repeat(64), sufficient: true, outputAvailableQtyMilli: 4_000, costVisible: true });
    expect(preview.movements).toHaveLength(1);
  });

  it("P-F3-c: o estorno manda exatamente { idempotencyKey, previewHash, reason }", async () => {
    mocked.post.mockResolvedValue(ok({ order: { id: id(8), status: "estornada" }, movements: [], replayed: false, costVisible: false }));
    const result = await reverseProduction(id(8), { idempotencyKey: "chave-de-teste-0009", previewHash: "c".repeat(64), reason: "Ficha errada" });
    expect(mocked.post.mock.calls[0]![0]).toBe(`/api/inventory/v2/production-orders/${id(8)}/reverse`);
    expect(mocked.post.mock.calls[0]![1]).toEqual({ idempotencyKey: "chave-de-teste-0009", previewHash: "c".repeat(64), reason: "Ficha errada" });
    expect(result).toMatchObject({ order: { status: "estornada" }, replayed: false, costVisible: false });
  });

  it("P-F3-b: abrir inventário parcial manda os productIds; contar lote novo manda newLot", async () => {
    mocked.post.mockResolvedValue(ok({ count: { id: id(8), lines: [] }, costVisible: false }));
    await openCount({ idempotencyKey: "chave-de-teste-0010", locationId: id(1), blind: true, productIds: [id(11), id(12)] });
    expect(mocked.post.mock.calls[0]![1]).toEqual({ idempotencyKey: "chave-de-teste-0010", locationId: id(1), blind: true, productIds: [id(11), id(12)] });
    await recordCount(id(8), [{ productId: id(12), lotId: null, newLot: { code: "L-1", expiresOn: "2027-01-31" }, qtyMilli: 2_000 }]);
    expect(mocked.post.mock.calls[1]![1]).toEqual({ items: [{ productId: id(12), lotId: null, newLot: { code: "L-1", expiresOn: "2027-01-31" }, qtyMilli: 2_000 }] });
  });
});

describe("FIX-O7 P-e: configurações, unidades de negócio e transferência por id", () => {
  it("getInventorySettings lê reservar no pedido, dias de alerta e a versão", async () => {
    mocked.get.mockResolvedValue(ok({ reserveOnSalesOrder: true, expiryAlertDays: 15, version: 4 }));
    await expect(getInventorySettings()).resolves.toEqual({ reserveOnSalesOrder: true, expiryAlertDays: 15, version: 4 });
    expect(mocked.get.mock.calls[0]![0]).toBe("/api/inventory/v2/settings");
  });

  it("getInventorySettings também lê a resposta dentro de { settings } (como o plugin do Lote A responde)", async () => {
    mocked.get.mockResolvedValue(ok({ settings: { reserveOnSalesOrder: false, expiryAlertDays: 30, version: 0 } }));
    await expect(getInventorySettings()).resolves.toEqual({ reserveOnSalesOrder: false, expiryAlertDays: 30, version: 0 });
  });

  it("updateInventorySettings manda PUT com a versão esperada e devolve a versão nova do servidor", async () => {
    vi.mocked(api.put).mockResolvedValue(ok({ reserveOnSalesOrder: false, expiryAlertDays: 20, version: 5 }));
    const saved = await updateInventorySettings({ reserveOnSalesOrder: false, expiryAlertDays: 20, expectedVersion: 4 });
    expect(vi.mocked(api.put).mock.calls[0]![0]).toBe("/api/inventory/v2/settings");
    expect(vi.mocked(api.put).mock.calls[0]![1]).toEqual({ reserveOnSalesOrder: false, expiryAlertDays: 20, expectedVersion: 4 });
    expect(saved).toEqual({ reserveOnSalesOrder: false, expiryAlertDays: 20, version: 5 });
  });

  it("listBusinessUnits devolve id e nome das unidades ativas", async () => {
    mocked.get.mockResolvedValue(ok([{ id: id(900), companyId: "c", code: "CENTRO", name: "Filial Centro", status: "ACTIVE" }]));
    await expect(listBusinessUnits()).resolves.toEqual([{ id: id(900), name: "Filial Centro" }]);
    expect(mocked.get.mock.calls[0]![0]).toBe("/api/business-units");
  });

  it("getTransfer lê a transferência pelo id", async () => {
    mocked.get.mockResolvedValue(ok({ transfer: { id: id(7) }, costVisible: false }));
    await expect(getTransfer(id(7))).resolves.toEqual({ transfer: { id: id(7) }, costVisible: false });
    expect(mocked.get.mock.calls[0]![0]).toBe(`/api/inventory/v2/transfers/${id(7)}`);
  });
});

describe("erros do estoque em português, com a próxima ação", () => {
  it("prévia velha pede nova prévia", () => {
    const info = inventoryErrorInfo(apiError(409, "INVENTORY_PREVIEW_STALE", "O movimento mudou."));
    expect(info.stale).toBe(true);
    expect(info.message).toMatch(/mudou depois da prévia/u);
  });

  it("saldo insuficiente usa a mensagem do servidor e junta o disponível quando ele vem", () => {
    const info = inventoryErrorInfo(apiError(409, "INVENTORY_INSUFFICIENT_STOCK", "Estoque insuficiente.", { availableQtyMilli: 2_500 }));
    expect(info.serverCode).toBe("INVENTORY_INSUFFICIENT_STOCK");
    expect(info.message).toContain("Estoque insuficiente.");
    expect(info.message).toContain("Disponível: 2,5");
    expect(info.stale).toBe(false);
  });

  it("outros erros mostram a mensagem do servidor", () => {
    expect(inventoryErrorInfo(apiError(409, "INVENTORY_LOCATION_HAS_STOCK", "Este depósito ainda tem saldo.")).message).toBe("Este depósito ainda tem saldo.");
  });

  it("erro que não é do servidor vira mensagem genérica com a próxima ação", () => {
    expect(inventoryErrorInfo(new Error("x")).message).toMatch(/Tente de novo/u);
  });
});
