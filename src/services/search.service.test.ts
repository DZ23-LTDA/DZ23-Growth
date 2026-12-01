import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

const apiGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { ...actual.api, get: apiGet } };
});

import {
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_MIN_LENGTH,
  describeSearchError,
  searchRecords,
} from "./search.service";

describe("search.service (F1-G2)", () => {
  beforeEach(() => {
    apiGet.mockReset();
  });

  it("chama GET /api/search com o termo, a empresa aberta e o sinal de cancelamento", async () => {
    apiGet.mockResolvedValue({ data: { results: [{ type: "customer", id: "c1", title: "João", href: "/dashboard/contatos?registro=c1" }], tookMs: 3 } });
    const controller = new AbortController();

    const response = await searchRecords("  jo  ", { companyId: "empresa-a", signal: controller.signal });

    expect(apiGet).toHaveBeenCalledTimes(1);
    const [path, options] = apiGet.mock.calls[0];
    expect(path).toBe("/api/search");
    expect(options.query).toEqual({ q: "jo", companyId: "empresa-a" });
    expect(options.signal).toBe(controller.signal);
    // 403/5xx da busca não podem trocar a tela inteira por "sem permissão": a paleta mostra o aviso.
    expect(options.skipGlobalErrorHandler).toBe(true);
    expect(response.results).toHaveLength(1);
    expect(response.results[0].title).toBe("João");
  });

  it("envia os tipos pedidos separados por vírgula", async () => {
    apiGet.mockResolvedValue({ data: { results: [], tookMs: 1 } });
    await searchRecords("joao", { companyId: "empresa-a", types: ["customer", "product"] });
    expect(apiGet.mock.calls[0][1].query).toEqual({ q: "joao", companyId: "empresa-a", types: "customer,product" });
  });

  it("não chama o servidor com termo curto ou longo demais", async () => {
    await expect(searchRecords("j", { companyId: "empresa-a" })).rejects.toThrow();
    await expect(searchRecords("x".repeat(SEARCH_QUERY_MAX_LENGTH + 1), { companyId: "empresa-a" })).rejects.toThrow();
    expect(apiGet).not.toHaveBeenCalled();
    expect(SEARCH_QUERY_MIN_LENGTH).toBe(2);
    expect(SEARCH_QUERY_MAX_LENGTH).toBe(80);
  });

  it("resposta sem lista vira lista vazia", async () => {
    apiGet.mockResolvedValue({ data: {} });
    const response = await searchRecords("joao", { companyId: "empresa-a" });
    expect(response.results).toEqual([]);
  });

  it("explica os erros em português, com a próxima ação", () => {
    const outraEmpresa = new ApiError({
      code: "forbidden",
      message: "x",
      httpStatus: 403,
      details: { serverCode: "SEARCH_COMPANY_NOT_IN_SESSION" },
    });
    expect(describeSearchError(outraEmpresa)).toMatch(/empresa aberta/u);
    expect(describeSearchError(new ApiError({ code: "forbidden", message: "x", httpStatus: 403 }))).toMatch(/permissão/u);
    expect(describeSearchError(new ApiError({ code: "server", message: "x", httpStatus: 500 }))).toMatch(/Não foi possível buscar agora/u);
    expect(describeSearchError(new Error("x"))).toMatch(/Não foi possível buscar agora/u);
  });
});
