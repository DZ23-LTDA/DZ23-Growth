import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { get: mocks.get, post: mocks.post, patch: mocks.patch } }));

import {
  activateContract,
  createContract,
  createSalesDocument,
  getSalesSettings,
  getUnitPrice,
  listContracts,
  listPriceLists,
  listSalesDocuments,
  listSalespeople,
  salesErrorInfo,
  searchCustomers,
  setQuoteStatus,
} from "./api";

/** A própria tela explica a recusa: o aviso geral do canto não aparece junto (J2-D12). */
const OWN_NOTICE = { skipGlobalErrorHandler: true };

beforeEach(() => vi.clearAllMocks());

describe("API de vendas no navegador (F2-G3)", () => {
  it("F2-J1: resposta sem lista (envelope vazio ou array cru) vira lista vazia, sem quebrar a tela", async () => {
    for (const data of [[], {}, null]) {
      mocks.get.mockResolvedValue({ success: true, data });
      expect(await listSalesDocuments({ kind: "venda", page: 1, pageSize: 20 })).toEqual({ items: [], total: 0, page: 1, pageSize: 20 });
      expect(await listContracts()).toEqual([]);
      expect(await listPriceLists()).toEqual([]);
      expect(await listSalespeople()).toEqual([]);
      expect(await searchCustomers("ana")).toEqual([]);
    }
  });


  it("cria documento com a chave no corpo e no cabeçalho e desembrulha o envelope", async () => {
    mocks.post.mockResolvedValue({ success: true, data: { id: "doc-1" } });
    const doc = await createSalesDocument({ kind: "venda", partyId: "p", items: [{ itemId: "i", quantity: "1", unitPriceCents: 100 }] }, "venda_123456");
    expect(mocks.post).toHaveBeenCalledWith(
      "/api/sales/documents",
      expect.objectContaining({ kind: "venda", idempotencyKey: "venda_123456" }),
      { idempotencyKey: "venda_123456" },
    );
    expect(doc).toEqual({ id: "doc-1" });
  });

  it("muda a situação do orçamento, cria e ativa contrato", async () => {
    mocks.post.mockResolvedValue({ data: { id: "x" } });
    await setQuoteStatus("doc 1", "enviado", "v1");
    expect(mocks.post).toHaveBeenCalledWith("/api/sales/documents/doc%201/status", { status: "enviado", version: "v1" }, OWN_NOTICE);
    await createContract({ partyId: "p", items: [], billing: { frequency: "mensal", startDate: "2027-01-01" } }, "contrato_123456");
    expect(mocks.post).toHaveBeenCalledWith("/api/sales/contracts", expect.objectContaining({ idempotencyKey: "contrato_123456" }), { idempotencyKey: "contrato_123456" });
    await activateContract("c1", "2027-01-01T12:00:00.000001Z");
    expect(mocks.post).toHaveBeenCalledWith("/api/sales/contracts/c1/activate", { version: "2027-01-01T12:00:00.000001Z" }, OWN_NOTICE);
  });

  it("preço unitário e clientes pela API real (sem parâmetro vazio)", async () => {
    mocks.get.mockResolvedValueOnce({ data: { unitPriceCents: 990, source: "item" } });
    expect(await getUnitPrice({ itemId: "i", partyId: "p", priceListId: "" })).toEqual({ unitPriceCents: 990, source: "item" });
    expect(mocks.get).toHaveBeenCalledWith("/api/pricing/unit-price", { query: { itemId: "i", variantId: undefined, partyId: "p", priceListId: undefined, on: undefined } });
    mocks.get.mockResolvedValueOnce({ data: { items: [{ id: "p", name: "Ana" }], total: 1 } });
    expect(await searchCustomers("Ana")).toEqual([{ id: "p", name: "Ana" }]);
    expect(mocks.get).toHaveBeenLastCalledWith("/api/parties", { query: { role: "customer", q: "Ana", active: "true", pageSize: 20 } });
  });

  it("configurações sem permissão (403) caem no padrão em vez de travar o formulário", async () => {
    mocks.get.mockRejectedValueOnce(new ApiError({ code: "forbidden", httpStatus: 403, message: "x" }));
    expect(await getSalesSettings()).toMatchObject({ maxDiscountBp: 10000, defaultValidityDays: 30, known: false });
    mocks.get.mockResolvedValueOnce({ data: { rules: { maxDiscountBp: 500, defaultValidityDays: 10 } } });
    expect(await getSalesSettings()).toEqual({ maxDiscountBp: 500, defaultValidityDays: 10, known: true });
    expect(mocks.get).toHaveBeenLastCalledWith("/api/sales/rules");
  });

  it("lê o erro: código do servidor, detalhes de crédito e campos de parcelas", () => {
    const credit = salesErrorInfo(new ApiError({ code: "conflict", httpStatus: 409, message: "Passa do limite.", details: { serverCode: "CREDIT_LIMIT_EXCEEDED", openCents: 100, limitCents: 200, reason: "limite_excedido" } }));
    expect(credit).toMatchObject({ serverCode: "CREDIT_LIMIT_EXCEEDED", credit: { openCents: 100, limitCents: 200, blocked: false } });
    const installments = salesErrorInfo(new ApiError({ code: "validation", httpStatus: 422, message: "Parcelas inválidas.", details: { serverCode: "SALES_INSTALLMENTS_INVALID" } }));
    expect(installments.fieldErrors).toEqual({ installments: "Parcelas inválidas." });
    const refs = salesErrorInfo(new ApiError({ code: "validation", httpStatus: 422, message: "A categoria não existe.", details: { serverCode: "SALES_FINANCE_REF_UNKNOWN", fields: ["financeCategoryId"] } }));
    expect(refs.fieldErrors).toEqual({ financeCategoryId: "A categoria não existe." });
    const locked = salesErrorInfo(new ApiError({ code: "conflict", httpStatus: 409, message: "Travado.", details: { serverCode: "SALE_LOCKED" } }));
    expect(locked.nextAction).toBe("Este documento já foi confirmado. Atualize a tela; para mudar valores, cancele e faça outro.");
  });

  it("F2-FIX16: mesma chave de envio com outros dados (422 IDEMPOTENCY_KEY_REUSED) pede para recarregar e salvar de novo", () => {
    const reused = salesErrorInfo(new ApiError({ code: "validation", httpStatus: 422, message: "Esta chave de envio já foi usada com outros dados.", details: { serverCode: "IDEMPOTENCY_KEY_REUSED" } }));
    expect(reused).toMatchObject({ serverCode: "IDEMPOTENCY_KEY_REUSED", httpStatus: 422, nextAction: "Recarregue a tela e salve de novo." });
  });
});
