import { afterEach, describe, expect, it, vi } from "vitest";

import { apiRequest } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { setOnUnauthorized, setRefreshHandler } from "@/lib/http/authBridge";
import { AuthApiClient, REFRESH_RETRY_AFTER_CAP_MS } from "@/services/auth/auth-api-client";

/*
 * F2-FIX14 item 2: o refresh passou a ter limite por sessão (com teto por IP). Um 429 no refresh NÃO
 * desloga: o cliente espera o Retry-After (com teto) e tenta de novo uma vez; se continuar 429, a tela
 * recebe "rate_limited" e a sessão continua.
 */
function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

const TOKENS = { accessToken: "novo-token", expiresAt: "2026-12-02T18:00:00.000Z", sessionId: "s-1", onboardingRequired: false, nextRoute: null };
const LIMITED = { success: false, data: null, error: { code: "RATE_LIMITED", message: "Rate limit exceeded, retry in 1 second" } };

describe("refresh com 429 (F2-FIX14)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setRefreshHandler(null);
    setOnUnauthorized(null);
  });

  it("AuthApiClient.refresh: 429 com Retry-After espera e tenta de novo UMA vez", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(429, LIMITED, { "Retry-After": "2" }))
      .mockResolvedValueOnce(json(200, { success: true, data: TOKENS }));
    const pending = AuthApiClient.refresh({ sessionId: "s-fix14-a" });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ accessToken: "novo-token" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("AuthApiClient.refresh: Retry-After enorme fica no teto; 429 de novo devolve rate_limited (não unauthorized)", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(json(429, LIMITED, { "Retry-After": "3600" }))
      .mockResolvedValueOnce(json(429, LIMITED, { "Retry-After": "3600" }));
    const pending = AuthApiClient.refresh({ sessionId: "s-fix14-b" });
    const outcome = pending.then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(REFRESH_RETRY_AFTER_CAP_MS);
    const error = await outcome;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "rate_limited", httpStatus: 429 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("apiRequest: 401 + refresh com 429 → erro rate_limited e NÃO chama o logout (onUnauthorized)", async () => {
    const onUnauthorized = vi.fn();
    setOnUnauthorized(onUnauthorized);
    setRefreshHandler(() => Promise.reject(new ApiError({ code: "rate_limited", httpStatus: 429, message: "Muitas requisições." })));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(401, { success: false, data: null, error: { code: "AUTH_TOKEN_EXPIRED", message: "Sessão expirada." } }));
    await expect(apiRequest("/api/sales/documents", { retry: false })).rejects.toMatchObject({ code: "rate_limited" });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it.each([
    ["500", new ApiError({ code: "server", httpStatus: 500, message: "x" }), "server"], ["503", new ApiError({ code: "server", httpStatus: 503, message: "x" }), "server"],
    ["rede", new ApiError({ code: "network", message: "x" }), "network"], ["tempo esgotado", new ApiError({ code: "timeout", message: "x" }), "timeout"], ["erro sem tipo", new Error("x"), "server"],
  ])("apiRequest: 401 + renovação que não pôde ser conferida (%s): pede para tentar de novo e a pessoa continua dentro", async (_name, failure, code) => {
    const onUnauthorized = vi.fn();
    setOnUnauthorized(onUnauthorized);
    setRefreshHandler(() => Promise.reject(failure));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(401, { success: false, data: null, error: { code: "AUTH_TOKEN_EXPIRED", message: "Sessão expirada." } }));
    await expect(apiRequest("/api/sales/documents", { retry: false })).rejects.toMatchObject({ code, message: "Não foi possível conferir o seu acesso agora. Tente de novo em instantes." });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it.each(["unauthorized", "forbidden"] as const)("apiRequest: 401 + renovação recusada (%s) vai para o login", async (code) => {
    const onUnauthorized = vi.fn();
    setOnUnauthorized(onUnauthorized);
    setRefreshHandler(() => Promise.reject(new ApiError({ code, message: "x" })));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(401, { success: false, data: null, error: { code: "AUTH_TOKEN_EXPIRED", message: "Sessão expirada." } }));
    await expect(apiRequest("/api/sales/documents", { retry: false })).rejects.toMatchObject({ code: "unauthorized" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("apiRequest: 401 + refresh que falha de verdade (sem token) continua indo para o login", async () => {
    const onUnauthorized = vi.fn();
    setOnUnauthorized(onUnauthorized);
    setRefreshHandler(() => Promise.resolve(null));
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json(401, { success: false, data: null, error: { code: "AUTH_TOKEN_EXPIRED", message: "Sessão expirada." } }));
    await expect(apiRequest("/api/sales/documents", { retry: false })).rejects.toMatchObject({ code: "unauthorized" });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
