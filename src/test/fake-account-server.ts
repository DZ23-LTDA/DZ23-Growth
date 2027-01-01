/*
 * Servidor falso da chave de acesso: responde no lugar do `fetch`, no envelope de sempre, e anota cada pedido.
 * O cliente HTTP de verdade roda por cima, então 403, troca de token e repetição são exercitados como no app.
 */
import { vi } from "vitest";

import { setAccessTokenProvider } from "@/lib/http/authBridge";
import { useAuthStore } from "@/stores/authStore";

export type FakeRequest = { method: string; path: string; body: unknown; authorization: string | null };
export type FakeReply = { status?: number; data?: unknown; code?: string; details?: Record<string, unknown>; message?: string };
type Handler = FakeReply | ((request: FakeRequest) => FakeReply | Promise<FakeReply>);

export const tokens = (accessToken: string) => ({ accessToken, sessionId: "sessao-1", expiresAt: "2030-01-01T00:00:00.000Z", authenticationMethods: [], authenticatedAt: "2026-12-26T12:00:00.000Z" });
export const stepUpRequired = (methods: string[], reauthentication = "password"): FakeReply => (
  { status: 403, code: "AUTH_STEP_UP_REQUIRED", message: "Confirme sua identidade.", details: { methods, reauthentication } }
);

/** `routes["MÉTODO /caminho"]`: uma resposta fixa, ou uma fila (a última se repete). */
export function fakeServer(routes: Record<string, Handler | Handler[]>) {
  const requests: FakeRequest[] = [];
  useAuthStore.getState().setTokens(tokens("token-inicial"));
  setAccessTokenProvider(() => useAuthStore.getState().accessToken);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const request: FakeRequest = {
      method,
      path,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: new Headers(init?.headers).get("Authorization"),
    };
    requests.push(request);
    const route = routes[`${method} ${path}`];
    if (!route) throw new Error(`Pedido fora do contrato: ${method} ${path}`);
    const next = Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]) : route;
    const reply = await (typeof next === "function" ? next(request) : next);
    const status = reply.status ?? 200;
    const body = status < 400
      ? { success: true, data: reply.data ?? {} }
      : { success: false, error: { code: reply.code, message: reply.message ?? "Recusado.", details: reply.details } };
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }));
  return { requests, sent: (key: string) => requests.filter((request) => `${request.method} ${request.path}` === key) };
}
