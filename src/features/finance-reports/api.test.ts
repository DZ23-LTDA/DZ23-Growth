import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, apiMock, ok } from "@/test/parties";

import {
  createDreLayout, deleteDreLayout, duplicateDreLayout, getCashFlow, getDre, listDreLayouts, reportsErrorInfo, updateDreLayout,
} from "./api";
import { CAIXA_ID, ITAU_ID, LAYOUT_COPIA, LAYOUT_PADRAO, cashFlow, copyLayout, dre, layout } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocked = apiMock(api);

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
});

describe("fluxo de caixa", () => {
  it("manda período, visão e contas (ids separados por vírgula) e devolve o relatório", async () => {
    mocked.get.mockResolvedValue(ok(cashFlow()));
    const report = await getCashFlow({ from: "2026-10", to: "2027-03", granularity: "mes", bankAccountIds: [ITAU_ID, CAIXA_ID] });
    expect(mocked.get).toHaveBeenCalledWith("/api/finance/cash-flow", expect.objectContaining({ query: { from: "2026-10", to: "2027-03", granularity: "mes", bankAccountIds: `${ITAU_ID},${CAIXA_ID}` } }));
    expect(report.rows).toHaveLength(3);
    expect(report.ledgerCheck.differenceCents).toBe(0);
  });

  it("sem filtro de contas não manda bankAccountIds", async () => {
    mocked.get.mockResolvedValue(ok(cashFlow()));
    await getCashFlow({ from: "2026-12-01", to: "2026-12-31", granularity: "dia" });
    const query = (mocked.get.mock.calls[0]![1] as { query: Record<string, unknown> }).query;
    expect(query).toEqual({ from: "2026-12-01", to: "2026-12-31", granularity: "dia" });
  });

  it("lote 18 (Codex MÉDIO): resposta sem o corpo do relatório é erro, nunca \"sem dados\"", async () => {
    mocked.get.mockResolvedValue(ok([]));
    await expect(getCashFlow({ from: "2026-12-01", to: "2026-12-31", granularity: "dia" })).rejects.toMatchObject({ code: "server" });
    const { ledgerCheck: _ignored, ...semConferencia } = cashFlow();
    mocked.get.mockResolvedValue(ok(semConferencia));
    await expect(getCashFlow({ from: "2026-12-01", to: "2026-12-31", granularity: "dia" })).rejects.toMatchObject({ code: "server" });
    mocked.get.mockResolvedValue(ok({ ...cashFlow(), rows: "x" }));
    await expect(getCashFlow({ from: "2026-12-01", to: "2026-12-31", granularity: "dia" })).rejects.toMatchObject({ code: "server" });
  });
});

describe("DRE e modelos", () => {
  it("manda a base, o modelo e os centros; lê o relatório de dentro de { report }", async () => {
    mocked.get.mockResolvedValue(ok({ report: dre("caixa") }));
    const report = await getDre({ from: "2026-01", to: "2026-12", basis: "caixa", layoutId: LAYOUT_COPIA, costCenterIds: ["c1", "c2"] });
    expect(mocked.get).toHaveBeenCalledWith("/api/finance/dre", expect.objectContaining({ query: { from: "2026-01", to: "2026-12", basis: "caixa", layoutId: LAYOUT_COPIA, costCenterIds: "c1,c2" } }));
    expect(report.basis).toBe("caixa");
  });

  it("lista, cria, altera, duplica e apaga modelos pelas rotas certas, com chave de idempotência nas criações", async () => {
    mocked.get.mockResolvedValue(ok({ items: [layout(), copyLayout()] }));
    expect((await listDreLayouts()).map((l) => l.name)).toEqual(["DRE padrão", "DRE da loja"]);

    mocked.post.mockResolvedValue(ok({ layout: copyLayout() }));
    await createDreLayout({ name: "Novo", lines: [] }, "chave-1");
    expect(mocked.post).toHaveBeenCalledWith("/api/finance/dre-layouts", { idempotencyKey: "chave-1", name: "Novo", lines: [] }, expect.anything());
    await duplicateDreLayout(LAYOUT_PADRAO, "Cópia de DRE padrão", "chave-2");
    expect(mocked.post).toHaveBeenLastCalledWith(`/api/finance/dre-layouts/${LAYOUT_PADRAO}/duplicate`, { idempotencyKey: "chave-2", name: "Cópia de DRE padrão" }, expect.anything());

    mocked.patch.mockResolvedValue(ok({ layout: copyLayout() }));
    await updateDreLayout(LAYOUT_COPIA, { isDefault: true });
    expect(mocked.patch).toHaveBeenCalledWith(`/api/finance/dre-layouts/${LAYOUT_COPIA}`, { isDefault: true }, expect.anything());

    mocked.delete.mockResolvedValue(ok({ deleted: true }));
    await deleteDreLayout(LAYOUT_COPIA);
    expect(mocked.delete).toHaveBeenCalledWith(`/api/finance/dre-layouts/${LAYOUT_COPIA}`, expect.anything());
  });
});

describe("reportsErrorInfo", () => {
  it("guarda a mensagem do servidor e o código", () => {
    const info = reportsErrorInfo(apiError(422, "CASH_FLOW_RANGE_TOO_LARGE", "O fluxo diário mostra até 400 dias. Escolha um período menor."));
    expect(info.message).toBe("O fluxo diário mostra até 400 dias. Escolha um período menor.");
    expect(info.serverCode).toBe("CASH_FLOW_RANGE_TOO_LARGE");
  });
  it("modelo inválido traz as linhas apontadas, cada uma com a explicação", () => {
    const info = reportsErrorInfo(apiError(422, "DRE_LAYOUT_INVALID", "O modelo de DRE tem erro: veja as linhas apontadas.", { errors: [{ key: "resultado", code: "FORMULA_CYCLE" }] }));
    expect(info.message).toBe("O modelo de DRE tem erro: veja as linhas apontadas.");
    expect(info.problems).toEqual([expect.objectContaining({ key: "resultado", code: "FORMULA_CYCLE", message: expect.stringMatching(/circular/i) })]);
  });
  it("erro que não é do servidor vira texto curto e genérico", () => {
    expect(reportsErrorInfo(new Error("boom")).message).toMatch(/não foi possível/i);
  });
});
