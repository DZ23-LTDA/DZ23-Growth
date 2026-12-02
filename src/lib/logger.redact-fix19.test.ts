import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearLogBuffer, exportLogs, getLogBuffer, logError, logWarn } from "./logger";

/*
 * F2-FIX19 (parecer Codex da FIX17/18, achado 2): `URL`, `Request` e `Response` não têm chave própria
 * enumerável — o href/url fica em getter do protótipo, a máscara não descia e o console/buffer mostravam o
 * token do link de orçamento. Agora esses objetos viram o texto do href/url JÁ MASCARADO (só quando há
 * token; sem token o objeto segue como está).
 */
const TOKEN = "Q".repeat(40) + "w_-";
const LINK = `https://app.dz23.test/orcamento/${TOKEN}`;
const API = `https://api.dz23.test/api/public/quotes/${TOKEN}/approve`;

function dump(consoleCalls: unknown[][]): string {
  const deep = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (value instanceof URL) return value.href;
    if (typeof Request !== "undefined" && value instanceof Request) return value.url;
    if (typeof Response !== "undefined" && value instanceof Response) return value.url;
    if (value && typeof value === "object") return Object.values(value).map(deep).join("|");
    return String(value);
  };
  return exportLogs() + getLogBuffer().map((entry) => `${entry.message}|${deep(entry.data)}`).join("|")
    + consoleCalls.map((call) => call.map(deep).join("|")).join("|");
}

describe("F2-FIX19: máscara do token em URL, Request e Response", () => {
  let consoleError: { mock: { calls: unknown[][] } };
  let consoleWarn: { mock: { calls: unknown[][] } };

  beforeEach(() => {
    clearLogBuffer();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLogBuffer();
  });

  it("URL com o token vira o href mascarado (direto e dentro de objeto)", () => {
    logError("orcamento", new URL(LINK), { alvo: new URL(API) });
    const text = dump(consoleError.mock.calls);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("https://app.dz23.test/orcamento/***");
    expect(text).toContain("https://api.dz23.test/api/public/quotes/***/approve");
    expect(consoleError.mock.calls[0]![2]).toBe("https://app.dz23.test/orcamento/***");
  });

  it("Request e Response com o token viram a url mascarada", () => {
    const request = new Request(API, { method: "POST" });
    const response = new Response("{}", { status: 410 });
    Object.defineProperty(response, "url", { value: API });
    logWarn("orcamento", request, { response });
    const text = dump(consoleWarn.mock.calls);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("/api/public/quotes/***/approve");
  });

  it("URL, Request e Response SEM token seguem como estão (mesma referência)", () => {
    const url = new URL("https://app.dz23.test/vendas");
    const request = new Request("https://api.dz23.test/api/sales");
    logError("vendas", url, request);
    expect(consoleError.mock.calls[0]![2]).toBe(url);
    expect(consoleError.mock.calls[0]![3]).toBe(request);
  });
});
