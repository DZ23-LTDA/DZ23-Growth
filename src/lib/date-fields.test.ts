import { describe, expect, it } from "vitest";

import { formatFinanceDueDate, toLocalDateTimeInput } from "./date-fields";

/**
 * Estes helpers viviam dentro das páginas, exportados só para o teste alcançar,
 * e havia duas implementações de `toLocalDateTimeInput` com comportamentos
 * diferentes para data inválida. Aqui ficam as duas garantias que importam:
 * hora local de verdade, e nada de `NaN` dentro de um campo de formulário.
 */
describe("toLocalDateTimeInput", () => {
  // Fuso fixo: o da máquina muda de um computador para outro (no CI é "UTC", que não é fuso de empresa).
  it("usa a hora do fuso pedido, não a UTC", () => {
    expect(toLocalDateTimeInput("2026-08-24T17:30:00.000Z", "America/Sao_Paulo")).toBe("2026-08-24T14:30");
    expect(toLocalDateTimeInput("2026-08-24T17:30:00.000Z", "America/Manaus")).toBe("2026-08-24T13:30");
    // Perto da meia-noite, o dia também é o do fuso.
    expect(toLocalDateTimeInput("2026-08-25T01:30:00.000Z", "America/Sao_Paulo")).toBe("2026-08-24T22:30");
  });

  it("preenche com zero à esquerda", () => {
    expect(toLocalDateTimeInput("2026-01-05T12:07:00.000Z", "America/Sao_Paulo")).toBe("2026-01-05T09:07");
  });

  it("devolve vazio para data inválida, em vez de NaN no campo", () => {
    // A implementação do calendário não tinha esta guarda e escrevia
    // "NaN-NaN-NaNTNaN:NaN" dentro do input.
    expect(toLocalDateTimeInput("nao é data", "America/Sao_Paulo")).toBe("");
    expect(toLocalDateTimeInput("", "America/Sao_Paulo")).toBe("");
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
