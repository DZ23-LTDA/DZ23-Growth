import { describe, expect, it } from "vitest";

import { csvFileName, toCsv } from "./csv";
import { formatBp, monthLabel, periodLabel, shiftMonth, lastDayOfMonth, monthOf } from "./format";

describe("formatBp (pontos-base → %)", () => {
  it("R-F6-86: mostra os pontos-base exatos (duas casas), sem arredondar de novo o que o servidor calculou", () => {
    expect(formatBp(7152)).toBe("71,52%");
    expect(formatBp(-2917)).toBe("-29,17%");
    expect(formatBp(10_000)).toBe("100,00%");
    expect([0, 5, -5, 2925, 2935, 123_456].map((bp) => formatBp(bp))).toEqual(["0,00%", "0,05%", "-0,05%", "29,25%", "29,35%", "1234,56%"]);
  });
  it("sem receita no período não inventa número", () => {
    expect(formatBp(null)).toBe("—");
  });
});

describe("rótulos de período", () => {
  it("mês vira 'dez/2026' e dia vira '09/12/2026'", () => {
    expect(monthLabel("2026-12")).toBe("dez/2026");
    expect(monthLabel("2027-01")).toBe("jan/2027");
    expect(periodLabel("2026-12-09", "dia")).toBe("09/12/2026");
    expect(periodLabel("2026-12", "mes")).toBe("dez/2026");
  });
  it("soma e subtrai meses sem passar por fuso", () => {
    expect(shiftMonth("2026-12", 3)).toBe("2027-03");
    expect(shiftMonth("2026-12", -2)).toBe("2026-10");
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
  });
  it("último dia do mês (bissexto incluso) e mês de uma data", () => {
    expect(lastDayOfMonth("2026-12")).toBe("2026-12-31");
    expect(lastDayOfMonth("2028-02")).toBe("2028-02-29");
    expect(lastDayOfMonth("2027-02")).toBe("2027-02-28");
    expect(monthOf("2026-12-09")).toBe("2026-12");
  });
});

describe("CSV (Excel em português)", () => {
  it("usa ponto e vírgula, vírgula decimal, linhas CRLF e BOM; centavos viram reais exatos", () => {
    const csv = toCsv([["Mês", "Entradas"], ["dez/2026", 40_827], ["jan/2027", -35_000], ["fev/2027", 5], ["mar/2027", null]]);
    expect(csv).toBe("\uFEFFMês;Entradas\r\ndez/2026;408,27\r\njan/2027;-350,00\r\nfev/2027;0,05\r\nmar/2027;\r\n");
  });
  it("aspas e separador dentro do texto são protegidos", () => {
    expect(toCsv([["a;b", 'diz "oi"']])).toBe('\uFEFF"a;b";"diz ""oi"""\r\n');
  });
  it("texto que começa com = + - @ não vira fórmula na planilha", () => {
    const csv = toCsv([["= Lucro líquido", "+1", "@soma", "-cmd"]]);
    expect(csv).toBe("\uFEFF'= Lucro líquido;'+1;'@soma;'-cmd\r\n");
  });
  it("percentual e número escrito como texto não ganham apóstrofo", () => {
    expect(toCsv([["-29,2%", "71,5%", "-350,00"]])).toBe("\uFEFF-29,2%;71,5%;-350,00\r\n");
  });
  it("nome do arquivo leva o relatório e o período", () => {
    expect(csvFileName("fluxo-de-caixa", "2026-10", "2027-03")).toBe("fluxo-de-caixa_2026-10_a_2027-03.csv");
  });
});
