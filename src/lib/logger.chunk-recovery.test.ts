import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installGlobalErrorLogging } from "./logger";

/**
 * Um deploy troca os arquivos com hash no nome; quem está com a aba aberta pede
 * um que não existe mais e a tela lazy não carrega.
 */
describe("recuperação após deploy", () => {
  let reload: ReturnType<typeof vi.fn>;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    sessionStorage.clear();
    reload = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, reload },
    });
    installGlobalErrorLogging();
    // F0-D9: o logger registra a rejeição com console.error (comportamento esperado); o teste
    // guarda o registro em vez de despejá-lo na saída da suíte.
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  function rejeitar(motivo: unknown) {
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: motivo }));
  }

  it("recarrega quando um módulo do build antigo desapareceu", () => {
    rejeitar(new TypeError("Failed to fetch dynamically imported module: /assets/Chart-abc.js"));

    expect(reload).toHaveBeenCalledOnce();
  });

  it("recarrega uma vez só: se o erro persistir, a causa é outra", () => {
    rejeitar(new TypeError("Failed to fetch dynamically imported module: /assets/Chart-abc.js"));
    rejeitar(new TypeError("Failed to fetch dynamically imported module: /assets/Chart-abc.js"));

    expect(reload).toHaveBeenCalledOnce();
  });

  it("não recarrega por um erro qualquer da aplicação", () => {
    rejeitar(new TypeError("Cannot read properties of undefined"));

    expect(reload).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });
});
