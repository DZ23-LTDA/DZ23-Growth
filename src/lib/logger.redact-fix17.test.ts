import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "./http/ApiError";
import { clearLogBuffer, exportLogs, getLogBuffer, logError, logInfo } from "./logger";

/*
 * F2-FIX17 (parecer J3): a máscara do token do link de orçamento (FIX14) parava na profundidade 4 e
 * devolvia intactos objetos não-plain (instância de classe, ApiError.details, Error.cause). Agora a
 * máscara vale em qualquer profundidade (com proteção contra ciclo e contra objeto gigante) e entra em
 * Error.cause, nos campos extras de erros (ApiError.details) e em instâncias de classe.
 */
const TOKEN = "Z".repeat(40) + "k_-";
const URL_WITH_TOKEN = `https://app.dz23.test/orcamento/${TOKEN}`;

function everything(consoleCalls: unknown[][]): string {
  const deep = (value: unknown, seen = new WeakSet<object>()): string => {
    if (typeof value === "string") return value;
    if (value === null || typeof value !== "object") return String(value);
    if (seen.has(value)) return "";
    seen.add(value);
    const keys = new Set([...Object.getOwnPropertyNames(value), ...(value instanceof Error ? ["message", "stack", "cause"] : [])]);
    return [...keys].map((key) => deep((value as Record<string, unknown>)[key], seen)).join("|");
  };
  // Sem JSON.stringify do buffer: com ciclo ele lança (o próprio logger usa safeStr).
  return exportLogs() + getLogBuffer().map((entry) => `${entry.message}|${deep(entry.data)}`).join("|") + consoleCalls.map((call) => call.map((arg) => deep(arg)).join("|")).join("|");
}

describe("F2-FIX17: máscara do token do link em objetos aninhados e não-plain", () => {
  let consoleError: { mock: { calls: unknown[][] } };

  beforeEach(() => {
    clearLogBuffer();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLogBuffer();
  });

  it("URL em 6 níveis de objeto e de lista sai mascarada", () => {
    logError("quote", "falhou", { a: { b: { c: { d: { e: { url: URL_WITH_TOKEN } } } } }, lista: [[[[[[URL_WITH_TOKEN]]]]]] });
    const text = everything(consoleError.mock.calls);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("/orcamento/***");
  });

  it("Error.cause (aninhado) e ApiError.details saem mascarados; o ApiError continua ApiError", () => {
    const inner = new Error(`rede caiu em ${URL_WITH_TOKEN}`);
    const outer = new Error("falha externa", { cause: new Error("meio", { cause: inner }) });
    const api = new ApiError({ code: "server", message: "erro", details: { request: { url: `/api/public/quotes/${TOKEN}/decision` } }, cause: outer });
    logError("quote", "falhou", api);
    const text = everything(consoleError.mock.calls);
    expect(text).not.toContain(TOKEN);
    const logged = consoleError.mock.calls.at(-1)?.at(-1);
    expect(logged).toBeInstanceOf(ApiError);
    expect((logged as ApiError).code).toBe("server");
  });

  it("instância de classe (não-plain) com URL num campo também sai mascarada", () => {
    class RequestInfo {
      constructor(readonly url: string, readonly nested: { href: string }) {}
    }
    logInfo("quote", "info", new RequestInfo(URL_WITH_TOKEN, { href: URL_WITH_TOKEN }));
    expect(everything([])).not.toContain(TOKEN);
  });

  it("objeto com ciclo não trava e não vaza", () => {
    const cyclic: Record<string, unknown> = { url: URL_WITH_TOKEN };
    cyclic.self = cyclic;
    expect(() => logError("quote", "ciclo", cyclic)).not.toThrow();
    expect(everything(consoleError.mock.calls)).not.toContain(TOKEN);
  });

  it("sem token, o mesmo objeto segue intacto (mesma referência)", () => {
    const data = { a: { b: { c: { d: { e: { url: "https://app.dz23.test/vendas" } } } } } };
    const error = new ApiError({ code: "server", message: "sem token", details: { x: 1 } });
    logError("x", "sem token", data, error);
    const call = consoleError.mock.calls.at(-1)!;
    expect(call.at(-2)).toBe(data);
    expect(call.at(-1)).toBe(error);
  });
});
