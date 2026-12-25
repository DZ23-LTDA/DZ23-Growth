import { describe, expect, it } from "vitest";
const plain = (text: string) => text.replace(/\s/gu, " ");

import { addDays, formatDateTimeBR, formatMoney, formatQty, formatUnitCost, lotUrgency, movementKindLabel, originInfo } from "./format";

describe("quantidade (até 3 casas, vírgula, unidade)", () => {
  it.each([
    [7_000, undefined, "7"],
    [1_500, undefined, "1,5"],
    [1, undefined, "0,001"],
    [12_345, undefined, "12,345"],
    [0, undefined, "0"],
    [-2_500, undefined, "-2,5"],
    [7_000, "UN", "7 UN"],
    [1_500, "kg", "1,5 kg"],
    [1_234_567, undefined, "1.234,567"],
  ])("formatQty(%s, %s) = %s", (milli, unit, expected) => {
    expect(formatQty(milli, unit)).toBe(expected);
  });
});

describe("dinheiro e custo", () => {
  it("formatMoney recebe centavos e escreve em reais", () => {
    expect(plain(formatMoney(4_000))).toBe("R$ 40,00");
    expect(plain(formatMoney(0))).toBe("R$ 0,00");
    expect(plain(formatMoney(123_456_789))).toBe("R$ 1.234.567,89");
  });

  it("formatUnitCost mostra as 4 casas que o servidor mandou", () => {
    expect(formatUnitCost("11.0000")).toBe("R$ 11,0000");
    expect(formatUnitCost("1234.5678")).toBe("R$ 1.234,5678");
    expect(formatUnitCost("0.4000")).toBe("R$ 0,4000");
  });
});

describe("datas", () => {
  it("formatDateTimeBR usa o fuso de São Paulo", () => {
    expect(formatDateTimeBR("2026-12-14T13:30:00.000Z", "America/Sao_Paulo")).toBe("14/12/2026 10:30");
    expect(formatDateTimeBR("2026-12-14T01:30:00.000Z", "America/Sao_Paulo")).toBe("13/12/2026 22:30");
  });

  it("addDays soma dias de calendário em AAAA-MM-DD", () => {
    expect(addDays("2026-12-15", 30)).toBe("2027-01-14");
    expect(addDays("2026-12-15", -1)).toBe("2026-12-14");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  });
});

describe("validade do lote", () => {
  const today = "2026-12-15";
  it.each([
    ["2026-12-01", true, "vencido"],
    ["2026-12-15", false, "ate7"],
    ["2026-12-22", false, "ate7"],
    ["2026-12-23", false, "ate30"],
    ["2027-01-14", false, "ate30"],
    ["2027-01-15", false, "em-dia"],
    [null, false, "sem-validade"],
  ] as const)("lotUrgency(%s, expirado=%s) = %s", (expiresOn, expired, expected) => {
    expect(lotUrgency(expiresOn, expired, today)).toBe(expected);
  });
});

describe("tipo e origem do movimento", () => {
  it("rótulos em português", () => {
    expect(movementKindLabel("purchase_receipt")).toBe("Compra");
    expect(movementKindLabel("sale_output")).toBe("Venda");
    expect(movementKindLabel("transfer_out")).toBe("Transferência (saída)");
    expect(movementKindLabel("coisa_nova")).toBe("coisa_nova");
  });

  it("origem com link quando a tela existe", () => {
    expect(originInfo("venda", "v1")).toEqual({ label: "Venda", to: "/dashboard/vendas?documento=v1" });
    expect(originInfo("purchase_receipt", "r1")).toMatchObject({ label: "Recebimento de compra" });
    expect(originInfo("purchase_receipt", "r1").to).toMatch(/^\/dashboard\/compras\?/u);
    // Junção da onda 7: a OS abre o detalhe da E5; a devolução abre a aba (a F1 não tem detalhe de devolução).
    expect(originInfo("ordem_servico", "o1").to).toBe("/dashboard/ordens-de-servico/o1");
    expect(originInfo("purchase_receipt", "r1").to).toBe("/dashboard/compras?aba=recebimentos&recebimento=r1");
    expect(originInfo("purchase_return", "d1")).toEqual({ label: "Devolução de compra", to: "/dashboard/compras?aba=devolucoes&devolucao=d1" });
    expect(originInfo("transferencia", "t1").to).toMatch(/^\/dashboard\/estoque\?aba=transferencias/u);
    expect(originInfo("estoque_manual", "k")).toEqual({ label: "Lançamento manual", to: null });
    expect(originInfo("algo_novo", "x")).toEqual({ label: "algo_novo", to: null });
  });
});
