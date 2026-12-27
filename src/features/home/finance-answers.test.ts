import { describe, expect, it } from "vitest";

import { lateDaysOf } from "../../../backend/shared/src/finance";
import {
  MONTH_WINDOW_DAYS,
  SOON_WINDOW_DAYS,
  addDays,
  daysLate,
  forecastWindow,
  lateText,
  monthOutcome,
  overdueRows,
} from "./finance-answers";
import { TODAY, dailyFlow, monthlyFlow, overduePage, overdueTitle } from "./test-fixtures";

describe("datas puras (sem fuso do aparelho)", () => {
  it("soma dias atravessando mês, ano e fevereiro bissexto", () => {
    expect(addDays("2026-12-09", 29)).toBe("2027-01-07");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
  });

  it("dias de atraso: hoje menos o vencimento, nunca negativo", () => {
    expect(daysLate("2026-11-24", TODAY)).toBe(15);
    expect(daysLate("2026-12-08", TODAY)).toBe(1);
    expect(daysLate("2026-12-09", TODAY)).toBe(0);
    expect(daysLate("2026-12-20", TODAY)).toBe(0);
  });

  it("vencimento em dia sem banco: os dias contam do próximo dia útil, como na baixa, no boleto e na régua", () => {
    expect(daysLate("2027-01-02", "2027-01-04")).toBe(0);
    expect(daysLate("2027-01-02", "2027-01-05")).toBe(1);
    expect(daysLate("2027-01-01", "2027-01-05")).toBe(1);
    expect(daysLate("2026-12-26", "2027-01-05")).toBe(8);
    expect(daysLate).toBe(lateDaysOf);
  });

  it("texto do atraso fala no singular e no plural", () => {
    expect(lateText(1)).toBe("1 dia de atraso");
    expect(lateText(15)).toBe("15 dias de atraso");
    expect(lateText(0)).toBe("vence hoje");
  });
});

describe("entra e sai em 7 e 30 dias (o previsto do fluxo diário)", () => {
  const report = dailyFlow();

  it("7 dias = hoje e os 6 seguintes: entra R$ 400,00 e sai R$ 120,00", () => {
    expect(SOON_WINDOW_DAYS).toBe(7);
    expect(forecastWindow(report, TODAY, SOON_WINDOW_DAYS)).toEqual({ inCents: 40_000, outCents: 12_000, netCents: 28_000 });
  });

  it("30 dias: entra R$ 650,00 e sai R$ 200,00; o que cai no 31º dia fica de fora", () => {
    expect(MONTH_WINDOW_DAYS).toBe(30);
    expect(forecastWindow(report, TODAY, MONTH_WINDOW_DAYS)).toEqual({ inCents: 65_000, outCents: 20_000, netCents: 45_000 });
  });

  it("saldo da janela pode ser negativo (sai mais do que entra)", () => {
    const heavy = dailyFlow({ rows: dailyFlow().rows.map((row) => (row.period === "2026-12-12" ? { ...row, plannedOutCents: 90_000 } : row)) });
    expect(forecastWindow(heavy, TODAY, SOON_WINDOW_DAYS)).toEqual({ inCents: 40_000, outCents: 102_000, netCents: -62_000 });
  });

  it("relatório sem linhas dá zero (não inventa)", () => {
    expect(forecastWindow(dailyFlow({ rows: [] }), TODAY, 7)).toEqual({ inCents: 0, outCents: 0, netCents: 0 });
  });
});

describe("o mês fecha no azul? (resultado do mês: entradas menos saídas, realizadas e previstas)", () => {
  it("cenário fixo: entrou R$ 408,27 e saiu R$ 350,00 → sobra R$ 58,27 e o saldo previsto é R$ 1.058,27", () => {
    expect(monthOutcome(monthlyFlow(), "2026-12")).toEqual({
      month: "2026-12", inCents: 40_827, outCents: 35_000, resultCents: 5_827, blue: true,
      projectedBalanceCents: 105_827, overdueInCents: 0, overdueOutCents: 0,
    });
  });

  it("soma o previsto que ainda vai acontecer no mês", () => {
    const outcome = monthOutcome(monthlyFlow({}, { plannedInCents: 80_000, plannedOutCents: 20_000, closingProjectedCents: 165_827 }), "2026-12");
    expect(outcome).toMatchObject({ inCents: 120_827, outCents: 55_000, resultCents: 65_827, blue: true, projectedBalanceCents: 165_827 });
  });

  it("fecha no vermelho quando sai mais do que entra, e zero a zero ainda é azul", () => {
    expect(monthOutcome(monthlyFlow({}, { plannedOutCents: 100_000 }), "2026-12")).toMatchObject({ resultCents: -94_173, blue: false });
    expect(monthOutcome(monthlyFlow({}, { realizedInCents: 35_000 }), "2026-12")).toMatchObject({ resultCents: 0, blue: true });
  });

  it("guarda o atrasado à parte: fica fora da conta, mas a tela precisa dizer", () => {
    const outcome = monthOutcome(monthlyFlow({ overdue: { inCents: 135_050, outCents: 9_000 } }), "2026-12");
    expect(outcome).toMatchObject({ resultCents: 5_827, overdueInCents: 135_050, overdueOutCents: 9_000 });
  });

  it("sem a linha do mês no relatório não responde (null), em vez de dizer 'azul' por engano", () => {
    expect(monthOutcome(monthlyFlow(), "2027-01")).toBeNull();
    expect(monthOutcome(monthlyFlow({ rows: [] }), "2026-12")).toBeNull();
  });
});

describe("quem está atrasado (top 5 com valor e dias)", () => {
  it("cada linha traz pessoa, valor em aberto, dias de atraso e o título", () => {
    const rows = overdueRows(overduePage(), TODAY);
    expect(rows.map((row) => [row.name, row.openCents, row.days])).toEqual([
      ["Maria Souza", 40_000, 15],
      ["Padaria Pão Quente", 15_000, 8],
      ["Aluguel da sala 2", 80_050, 2],
    ]);
    expect(rows[0]!.documentId).toMatch(/^d0000000/u);
  });

  it("usa a descrição quando o título não tem pessoa", () => {
    expect(overdueRows(overduePage([overdueTitle({ partyName: null, description: "Venda no balcão" })]), TODAY)[0]!.name).toBe("Venda no balcão");
  });

  it("ignora o que o servidor não marcou como atrasado e para em 5", () => {
    const many = Array.from({ length: 7 }, (_, index) => overdueTitle({ partyName: `Cliente ${index + 1}`, openCents: 1_000 * (index + 1) }));
    const page = overduePage([...many, overdueTitle({ partyName: "Em dia", overdue: false })], { total: 8 });
    expect(overdueRows(page, TODAY).map((row) => row.name)).toEqual(["Cliente 1", "Cliente 2", "Cliente 3", "Cliente 4", "Cliente 5"]);
  });
});
