import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { apiError, ok } from "@/test/parties";

import type { ReportQuery } from "./api";
import {
  archiveDefinition, archiveView, builderErrorMessage, createDefinition, createView, getDefinition,
  libraryViewFilters, listDatasets, listDefinitions, listViews, previewDefinition, previewDefinitionShare, previewViewShare, runDefinition,
  runView, serverCodeOf, shareDefinition, shareView, updateDefinition, updateView,
} from "./api-builder";
import {
  DATASET_VENDAS_ITENS, DEFINICAO_PADRAO, builderResult, definitionView, savedView,
} from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

beforeEach(() => Object.values(http).forEach((fn) => fn.mockReset()));

const KEY = "chave-de-envio-0123456789";

describe("api-builder — o que a tela pede ao servidor (rotas da D1)", () => {
  it("lista os conjuntos do servidor e recusa resposta fora do formato (nunca um conjunto inventado)", async () => {
    http.get.mockResolvedValueOnce(ok({ items: [DATASET_VENDAS_ITENS] }));
    expect(await listDatasets()).toEqual([DATASET_VENDAS_ITENS]);
    expect(http.get).toHaveBeenCalledWith("/api/reports/datasets", expect.objectContaining({ skipGlobalErrorHandler: true }));

    http.get.mockResolvedValueOnce(ok({ items: [{ key: "x" }] }));
    await expect(listDatasets()).rejects.toMatchObject({ code: "parse" });
  });

  it("cria a definição com a chave de idempotência e o corpo exato; devolve `replayed`", async () => {
    http.post.mockResolvedValueOnce(ok({ definition: definitionView(), replayed: true }));
    const result = await createDefinition({ name: "Vendas por produto SINTETICO", description: null, definition: DEFINICAO_PADRAO, idempotencyKey: KEY });
    expect(result.replayed).toBe(true);
    expect(http.post).toHaveBeenCalledWith("/api/reports/definitions", { name: "Vendas por produto SINTETICO", description: null, definition: DEFINICAO_PADRAO, idempotencyKey: KEY }, expect.anything());
  });

  it("pré-visualiza sem salvar: o corpo leva só a definição e a página", async () => {
    http.post.mockResolvedValueOnce(ok({ report: builderResult() }));
    const report = await previewDefinition(DEFINICAO_PADRAO, 2);
    expect(report.totals.faturamento_liquido).toBe(62000);
    expect(http.post).toHaveBeenCalledWith("/api/reports/definitions/preview", { definition: DEFINICAO_PADRAO, page: 2, pageSize: 50 }, expect.anything());
  });

  it("lista, abre, altera (com a versão que a pessoa viu) e arquiva", async () => {
    http.get.mockResolvedValueOnce(ok({ items: [definitionView()], capabilities: { create: true, saveView: true } }));
    expect((await listDefinitions()).items).toHaveLength(1);
    http.get.mockResolvedValueOnce(ok({ definition: definitionView() }));
    await getDefinition("d1d1d1d1-1111-4111-8111-111111111111");
    expect(http.get).toHaveBeenLastCalledWith("/api/reports/definitions/d1d1d1d1-1111-4111-8111-111111111111", expect.anything());

    http.patch.mockResolvedValueOnce(ok({ definition: definitionView({ version: 2 }) }));
    const changed = await updateDefinition("d1d1d1d1-1111-4111-8111-111111111111", { expectedVersion: 1, name: "Novo nome SINTETICO" });
    expect(changed.version).toBe(2);
    expect(http.patch).toHaveBeenCalledWith("/api/reports/definitions/d1d1d1d1-1111-4111-8111-111111111111", { expectedVersion: 1, name: "Novo nome SINTETICO" }, expect.anything());

    http.delete.mockResolvedValueOnce(ok({ definition: definitionView({ archivedAt: "2026-12-22T10:00:00.000Z" }), replayed: false }));
    await archiveDefinition("d1d1d1d1-1111-4111-8111-111111111111");
    expect(http.delete).toHaveBeenCalledWith("/api/reports/definitions/d1d1d1d1-1111-4111-8111-111111111111", expect.anything());
  });

  it("executa a definição pedindo a página; o relatório que volta passa pela conferência de formato", async () => {
    http.get.mockResolvedValueOnce(ok({ definition: definitionView(), report: builderResult() }));
    const run = await runDefinition("d1d1d1d1-1111-4111-8111-111111111111", 3);
    expect(run.report.rows).toHaveLength(2);
    expect(http.get).toHaveBeenCalledWith("/api/reports/definitions/d1d1d1d1-1111-4111-8111-111111111111/run", expect.objectContaining({ query: { page: "3", pageSize: "50" } }));

    http.get.mockResolvedValueOnce(ok({ definition: definitionView(), report: { title: "sem o resto" } }));
    await expect(runDefinition("d1d1d1d1-1111-4111-8111-111111111111", 1)).rejects.toMatchObject({ code: "parse" });
  });

  it("compartilhar tem dois passos: a prévia e a confirmação com o `previewHash` que a prévia devolveu", async () => {
    http.post.mockResolvedValueOnce(ok({ preview: { definitionId: "d1", name: "X", audience: "empresa", notice: "n" }, previewHash: "a".repeat(64) }));
    const prior = await previewDefinitionShare("d1d1d1d1-1111-4111-8111-111111111111");
    expect(prior.previewHash).toBe("a".repeat(64));
    expect(http.post).toHaveBeenLastCalledWith("/api/reports/definitions/d1d1d1d1-1111-4111-8111-111111111111/share/preview", undefined, expect.anything());

    http.post.mockResolvedValueOnce(ok({ definition: definitionView({ visibility: "empresa" }), replayed: false }));
    const shared = await shareDefinition("d1d1d1d1-1111-4111-8111-111111111111", prior.previewHash);
    expect(shared.visibility).toBe("empresa");
    expect(http.post).toHaveBeenLastCalledWith("/api/reports/definitions/d1d1d1d1-1111-4111-8111-111111111111/share", { previewHash: "a".repeat(64) }, expect.anything());
  });

  it("visões: criar leva alvo, filtros, comparação e chave; abrir, editar, arquivar e compartilhar usam as rotas das visões", async () => {
    http.post.mockResolvedValueOnce(ok({ view: savedView(), replayed: false }));
    await createView({ name: "Vendas do mês SINTETICO", target: { kind: "biblioteca", reportKey: "vendas" }, filters: { preset: "mes_atual" }, comparison: "nenhuma", idempotencyKey: KEY });
    expect(http.post).toHaveBeenCalledWith("/api/reports/views", { name: "Vendas do mês SINTETICO", target: { kind: "biblioteca", reportKey: "vendas" }, filters: { preset: "mes_atual" }, comparison: "nenhuma", idempotencyKey: KEY }, expect.anything());

    http.get.mockResolvedValueOnce(ok({ items: [savedView()], capabilities: { create: true, saveView: true } }));
    expect((await listViews()).items).toHaveLength(1);

    http.get.mockResolvedValueOnce(ok({ view: savedView(), report: builderResult() }));
    await runView("a1a1a1a1-1111-4111-8111-111111111111", 1);
    expect(http.get).toHaveBeenLastCalledWith("/api/reports/views/a1a1a1a1-1111-4111-8111-111111111111/run", expect.objectContaining({ query: { page: "1", pageSize: "50" } }));

    http.patch.mockResolvedValueOnce(ok({ view: savedView({ version: 2 }) }));
    await updateView("a1a1a1a1-1111-4111-8111-111111111111", { expectedVersion: 1, name: "Outro nome SINTETICO" });
    expect(http.patch).toHaveBeenCalledWith("/api/reports/views/a1a1a1a1-1111-4111-8111-111111111111", { expectedVersion: 1, name: "Outro nome SINTETICO" }, expect.anything());

    http.delete.mockResolvedValueOnce(ok({ view: savedView({ archivedAt: "2026-12-22T10:00:00.000Z" }), replayed: false }));
    await archiveView("a1a1a1a1-1111-4111-8111-111111111111");

    http.post.mockResolvedValueOnce(ok({ preview: { viewId: "a1", name: "X", audience: "empresa", notice: "n" }, previewHash: "b".repeat(64) }));
    await previewViewShare("a1a1a1a1-1111-4111-8111-111111111111");
    http.post.mockResolvedValueOnce(ok({ view: savedView({ visibility: "empresa" }), replayed: false }));
    await shareView("a1a1a1a1-1111-4111-8111-111111111111", "b".repeat(64));
    expect(http.post).toHaveBeenLastCalledWith("/api/reports/views/a1a1a1a1-1111-4111-8111-111111111111/share", { previewHash: "b".repeat(64) }, expect.anything());
  });
});

