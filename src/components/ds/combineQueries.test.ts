import { QueryClient, QueryClientProvider, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import { combineQueries } from "./combineQueries";

function q(partial: Partial<UseQueryResult<unknown>>): UseQueryResult<unknown> {
  return {
    data: undefined,
    error: null,
    isError: false,
    isPlaceholderData: false,
    status: "pending",
    fetchStatus: "fetching",
    dataUpdatedAt: 0,
    refetch: vi.fn(),
    ...partial,
  } as unknown as UseQueryResult<unknown>;
}

const on = (query: UseQueryResult<unknown>) => ({ query, enabled: true });
const off = (query: UseQueryResult<unknown>) => ({ query, enabled: false });

describe("combineQueries (F1-B7)", () => {
  it("carregando enquanto alguma consulta ligada ainda não chegou", () => {
    const combined = combineQueries([on(q({ data: [1], status: "success", fetchStatus: "idle", dataUpdatedAt: 10 })), on(q({}))]);
    expect(combined.data).toBeUndefined();
  });

  it("ignora consulta desligada pelo `enabled` informado, qualquer que seja o status dela", () => {
    const combined = combineQueries([
      on(q({ data: [1], status: "success", fetchStatus: "idle", dataUpdatedAt: 10 })),
      off(q({ status: "pending", fetchStatus: "idle" })),
      off(q({ data: [], status: "success", fetchStatus: "idle", isPlaceholderData: true })),
      off(q({ isError: true, error: new ApiError({ code: "forbidden", httpStatus: 403, message: "x" }), status: "error", fetchStatus: "idle" })),
    ]);
    expect(combined.data).toEqual([[1]]);
    expect(combined.isError).toBe(false);
  });

  it("sem nenhuma fonte ligada: pronto com lista vazia (nunca 'carregando' para sempre)", () => {
    expect(combineQueries([off(q({}))]).data).toEqual([]);
  });

  it("403 de qualquer consulta ligada vence o erro comum (sem permissão é a explicação certa)", () => {
    const forbidden = new ApiError({ code: "forbidden", httpStatus: 403, message: "x" });
    const server = new ApiError({ code: "server", httpStatus: 500, message: "y" });
    const combined = combineQueries([
      on(q({ isError: true, error: server, status: "error", fetchStatus: "idle" })),
      on(q({ isError: true, error: forbidden, status: "error", fetchStatus: "idle" })),
    ]);
    expect(combined.isError).toBe(true);
    expect(combined.error).toBe(forbidden);
  });

  it("refetch refaz as consultas ligadas; dataUpdatedAt é o da mais antiga", async () => {
    const a = q({ data: [], status: "success", fetchStatus: "idle", dataUpdatedAt: 50 });
    const b = q({ data: [], status: "success", fetchStatus: "idle", dataUpdatedAt: 20 });
    const c = q({ status: "pending", fetchStatus: "idle" });
    const combined = combineQueries([on(a), on(b), off(c)]);
    expect(combined.dataUpdatedAt).toBe(20);
    await combined.refetch();
    expect(a.refetch).toHaveBeenCalled();
    expect(b.refetch).toHaveBeenCalled();
    expect(c.refetch).not.toHaveBeenCalled();
  });
});

describe("combineQueries com o QueryClient real (F1-FIX12, auditoria DeepSeek do FIX9)", () => {
  it("consulta desligada com placeholderData não segura o conjunto em 'carregando'", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const fetchOff = vi.fn(async () => ["nunca"]);
    const { result } = renderHook(() => {
      const ligada = useQuery({ queryKey: ["ligada"], queryFn: async () => ["a"] });
      const desligada = useQuery({ queryKey: ["desligada"], queryFn: fetchOff, enabled: false, placeholderData: [] as string[] });
      return { desligada, combined: combineQueries([{ query: ligada, enabled: true }, { query: desligada, enabled: false }]) };
    }, { wrapper });

    await waitFor(() => expect(result.current.combined.data).toEqual([["a"]]));
    // O estado que enganava a inferência antiga: desligada aparece como sucesso com dado provisório.
    expect(result.current.desligada.status).toBe("success");
    expect(result.current.desligada.isPlaceholderData).toBe(true);
    expect(fetchOff).not.toHaveBeenCalled();
  });
});
