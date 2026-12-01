import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/ApiError";
import { isExpiredLinkError, useScreenState } from "./useScreenState";

function wrapperWith(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function testClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

function useCase<T>(queryFn: () => Promise<T>, isEmpty: (data: T) => boolean, staleAfterMs?: number) {
  const query = useQuery({ queryKey: ["caso"], queryFn });
  return useScreenState(query, { isEmpty: (data) => isEmpty(data as T), staleAfterMs });
}

describe("useScreenState", () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
  });

  it("começa em loading enquanto não há dados", () => {
    const client = testClient();
    const { result } = renderHook(() => useCase(() => new Promise<string[]>(() => {}), (d) => d.length === 0), {
      wrapper: wrapperWith(client),
    });
    expect(result.current).toBe("loading");
  });

  it("erro 403 vira forbidden", async () => {
    const client = testClient();
    const erro = new ApiError({ code: "forbidden", message: "Forbidden", httpStatus: 403 });
    const { result } = renderHook(() => useCase(() => Promise.reject(erro), () => false), {
      wrapper: wrapperWith(client),
    });
    await waitFor(() => expect(result.current).toBe("forbidden"));
  });

  it("erro 500 vira error", async () => {
    const client = testClient();
    const erro = new ApiError({ code: "server", message: "Boom", httpStatus: 500 });
    const { result } = renderHook(() => useCase(() => Promise.reject(erro), () => false), {
      wrapper: wrapperWith(client),
    });
    await waitFor(() => expect(result.current).toBe("error"));
  });

  it("dados vazios viram empty", async () => {
    const client = testClient();
    const { result } = renderHook(() => useCase(() => Promise.resolve([] as string[]), (d) => d.length === 0), {
      wrapper: wrapperWith(client),
    });
    await waitFor(() => expect(result.current).toBe("empty"));
  });

  it("dados presentes e recentes viram ready", async () => {
    const client = testClient();
    const { result } = renderHook(() => useCase(() => Promise.resolve(["a"]), (d) => d.length === 0), {
      wrapper: wrapperWith(client),
    });
    await waitFor(() => expect(result.current).toBe("ready"));
  });

  it("dataUpdatedAt de 6 min atrás vira stale (padrão de 5 min)", () => {
    const client = testClient();
    client.setQueryData(["caso"], ["a"], { updatedAt: Date.now() - 6 * 60_000 });
    const { result } = renderHook(
      () => useCase(() => new Promise<string[]>(() => {}), (d) => d.length === 0),
      { wrapper: wrapperWith(client) },
    );
    expect(result.current).toBe("stale");
  });

  it("respeita staleAfterMs informado", () => {
    const client = testClient();
    client.setQueryData(["caso"], ["a"], { updatedAt: Date.now() - 2 * 60_000 });
    const { result } = renderHook(
      () => useCase(() => new Promise<string[]>(() => {}), (d) => d.length === 0, 60_000),
      { wrapper: wrapperWith(client) },
    );
    expect(result.current).toBe("stale");
  });

  it("FIX1: sem internet com dados recentes em cache vira stale, não ready", () => {
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    const client = testClient();
    client.setQueryData(["caso"], ["a"], { updatedAt: Date.now() });
    const { result } = renderHook(
      () => useCase(() => new Promise<string[]>(() => {}), (d) => d.length === 0),
      { wrapper: wrapperWith(client) },
    );
    expect(result.current).toBe("stale");
  });

  it("sem internet e sem dados vira offline", () => {
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    const client = testClient();
    const { result } = renderHook(() => useCase(() => new Promise<string[]>(() => {}), (d) => d.length === 0), {
      wrapper: wrapperWith(client),
    });
    expect(result.current).toBe("offline");
  });
});

describe("isExpiredLinkError", () => {
  it.each(["TOKEN_INVALID", "TOKEN_EXPIRED", "AUTH_RESET_TOKEN_INVALID", "TEAM_INVITATION_INVALID", "TEAM_INVITATION_EXPIRED"])(
    "reconhece %s",
    (serverCode) => {
      const erro = new ApiError({ code: "validation", message: "x", httpStatus: 400, details: { serverCode } });
      expect(isExpiredLinkError(erro)).toBe(true);
    },
  );

  it("não confunde com outros erros", () => {
    expect(isExpiredLinkError(new ApiError({ code: "server", message: "x", httpStatus: 500 }))).toBe(false);
    expect(isExpiredLinkError(new Error("rede"))).toBe(false);
    expect(
      isExpiredLinkError(
        new ApiError({ code: "forbidden", message: "x", httpStatus: 403, details: { serverCode: "TEAM_INVITATION_COMPANY_ACCESS_REVOKED" } }),
      ),
    ).toBe(false);
  });
});
