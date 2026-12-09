import { describe, expect, it } from "vitest";

import { guessMapping, interpretRow, mappingFromDraft, parseCsvPreview } from "./csv-preview";
import {
  centsToInput,
  confidenceLevel,
  existingSettlementHeadline,
  existingSettlementInfo,
  formatCents,
  formatDateBr,
  formatDateTimeBr,
  formatSignedCents,
  messageForCode,
  parseMoneyInput,
} from "./format";

describe("dinheiro em centavos inteiros (F3-I3)", () => {
  it("formata reais com vírgula e milhar, sem ponto flutuante", () => {
    expect(formatCents(105_827)).toBe("R$ 1.058,27");
    expect(formatCents(27)).toBe("R$ 0,27");
    expect(formatCents(-1_000)).toBe("-R$ 10,00");
    expect(formatCents(123_456_789)).toBe("R$ 1.234.567,89");
  });

  it("mostra o sinal sempre: entrada com +, saída com − de verdade", () => {
    expect(formatSignedCents(35_000)).toBe("+R$ 350,00");
    expect(formatSignedCents(-1_000)).toBe("−R$ 10,00");
  });

  it.each([
    ["1.234,56", 123_456],
    ["-12,5", -1_250],
    ["12,50", 1_250],
    ["12.50", 1_250],
    ["1.234", 123_400],
    ["350", 35_000],
    ["R$ 8,00", 800],
    ["−5,00", -500],
  ])("lê %s como %i centavos", (text, expected) => {
    expect(parseMoneyInput(text)).toBe(expected);
  });

  it.each(["", "abc", "1,234", "12,5,6", "1.2.3,4"])("recusa %s", (text) => {
    expect(parseMoneyInput(text)).toBeNull();
  });

  it("o texto do campo volta a ser o mesmo valor", () => {
    for (const cents of [0, 5, -5, 123_456, -987_654_321]) expect(parseMoneyInput(centsToInput(cents))).toBe(cents);
  });
});

describe("datas e confiança em palavras", () => {
  it("DD/MM/AAAA e hora de Brasília", () => {
    expect(formatDateBr("2026-12-05")).toBe("05/12/2026");
    expect(formatDateTimeBr("2026-12-06T15:30:00.000Z")).toBe("06/12/2026 12:30");
  });

  it("Quase certo, Provável e Confira", () => {
    expect(confidenceLevel(98)).toBe("quase_certo");
    expect(confidenceLevel(90)).toBe("quase_certo");
    expect(confidenceLevel(85)).toBe("provavel");
    expect(confidenceLevel(60)).toBe("confira");
  });
});

describe("sugestão de baixa que já existe", () => {
  it("diz em uma frase de onde veio o dinheiro", () => {
    const info = existingSettlementInfo(["Dinheiro já baixado em 05/12/2026 (cobrança paga): Mensalidade dezembro.", "Mesmo valor e mesma conta"]);
    expect(existingSettlementHeadline(info)).toBe("Já foi pago por cobrança em 05/12 — só ligar");
    const manual = existingSettlementInfo(["Dinheiro já baixado em 02/12/2026 (baixa manual): Aluguel."]);
    expect(existingSettlementHeadline(manual)).toBe("Já foi baixado à mão em 02/12 — só ligar");
  });

  it("reconhece a tarifa do provedor registrada pela F3-TARIFA", () => {
    const info = existingSettlementInfo(["Dinheiro já baixado em 05/12/2026 (cobrança paga): Tarifa do provedor de cobrança."]);
    expect(info?.providerFee).toBe(true);
    expect(existingSettlementHeadline(info)).toBe("Tarifa do provedor (registrada automaticamente)");
  });

  it("sem o texto esperado, a frase continua verdadeira", () => {
    expect(existingSettlementHeadline(existingSettlementInfo(["texto novo do servidor"]))).toBe("Este dinheiro já tem baixa — só ligar");
  });

  it("código do lote vira mensagem em português", () => {
    expect(messageForCode("RECONCILIATION_AMOUNT_MISMATCH")).toContain("não bate");
    expect(messageForCode("CODIGO_NOVO")).toContain("Não foi possível conciliar");
  });
});

describe("CSV do banco: prévia e mapeamento", () => {
  const text = "Data;Histórico;Débito;Crédito;Documento\r\n05/12/2026;PIX MARIA;;350,00;123\r\n06/12/2026;TARIFA;10,00;;\r\n";

  it("detecta o separador, chuta as colunas e lê débito como saída e crédito como entrada", () => {
    const preview = parseCsvPreview(text)!;
    expect(preview.delimiter).toBe(";");
    const draft = guessMapping(preview.headers);
    expect(draft).toMatchObject({ dateColumn: "Data", descriptionColumn: "Histórico", amountMode: "debito_credito", debitColumn: "Débito", creditColumn: "Crédito", documentColumn: "Documento" });
    const rows = preview.rows.map((row) => interpretRow(row, preview.headers, draft));
    expect(rows[0]).toEqual({ date: "2026-12-05", description: "PIX MARIA", amountCents: 35_000 });
    expect(rows[1]).toEqual({ date: "2026-12-06", description: "TARIFA", amountCents: -1_000 });
  });

  it("monta o mapeamento do servidor ou diz o que falta", () => {
    const draft = guessMapping(parseCsvPreview(text)!.headers);
    expect(mappingFromDraft(draft)).toEqual({
      mapping: { dateColumn: "Data", dateFormat: "DD/MM/AAAA", descriptionColumn: "Histórico", decimal: ",", debitColumn: "Débito", creditColumn: "Crédito", documentColumn: "Documento" },
    });
    expect(mappingFromDraft({ ...draft, dateColumn: "" })).toEqual({ problem: "Escolha a coluna da data." });
  });

  it("data fora do formato escolhido não vira data", () => {
    const preview = parseCsvPreview(text)!;
    const draft = { ...guessMapping(preview.headers), dateFormat: "AAAA-MM-DD" as const };
    expect(interpretRow(preview.rows[0]!, preview.headers, draft).date).toBeNull();
  });

  it("arquivo sem linhas não tem prévia", () => {
    expect(parseCsvPreview("Data;Histórico\r\n")).toBeNull();
  });
});
