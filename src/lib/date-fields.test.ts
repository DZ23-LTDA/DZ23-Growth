import { describe, expect, it } from "vitest";

import { formatFinanceDueDate, toLocalDateTimeInput } from "./date-fields";

/**
 * Estes helpers viviam dentro das páginas, exportados só para o teste alcançar,
 * e havia duas implementações de `toLocalDateTimeInput` com comportamentos
 * diferentes para data inválida. Aqui ficam as duas garantias que importam:
 * hora local de verdade, e nada de `NaN` dentro de um campo de formulário.
 */
describe("toLocalDateTimeInput", () => {
  it("usa a hora local, não a UTC", () => {
    const instante = new Date(2026, 7, 24, 14, 30);
    expect(toLocalDateTimeInput(instante.toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("2026-08-24T14:30");
  });

  it("preenche com zero à esquerda", () => {
    const instante = new Date(2026, 0, 5, 9, 7);
    expect(toLocalDateTimeInput(instante.toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("2026-01-05T09:07");
  });

  it("devolve vazio para data inválida, em vez de NaN no campo", () => {
    // A implementação do calendário não tinha esta guarda e escrevia
    // "NaN-NaN-NaNTNaN:NaN" dentro do input.
    expect(toLocalDateTimeInput("nao é data", Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("");
    expect(toLocalDateTimeInput("", Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe("");
  });
});

describe("formatFinanceDueDate", () => {
  it("não desloca o vencimento para o dia anterior", () => {
    // Vencimento é data de calendário, não instante. Interpretar a meia-noite
    // UTC no horário de Brasília cairia no dia 12.
    expect(formatFinanceDueDate("2026-08-13T00:00:00.000Z")).toBe("13/08/2026");
  });

  it("aceita data sem hora", () => {
    expect(formatFinanceDueDate("2026-12-31")).toBe("31/12/2026");
  });

  it("devolve vazio para valor inválido", () => {
    expect(formatFinanceDueDate("qualquer coisa")).toBe("");
  });
});
