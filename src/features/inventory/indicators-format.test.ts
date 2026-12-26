import { describe, expect, it } from "vitest";

import { formatPpm } from "./indicators-format";

describe("formatPpm (participação da curva ABC em %)", () => {
  it("uma casa com vírgula; o meio exato vai para o par (ADR-0009, R-F6-86)", () => {
    expect([750_000, 1_000_000, 0].map(formatPpm)).toEqual(["75,0%", "100,0%", "0,0%"]);
    // 0,25 % → 0,2; 0,35 % → 0,4; 12,45 % → 12,4; 12,451 % não é empate → 12,5.
    expect([2_500, 3_500, 124_500, 124_510].map(formatPpm)).toEqual(["0,2%", "0,4%", "12,4%", "12,5%"]);
  });
});
