import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import {
  bpToPercentText,
  changedNextNumbers,
  commissionPreview,
  createCommissionRule,
  createPriceList,
  getSalesSettings,
  listCommissionRules,
  listPriceLists,
  parsePercentToBp,
  pricingErrorInfo,
  replacePriceListItems,
  updateSalesSettings,
  updateSalesperson,
} from "./api";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
});

describe("API de preços, vendedores, comissões e configurações (F2-G4 sobre a C3)", () => {
  it("lista tabelas de preço e desembrulha o envelope", async () => {
    http.get.mockResolvedValue({ success: true, data: { items: [{ id: "l1", name: "Atacado" }] } });
    expect(await listPriceLists()).toEqual([{ id: "l1", name: "Atacado" }]);
    expect(http.get).toHaveBeenCalledWith("/api/price-lists");
  });

  it("criar tabela leva a chave de idempotência no corpo e no cabeçalho", async () => {
    http.post.mockResolvedValue({ data: { priceList: { id: "l1" } } });
    await createPriceList({ name: "Atacado", kind: "percentual", adjustmentBp: -1000, appliesTo: "todos", active: true }, "tabela_chave_1");
    expect(http.post).toHaveBeenCalledWith(
      "/api/price-lists",
      { name: "Atacado", kind: "percentual", adjustmentBp: -1000, appliesTo: "todos", active: true, idempotencyKey: "tabela_chave_1" },
      { idempotencyKey: "tabela_chave_1" },
    );
  });

  it("troca os itens da tabela em lote pelo PUT", async () => {
    http.put.mockResolvedValue({ data: { priceList: { id: "l1", items: [] } } });
    await replacePriceListItems("l1", [{ itemId: "i1", priceCents: 1990 }], "v1");
    expect(http.put).toHaveBeenCalledWith("/api/price-lists/l1/items", { items: [{ itemId: "i1", priceCents: 1990 }], version: "v1" }, { skipGlobalErrorHandler: true });
  });

  it("altera vendedor por PATCH (null desvincula o membro)", async () => {
    http.patch.mockResolvedValue({ data: { salesperson: { id: "s1" } } });
    await updateSalesperson("s1", { userId: null });
    expect(http.patch).toHaveBeenCalledWith("/api/salespeople/s1", { userId: null });
  });

  it("regras de comissão e configurações vêm das rotas da C3", async () => {
    http.get.mockResolvedValueOnce({ data: { items: [] } });
    await listCommissionRules();
    expect(http.get).toHaveBeenLastCalledWith("/api/commission-rules");
    http.post.mockResolvedValue({ data: { rule: { id: "r1" } } });
    await createCommissionRule({ salespersonId: null, scope: "geral", percentBp: 500, base: "faturamento", active: true }, "regra_chave_1");
    expect(http.post).toHaveBeenCalledWith("/api/commission-rules", expect.objectContaining({ idempotencyKey: "regra_chave_1" }), { idempotencyKey: "regra_chave_1" });
    http.get.mockResolvedValueOnce({ data: { settings: { maxDiscountBp: 1000 } } });
    expect(await getSalesSettings()).toEqual({ maxDiscountBp: 1000 });
    http.put.mockResolvedValue({ data: { settings: { maxDiscountBp: 500 } } });
    await updateSalesSettings({ maxDiscountBp: 500 });
    expect(http.put).toHaveBeenCalledWith("/api/sales/settings", { maxDiscountBp: 500 });
  });
});

describe("percentual em pontos-base", () => {
  it("lê o percentual digitado com vírgula e devolve pontos-base", () => {
    expect(parsePercentToBp("5,25", { min: 0, max: 10_000 })).toEqual({ bp: 525 });
    expect(parsePercentToBp("-10", { min: -9_999, max: 100_000 })).toEqual({ bp: -1000 });
    expect(parsePercentToBp("100", { min: 0, max: 10_000 })).toEqual({ bp: 10_000 });
  });

  it("recusa fora da faixa, mais de 2 casas e texto que não é número", () => {
    expect(parsePercentToBp("100,01", { min: 0, max: 10_000 })).toEqual({ error: "Use de 0 % a 100 %." });
    expect(parsePercentToBp("-100", { min: -9_999, max: 100_000 })).toEqual({ error: "Use de -99,99 % a 1.000 %." });
    expect(parsePercentToBp("1,234", { min: 0, max: 10_000 })).toEqual({ error: "Use no máximo 2 casas decimais." });
    expect(parsePercentToBp("abc", { min: 0, max: 10_000 })).toEqual({ error: "Digite um número (ex.: 5 ou 2,5)." });
    expect(parsePercentToBp("", { min: 0, max: 10_000 })).toEqual({ error: "Digite o percentual." });
  });

  it("mostra pontos-base como percentual brasileiro", () => {
    expect(bpToPercentText(525)).toBe("5,25");
    expect(bpToPercentText(-1000)).toBe("-10");
    expect(bpToPercentText(500)).toBe("5");
  });
});

describe("prévia da comissão", () => {
  it("regra por item: venda de R$ 1.000,00 a 5 % dá R$ 50,00", () => {
    expect(commissionPreview({ scope: "item", percentBp: 500, base: "faturamento" })).toBe(
      "Numa venda de R$ 1.000,00 deste item, a comissão seria R$ 50,00.",
    );
  });

  it("categoria, geral, base recebimento e meio centavo arredondado para cima", () => {
    expect(commissionPreview({ scope: "categoria", percentBp: 250, base: "faturamento" })).toBe(
      "Numa venda de R$ 1.000,00 desta categoria, a comissão seria R$ 25,00.",
    );
    expect(commissionPreview({ scope: "geral", percentBp: 333, base: "recebimento" })).toBe(
      "Numa venda de R$ 1.000,00, a comissão seria R$ 33,30, paga à medida que o cliente pagar.",
    );
  });
});

describe("numeração só avança", () => {
  const atual = { orcamento: 10, pedido: 1, venda: 42, contrato: 3 };

  it("manda só o que mudou e recusa número menor que o atual", () => {
    expect(changedNextNumbers(atual, { orcamento: "10", pedido: "5", venda: "42", contrato: "3" })).toEqual({ changes: { pedido: 5 }, errors: {} });
    expect(changedNextNumbers(atual, { orcamento: "10", pedido: "1", venda: "41", contrato: "abc" })).toEqual({
      changes: {},
      errors: { venda: "A numeração só pode avançar. O próximo número já é 42.", contrato: "Digite um número inteiro maior que zero." },
    });
  });
});

describe("erros da C3", () => {
  it("traduz o código do servidor no campo certo", () => {
    const naoMembro = new ApiError({ code: "validation", httpStatus: 422, message: "Esse usuário não é membro ativo.", details: { serverCode: "SALESPERSON_USER_NOT_MEMBER" } });
    expect(pricingErrorInfo(naoMembro)).toEqual({ serverCode: "SALESPERSON_USER_NOT_MEMBER", message: "Esse usuário não é membro ativo.", field: "userId", notFound: false });
    const volta = new ApiError({ code: "conflict", httpStatus: 409, message: "x", details: { serverCode: "SEQUENCE_CANNOT_GO_BACK" } });
    expect(pricingErrorInfo(volta)).toMatchObject({ field: "nextNumbers", message: "A numeração só pode avançar. Atualize a página para ver o próximo número atual." });
    const sumiu = new ApiError({ code: "not_found", httpStatus: 404, message: "Regra de comissão não encontrada.", details: { serverCode: "COMMISSION_RULE_NOT_FOUND" } });
    expect(pricingErrorInfo(sumiu)).toMatchObject({ notFound: true });
  });
});
