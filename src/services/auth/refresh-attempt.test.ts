import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthApiClient, REFRESH_LOST_RETRY_MS } from "./auth-api-client";
import { currentRefreshAttempt, refreshAttemptAnswered } from "./refresh-attempt";

const KEY = "dz23.auth.refresh-attempt";
const RESPOSTA = { accessToken: "acesso", expiresAt: "2099-01-01T00:00:00.000Z", sessionId: "s", onboardingRequired: false, nextRoute: null };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const pedidos = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => (JSON.parse(String((call[1] as RequestInit).body)) as { attemptId: string }).attemptId);

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("identificador do pedido de renovação", () => {
  it("é o mesmo enquanto não há resposta e por 10 segundos depois dela; passado o prazo, é outro", () => {
    const id = currentRefreshAttempt();
    vi.advanceTimersByTime(60_000);
    expect(currentRefreshAttempt()).toBe(id);
    refreshAttemptAnswered(id);
    vi.advanceTimersByTime(10_000);
    expect(currentRefreshAttempt()).toBe(id);
    vi.advanceTimersByTime(1);
    expect(currentRefreshAttempt()).not.toBe(id);
  });

  it("valor estragado no navegador vira um identificador novo, no formato que o servidor aceita", () => {
    for (const estragado of ["{", "null", '{"id":"curto"}', '{"id":5}']) {
      localStorage.setItem(KEY, estragado);
      expect(currentRefreshAttempt()).toMatch(/^[0-9a-f]{48}$/u);
    }
  });

  it("com o armazenamento bloqueado, continua o mesmo nesta página", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("bloqueado"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("bloqueado"); });
    const id = currentRefreshAttempt();
    expect(currentRefreshAttempt()).toBe(id);
  });
});

describe("renovação sem resposta", () => {
  it("a rede falha duas vezes: o MESMO pedido vai de novo e a pessoa continua dentro", async () => {
    const spy = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(json(200, { success: true, data: RESPOSTA }));
    const pedido = AuthApiClient.refresh({ sessionId: "s-rede" });
    await vi.advanceTimersByTimeAsync(REFRESH_LOST_RETRY_MS[0] + REFRESH_LOST_RETRY_MS[1]);
    await expect(pedido).resolves.toMatchObject({ accessToken: "acesso" });
    expect(new Set(pedidos(spy)).size).toBe(1);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("a rede não volta: devolve o erro de rede depois da terceira tentativa, e a próxima página repete o pedido", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    const erro = AuthApiClient.refresh({ sessionId: "s-fora" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(REFRESH_LOST_RETRY_MS[0] + REFRESH_LOST_RETRY_MS[1]);
    expect(await erro).toMatchObject({ code: "network" });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(currentRefreshAttempt()).toBe(pedidos(spy)[0]);
  });

  it("recusa do servidor não é repetida", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(401, { success: false, data: null, error: { code: "AUTH_REFRESH_REUSED", message: "Sessão encerrada." } }));
    await expect(AuthApiClient.refresh({ sessionId: "s-recusa" })).rejects.toMatchObject({ code: "unauthorized" });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("uma renovação por vez: a segunda só sai depois da resposta da primeira", async () => {
    let queue: Promise<unknown> = Promise.resolve();
    const request = vi.fn((_name: string, run: () => Promise<unknown>) => { const turn = queue.then(run); queue = turn.catch(() => undefined); return turn; });
    vi.stubGlobal("navigator", { ...navigator, onLine: true, locks: { request } });
    const answers: Array<(response: Response) => void> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const both = [AuthApiClient.refresh({ sessionId: "s-um" }), AuthApiClient.refresh({ sessionId: "s-dois" })];
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledTimes(1);
    answers[0]!(json(200, { success: true, data: RESPOSTA }));
    await vi.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledTimes(2);
    answers[1]!(json(200, { success: true, data: RESPOSTA }));
    await Promise.all(both);
    expect(new Set(request.mock.calls.map(([name]) => name))).toEqual(new Set(["dz23-auth-refresh"]));
  });
});
