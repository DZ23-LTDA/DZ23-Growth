import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import {
  crmErrorInfo,
  createOpportunity,
  groupByStage,
  listOpportunities,
  listPipelines,
  loseOpportunity,
  moveOpportunity,
  normalizeQuantity,
  placeOptimistically,
  quoteOpportunity,
  reorderStages,
  updateOpportunity,
  weightedCents,
  winOpportunity,
  type CrmOpportunity,
  type CrmPipeline,
} from "./api";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
});

const PIPELINE: CrmPipeline = {
  id: "p1",
  name: "Funil de vendas",
  isDefault: true,
  position: 0,
  createdAt: "",
  updatedAt: "",
  stages: [
    { id: "s-novo", pipelineId: "p1", name: "Novo lead", position: 0, probabilityBp: 1000, kind: "aberta", createdAt: "", updatedAt: "" },
    { id: "s-prop", pipelineId: "p1", name: "Proposta", position: 1, probabilityBp: 6000, kind: "aberta", createdAt: "", updatedAt: "" },
    { id: "s-ganho", pipelineId: "p1", name: "Fechado ganho", position: 2, probabilityBp: 10000, kind: "ganha", createdAt: "", updatedAt: "" },
  ],
};

function opp(id: string, stageId: string, position: number, valueCents: number): CrmOpportunity {
  return { id, pipelineId: "p1", stageId, title: id, valueCents, ownerId: "u1", status: "aberta", position, isDemo: false, createdAt: "", updatedAt: "" };
}

describe("API do funil (F2-G10 sobre a C7)", () => {
  it("lista os funis e desembrulha o envelope", async () => {
    http.get.mockResolvedValue({ success: true, data: { items: [PIPELINE] } });
    expect(await listPipelines()).toEqual([PIPELINE]);
    expect(http.get).toHaveBeenCalledWith("/api/crm/pipelines", { skipGlobalErrorHandler: true });
  });

  it("lista oportunidades do funil com busca e o máximo da página", async () => {
    http.get.mockResolvedValue({ data: { items: [opp("o1", "s-novo", 0, 100)], total: 1, page: 1, pageSize: 500 } });
    const result = await listOpportunities({ pipelineId: "p1", q: "  arroz ", salespersonId: "" });
    expect(result.total).toBe(1);
    expect(http.get).toHaveBeenCalledWith("/api/crm/opportunities", {
      query: { pipelineId: "p1", q: "arroz", pageSize: 500 },
      skipGlobalErrorHandler: true,
    });
  });

  it("criar oportunidade leva a chave de idempotência no corpo e no cabeçalho", async () => {
    http.post.mockResolvedValue({ data: opp("o1", "s-novo", 0, 0) });
    await createOpportunity({ title: "Cesta de Natal", valueCents: 150000 }, "oportunidade_chave1");
    expect(http.post).toHaveBeenCalledWith(
      "/api/crm/opportunities",
      { title: "Cesta de Natal", valueCents: 150000, idempotencyKey: "oportunidade_chave1" },
      { idempotencyKey: "oportunidade_chave1", skipGlobalErrorHandler: true },
    );
  });

  it("altera por PATCH (null limpa o cliente)", async () => {
    http.patch.mockResolvedValue({ data: opp("o1", "s-novo", 0, 0) });
    await updateOpportunity("o1", { partyId: null, title: "Novo título" });
    expect(http.patch).toHaveBeenCalledWith("/api/crm/opportunities/o1", { partyId: null, title: "Novo título" }, { skipGlobalErrorHandler: true });
  });

  it("move, ganha e perde pelas rotas da C7 (perda com motivo)", async () => {
    http.post.mockResolvedValue({ data: opp("o1", "s-prop", 0, 0) });
    await moveOpportunity("o1", { stageId: "s-prop", position: 0 });
    expect(http.post).toHaveBeenLastCalledWith("/api/crm/opportunities/o1/move", { stageId: "s-prop", position: 0 }, { skipGlobalErrorHandler: true });
    await winOpportunity("o1");
    expect(http.post).toHaveBeenLastCalledWith("/api/crm/opportunities/o1/win", {}, { skipGlobalErrorHandler: true });
    await loseOpportunity("o1", "  Preço acima do concorrente ");
    expect(http.post).toHaveBeenLastCalledWith("/api/crm/opportunities/o1/lose", { reason: "Preço acima do concorrente" }, { skipGlobalErrorHandler: true });
  });

  it("gerar orçamento manda itens e a chave; devolve o orçamento criado", async () => {
    http.post.mockResolvedValue({ data: { opportunity: opp("o1", "s-prop", 0, 0), quote: { id: "q1", number: 12 } } });
    const result = await quoteOpportunity("o1", { idempotencyKey: "orcamento_chave1", items: [{ itemId: "i1", quantity: "2" }] });
    expect(result.quote).toEqual({ id: "q1", number: 12 });
    expect(http.post).toHaveBeenCalledWith(
      "/api/crm/opportunities/o1/quote",
      { idempotencyKey: "orcamento_chave1", items: [{ itemId: "i1", quantity: "2" }] },
      { idempotencyKey: "orcamento_chave1", skipGlobalErrorHandler: true },
    );
  });

  it("reordena etapas mandando todas as posições", async () => {
    http.post.mockResolvedValue({ data: PIPELINE });
    await reorderStages("p1", ["s-prop", "s-novo", "s-ganho"]);
    expect(http.post).toHaveBeenCalledWith("/api/crm/pipelines/p1/reorder-stages", { positions: ["s-prop", "s-novo", "s-ganho"] }, { skipGlobalErrorHandler: true });
  });
});

