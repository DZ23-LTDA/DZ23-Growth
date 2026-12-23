import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import {
  applyPriceAdjustment,
  catalogErrorInfo,
  createCatalogItem,
  listCatalogItems,
  previewPriceAdjustment,
  searchFiscalCodes,
  updateCatalogItem,
} from "./api";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

beforeEach(() => {
  http.get.mockReset();
  http.post.mockReset();
  http.patch.mockReset();
});

describe("API do catálogo (F2-B4)", () => {
  it("lista com filtros na query e desembrulha o envelope", async () => {
    http.get.mockResolvedValue({ success: true, data: { items: [], total: 0, page: 2, pageSize: 50 } });
    const result = await listCatalogItems({ type: "servico", q: "inst", active: true, page: 2 });
    expect(http.get).toHaveBeenCalledWith("/api/catalog/items", {
      query: { type: "servico", q: "inst", active: "true", categoryId: undefined, page: 2, pageSize: 50 },
    });
    expect(result).toEqual({ items: [], total: 0, page: 2, pageSize: 50 });
  });

  it("criar leva a chave de idempotência no corpo e devolve item e avisos", async () => {
    http.post.mockResolvedValue({ data: { item: { id: "i1" }, warnings: [{ code: "NCM_MISSING", severity: "warning", message: "a" }] } });
    const result = await createCatalogItem({ type: "produto", name: "A", sku: "A", unit: "UN", salePriceCents: 1 }, "catalogo_chave_1");
    expect(http.post).toHaveBeenCalledWith(
      "/api/catalog/items",
      expect.objectContaining({ name: "A", idempotencyKey: "catalogo_chave_1" }),
      { idempotencyKey: "catalogo_chave_1" },
    );
    expect(result.warnings[0]?.code).toBe("NCM_MISSING");
  });

  it("editar usa PATCH no item", async () => {
    http.patch.mockResolvedValue({ data: { item: { id: "i1" }, warnings: [] } });
    await updateCatalogItem("i1", { name: "B" });
    expect(http.patch).toHaveBeenCalledWith("/api/catalog/items/i1", { name: "B" }, { skipGlobalErrorHandler: true });
  });

  it("prévia e aplicação do reajuste seguem o contrato", async () => {
    http.post.mockResolvedValueOnce({ data: { previewToken: "t", rows: [], count: 0, expiresAt: "x" } });
    await previewPriceAdjustment({ filter: { type: "produto" }, mode: "percentual", value: 1000, rounding: "final_90" });
    expect(http.post).toHaveBeenLastCalledWith("/api/catalog/price-adjustments/preview", {
      filter: { type: "produto" }, mode: "percentual", value: 1000, rounding: "final_90",
    });
    http.post.mockResolvedValueOnce({ data: { updated: 3 } });
    await expect(applyPriceAdjustment("t", "reajuste_1234")).resolves.toEqual({ updated: 3 });
    expect(http.post).toHaveBeenLastCalledWith(
      "/api/catalog/price-adjustments",
      { previewToken: "t", idempotencyKey: "reajuste_1234" },
      { idempotencyKey: "reajuste_1234" },
    );
  });

  it("busca código fiscal por texto", async () => {
    http.get.mockResolvedValue({ data: { items: [{ code: "10063021", description: "Arroz" }] } });
    await expect(searchFiscalCodes("ncm", "arroz")).resolves.toEqual([{ code: "10063021", description: "Arroz" }]);
    expect(http.get).toHaveBeenCalledWith("/api/lookups/fiscal-codes", { query: { type: "ncm", q: "arroz" } });
  });
});

describe("catalogErrorInfo", () => {
  it("422 com issues vira erro por campo", () => {
    const error = new ApiError({
      code: "validation", httpStatus: 422, message: "Há campos para corrigir",
      details: { serverCode: "CATALOG_ITEM_INVALID", issues: [{ code: "GTIN_INVALID", severity: "error", field: "gtin", message: "GTIN errado" }] },
    });
    expect(catalogErrorInfo(error)).toEqual({ serverCode: "CATALOG_ITEM_INVALID", message: "Há campos para corrigir", fieldErrors: { gtin: "GTIN errado" } });
  });

  it("código fiscal fora da tabela aponta o campo", () => {
    const error = new ApiError({
      code: "validation", httpStatus: 422, message: "O NCM 9999.99.99 não está na tabela oficial.",
      details: { serverCode: "FISCAL_CODE_UNKNOWN", fields: [{ field: "fiscal.ncm", code: "99999999", reason: "not_found" }] },
    });
    expect(catalogErrorInfo(error).fieldErrors).toEqual({ "fiscal.ncm": "O NCM 9999.99.99 não está na tabela oficial." });
  });

  it("SKU repetido aponta o campo do SKU (item ou variação)", () => {
    const error = new ApiError({
      code: "conflict", httpStatus: 409, message: "Este código (SKU) já está em uso",
      details: { serverCode: "SKU_DUPLICATE", field: "variants.1.sku" },
    });
    expect(catalogErrorInfo(error).fieldErrors).toEqual({ "variants.1.sku": "Este código (SKU) já está em uso" });
  });

  it("F2-FIX15: variação em uso aponta a lista de variações, com a mensagem do servidor", () => {
    const message = "Esta variação já foi usada (venda, orçamento, contrato, PDV, compra, tabela de preço, kit ou estoque). Inative a variação em vez de excluir.";
    const error = new ApiError({ code: "conflict", httpStatus: 409, message, details: { serverCode: "VARIANT_IN_USE" } });
    expect(catalogErrorInfo(error)).toEqual({ serverCode: "VARIANT_IN_USE", message, fieldErrors: { variants: message } });
  });

  it("F2-FIX15: variação em uso sem mensagem do servidor usa o texto amigável", () => {
    const error = new ApiError({ code: "conflict", httpStatus: 409, message: "", details: { serverCode: "VARIANT_IN_USE" } });
    expect(catalogErrorInfo(error).fieldErrors.variants).toMatch(/Inative a variação em vez de excluir/u);
    expect(catalogErrorInfo(error).message).toMatch(/Inative a variação em vez de excluir/u);
  });

  it("erro sem detalhe fica só com a mensagem", () => {
    expect(catalogErrorInfo(new Error("falhou"))).toEqual({ serverCode: undefined, message: "falhou", fieldErrors: {} });
  });
});
