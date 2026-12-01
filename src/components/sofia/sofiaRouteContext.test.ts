import { describe, expect, it } from "vitest";

import { SOFIA_ROUTE_CONTEXT } from "./sofiaRouteContext";

// F1-FIX6 item 6: o Início se chama "Início" também no contexto da Sofia.
describe("contexto da Sofia por rota", () => {
  it("o Início (/dashboard) se chama Início", () => {
    expect(SOFIA_ROUTE_CONTEXT["/dashboard"]?.title).toBe("Início");
  });
});