describe("erros do servidor", () => {
  it("o código do servidor vem de `details.serverCode`; a mensagem em português é a do servidor", () => {
    const stale = apiError(409, "REPORT_PREVIEW_STALE", "O item mudou depois da prévia. Abra a prévia de novo, confira e confirme.");
    expect(serverCodeOf(stale)).toBe("REPORT_PREVIEW_STALE");
    expect(builderErrorMessage(stale)).toBe("O item mudou depois da prévia. Abra a prévia de novo, confira e confirme.");
    expect(serverCodeOf(new Error("x"))).toBeUndefined();
  });

  it("sem rede ou sem mensagem: texto fixo com a próxima ação, nunca o texto técnico", () => {
    expect(builderErrorMessage(new ApiError({ code: "network", message: "Failed to fetch" }))).toMatch(/internet/iu);
    expect(builderErrorMessage(new Error("TypeError boom"))).toMatch(/Tente de novo/u);
    expect(builderErrorMessage(new Error("TypeError boom"))).not.toMatch(/boom/u);
  });
});

describe("quem vê o quê: o servidor diz em `capabilities` (JUNCAO-W6)", () => {
  const LISTA = { create: true, saveView: false };
  it.each([["relatórios", listDefinitions, definitionView()], ["visões", listViews, savedView()]] as const)("%s: item e lista trazem o que a pessoa pode, sem a tela refazer a regra", async (_nome, list, item) => {
    const capabilities = { open: false, edit: false, archive: true, share: false };
    http.get.mockResolvedValueOnce(ok({ items: [{ ...item, capabilities }], capabilities: LISTA }));
    expect(await list()).toMatchObject({ items: [{ capabilities }], capabilities: LISTA });
  });

  it.each([["relatórios", listDefinitions, definitionView()], ["visões", listViews, savedView()]] as const)("%s: sem `capabilities` (ou com outra coisa no lugar) é resposta inválida, nunca permissão chutada", async (_nome, list, item) => {
    for (const body of [
      { items: [item] },
      { items: [item], capabilities: { create: "sim", saveView: true } },
      { items: [{ ...item, capabilities: undefined }], capabilities: LISTA },
      { items: [{ ...item, capabilities: { open: true, edit: true, archive: true } }], capabilities: LISTA },
      { items: [{ ...item, capabilities: { edit: true, archive: true, share: true } }], capabilities: LISTA },
      { items: [{ ...item, capabilities: { open: true, edit: 1, archive: true, share: true } }], capabilities: LISTA },
    ]) {
      http.get.mockResolvedValueOnce(ok(body));
      await expect(list()).rejects.toMatchObject({ code: "parse" });
    }
  });
});
describe("403 do servidor: mensagem clara com a próxima ação", () => {
  it("papel da empresa sem gravação (AUTH_PERMISSION_DENIED), sem texto do servidor ou com texto técnico: fala do papel e diz a quem pedir", () => {
    const text = builderErrorMessage(apiError(403, "AUTH_PERMISSION_DENIED", ""));
    expect(text).toMatch(/papel/iu);
    expect(text).toMatch(/quem administra/iu);
    expect(builderErrorMessage(apiError(403, "AUTH_PERMISSION_DENIED", "Permission denied"))).toBe(text);
  });

  it("'só os seus' (ACCESS_OWN_ONLY) e qualquer outro 403 sem mensagem têm texto próprio; com mensagem em português do servidor, vale a dele", () => {
    expect(builderErrorMessage(apiError(403, "ACCESS_OWN_ONLY", ""))).toMatch(/seus próprios/iu);
    expect(builderErrorMessage(apiError(403, "ACCESS_DENIED", ""))).toMatch(/permissão/iu);
    expect(builderErrorMessage(apiError(403, "REPORT_DATASET_DENIED", "Seu perfil não vê as vendas. Peça acesso."))).toBe("Seu perfil não vê as vendas. Peça acesso.");
  });
});
describe("filtros da visão da biblioteca", () => {
  const query = (overrides: Partial<ReportQuery> = {}): ReportQuery => ({ preset: "mes_atual", from: "", to: "", comparison: "nenhuma", page: 1, pageSize: 50, filters: { canal: "todos", agruparPor: "canal" }, ...overrides });

  it("guarda o período do preset e os filtros do relatório; sem página nem comparação", () => {
    expect(libraryViewFilters(query())).toEqual({ preset: "mes_atual", canal: "todos", agruparPor: "canal" });
  });

  it("personalizado leva as duas datas; filtro vazio não vai", () => {
    expect(libraryViewFilters(query({ preset: "personalizado", from: "2026-12-01", to: "2026-12-15", filters: { data: "" } }))).toEqual({ preset: "personalizado", from: "2026-12-01", to: "2026-12-15" });
  });
});
