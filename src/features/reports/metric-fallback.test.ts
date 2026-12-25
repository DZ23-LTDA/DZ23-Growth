import { describe, expect, it } from "vitest";

import { METRIC_CATALOG } from "../../../backend/api/src/reports/catalog";

import { METRIC_FALLBACK } from "./metric-fallback";

describe("reserva das métricas na tela × catálogo do servidor (J2-D20)", () => {
  it("toda métrica do servidor está na reserva com o mesmo rótulo, a mesma unidade e o mesmo selo, e nenhuma sobra", () => {
    const server = Object.fromEntries(METRIC_CATALOG.map(({ key, label, unit, estimate }) => [key, { label, unit, ...(estimate ? { estimate } : {}) }]));
    expect(Object.fromEntries(METRIC_FALLBACK)).toEqual(server);
  });
});
