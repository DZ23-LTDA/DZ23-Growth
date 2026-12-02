import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearLogBuffer, exportLogs, getLogBuffer, installGlobalErrorLogging, logError } from "./logger";

/*
 * F2-FIX14 item 3f: o registro global de erros também roda na página pública do orçamento
 * (`/orcamento/<token>`). Ele não envia nada para fora (console + memória, exportável para suporte),
 * mas uma mensagem de erro com a URL levaria o token — e quem tem o token aprova ou recusa o
 * orçamento. O token do link sai mascarado antes de registrar.
 */
const TOKEN = "Q".repeat(40) + "w_-";

describe("logger mascara o token do link de orçamento (F2-FIX14)", () => {
  let consoleError: { mock: { calls: unknown[][] } };

  beforeEach(() => {
    clearLogBuffer();
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearLogBuffer();
  });

  it("mensagem, Error e dados: o token some do buffer, da exportação e do console", () => {
    logError(
      "quote",
      `Falhou ao abrir https://app.dz23.test/orcamento/${TOKEN}`,
      new Error(`GET https://api.dz23.test/api/public/quotes/${TOKEN}/decision falhou`),
      { url: `/orcamento/${TOKEN}?x=1` },
    );
    const serialized = JSON.stringify(getLogBuffer()) + exportLogs() + JSON.stringify(consoleError.mock.calls.map((call: unknown[]) => call.map(String)));
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).toContain("/orcamento/***");
    expect(serialized).toContain("/api/public/quotes/***");
  });

  it("erro não capturado (window error) com o token na mensagem também sai mascarado", () => {
    installGlobalErrorLogging();
    window.dispatchEvent(Object.assign(new Event("error"), { message: `Script error em /orcamento/${TOKEN}`, error: new TypeError(`falha em /orcamento/${TOKEN}`) }));
    expect(JSON.stringify(getLogBuffer())).not.toContain(TOKEN);
    expect(JSON.stringify(consoleError.mock.calls.map((call: unknown[]) => call.map(String)))).not.toContain(TOKEN);
  });

  it("texto sem token não muda (o mesmo Error segue para o console)", () => {
    const error = new Error("falha comum");
    logError("x", "mensagem comum", error);
    expect(getLogBuffer().at(-1)).toMatchObject({ message: "mensagem comum" });
    expect(consoleError.mock.calls.at(-1)?.at(-1)).toBe(error);
  });
});