describe("regras puras do quadro", () => {
  it("agrupa por etapa na ordem, soma valor e valor ponderado pela probabilidade", () => {
    const columns = groupByStage(PIPELINE, [opp("b", "s-novo", 1, 1000), opp("a", "s-novo", 0, 2500), opp("c", "s-prop", 0, 10001)]);
    expect(columns.map((column) => column.stage.id)).toEqual(["s-novo", "s-prop", "s-ganho"]);
    expect(columns[0].items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(columns[0].totalCents).toBe(3500);
    expect(columns[0].weightedCents).toBe(350);
    // 10001 × 60 % = 6000,6 → 6001 (meio centavo para cima, como o servidor).
    expect(columns[1].weightedCents).toBe(6001);
    expect(columns[2].items).toEqual([]);
  });

  it("ponderado arredonda meio centavo para cima", () => {
    expect(weightedCents(5, 1000)).toBe(1);
    expect(weightedCents(4, 1000)).toBe(0);
  });

  it("posiciona na hora (antes da resposta) e renumera as duas etapas", () => {
    const before = [opp("a", "s-novo", 0, 1), opp("b", "s-novo", 1, 1), opp("c", "s-prop", 0, 1)];
    const after = placeOptimistically(before, "a", "s-prop", 1);
    const byId = Object.fromEntries(after.map((item) => [item.id, item]));
    expect(byId.a).toMatchObject({ stageId: "s-prop", position: 1 });
    expect(byId.b).toMatchObject({ stageId: "s-novo", position: 0 });
    expect(byId.c).toMatchObject({ stageId: "s-prop", position: 0 });
  });

  it("quantidade aceita vírgula e recusa zero ou texto", () => {
    expect(normalizeQuantity("2,5")).toBe("2.5");
    expect(normalizeQuantity(" 3 ")).toBe("3");
    expect(normalizeQuantity("0")).toBeNull();
    expect(normalizeQuantity("abc")).toBeNull();
    expect(normalizeQuantity("1,23456")).toBeNull();
  });
});

describe("crmErrorInfo", () => {
  it("motivo da perda vai para o campo motivo", () => {
    const error = new ApiError({ code: "validation", httpStatus: 422, message: "Informe o motivo", details: { serverCode: "OPPORTUNITY_LOST_REASON_REQUIRED" } });
    expect(crmErrorInfo(error)).toMatchObject({ field: "reason", serverCode: "OPPORTUNITY_LOST_REASON_REQUIRED" });
  });

  it("oportunidade de colega explica o 'só os seus'", () => {
    const error = new ApiError({ code: "forbidden", httpStatus: 403, message: "x", details: { serverCode: "ACCESS_OWN_ONLY" } });
    expect(crmErrorInfo(error).message).toBe("Esta oportunidade é de outro vendedor. Você só pode mexer nas suas.");
  });

  it("cliente ausente no orçamento manda vincular o cliente", () => {
    const error = new ApiError({ code: "validation", httpStatus: 422, message: "Vincule", details: { serverCode: "OPPORTUNITY_PARTY_REQUIRED" } });
    expect(crmErrorInfo(error)).toMatchObject({ field: "partyId", message: "Vincule um cliente à oportunidade antes de gerar o orçamento." });
  });

  it("sem conexão vira mensagem de rede", () => {
    const error = new ApiError({ code: "network", message: "fetch failed" });
    expect(crmErrorInfo(error).message).toBe("Sem conexão com o servidor. Confira a internet e tente de novo.");
  });
});
