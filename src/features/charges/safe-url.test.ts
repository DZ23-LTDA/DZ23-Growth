import { describe, expect, it } from "vitest";

import { safeCheckoutUrl } from "./safe-url";

describe("FIX-TELAS2 item 8: safeCheckoutUrl", () => {
  it("aceita https e http só em localhost", () => {
    expect(safeCheckoutUrl("https://pagar.exemplo.test/c/1")).toBe("https://pagar.exemplo.test/c/1");
    expect(safeCheckoutUrl("http://localhost:3000/c")).toBe("http://localhost:3000/c");
    expect(safeCheckoutUrl("http://127.0.0.1/c")).toBe("http://127.0.0.1/c");
  });

  it("recusa javascript:, data:, http remoto, relativo e vazio", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,x", "http://pagar.exemplo.test/c", "//pagar.exemplo.test", "/c", "", null, undefined]) {
      expect(safeCheckoutUrl(url), String(url)).toBeNull();
    }
  });
});
