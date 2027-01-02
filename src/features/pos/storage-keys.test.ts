import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { posLastShiftStorageKey, posPaymentNoticeStorageKey, posTerminalStorageKey } from "./storage-keys";

// F5-J2D (triagem T4): caminho a partir da raiz do repositório, não do diretório de execução (como os outros testes).
const RAIZ = resolve(import.meta.dirname, "../../..");

// F5-J2 (triagem T4 da J1): o formato das chaves já está gravado nos aparelhos; a tela e o apoio dos e2e usam a mesma função.
describe("chaves do localStorage do Caixa", () => {
  it("mantém o formato gravado nos aparelhos", () => {
    expect(posTerminalStorageKey("empresa-a")).toBe("dz23-pdv:terminal:empresa-a");
    expect(posLastShiftStorageKey("empresa-a", "terminal-1")).toBe("dz23-pdv:ultimo-turno:empresa-a:terminal-1");
    expect(posPaymentNoticeStorageKey("empresa-a")).toBe("dz23-pdv:aviso-pagamento:empresa-a");
  });

  it("a tela do Caixa e o apoio dos e2e não copiam a chave à mão", () => {
    for (const file of ["src/pages/PosPage.tsx", "e2e/helpers/owner-session.ts"]) {
      const source = readFileSync(resolve(RAIZ, file), "utf8");
      expect(source, file).not.toMatch(/dz23-pdv:(ultimo-turno|terminal):/u);
      expect(source, file).toMatch(/posLastShiftStorageKey/u);
    }
  });
});
