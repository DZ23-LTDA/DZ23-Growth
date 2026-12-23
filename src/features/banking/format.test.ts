import { describe, expect, it } from "vitest";

import { ACCOUNT_KIND_LABELS, bankName, formatCents, formatDateBR, parseMoneyInput, searchBanks, timeAgo } from "./format";

describe("dinheiro em centavos (F3-I2)", () => {
  it("formata em reais sem perder centavo", () => {
    expect(formatCents(105_827).replace(/\s/gu, " ")).toBe("R$ 1.058,27");
    expect(formatCents(-1_000).replace(/\s/gu, " ")).toBe("-R$ 10,00");
    expect(formatCents(0).replace(/\s/gu, " ")).toBe("R$ 0,00");
  });

  it("lê o que a pessoa digitou", () => {
    expect(parseMoneyInput("1.058,27")).toEqual({ cents: 105_827 });
    expect(parseMoneyInput("R$ 10,5")).toEqual({ cents: 1_050 });
    expect(parseMoneyInput("350")).toEqual({ cents: 35_000 });
    expect(parseMoneyInput("0,07")).toEqual({ cents: 7 });
  });

  it("recusa o que não é valor e avisa em português", () => {
    expect(parseMoneyInput("abc")).toEqual({ error: "Digite o valor em reais (ex.: 1.250,00)." });
    expect(parseMoneyInput("1,234")).toEqual({ error: "Use no máximo 2 casas depois da vírgula." });
    expect(parseMoneyInput("")).toEqual({ error: "Digite o valor." });
  });

  it("negativo só quando a tela permite (saldo inicial no vermelho)", () => {
    expect(parseMoneyInput("-250,00", { allowNegative: true })).toEqual({ cents: -25_000 });
    expect(parseMoneyInput("-250,00")).toEqual({ error: "O valor não pode ser negativo." });
  });

  it("vazio vale zero quando a tela permite e zero é recusado quando pede valor maior que zero", () => {
    expect(parseMoneyInput("", { allowEmpty: true })).toEqual({ cents: 0 });
    expect(parseMoneyInput("0,00", { positive: true })).toEqual({ error: "O valor precisa ser maior que zero." });
  });

  it("recusa número maior que o inteiro seguro", () => {
    expect(parseMoneyInput("99999999999999999,99")).toEqual({ error: "Valor acima do limite permitido." });
  });
});

describe("datas e tempo", () => {
  it("data pura vira dd/mm/aaaa sem mexer no fuso", () => {
    expect(formatDateBR("2026-12-03", "America/Sao_Paulo")).toBe("03/12/2026");
    expect(formatDateBR(null, "America/Sao_Paulo")).toBe("—");
  });

  it("'Atualizado há 2 horas' em palavras", () => {
    const now = new Date("2026-12-09T15:00:00.000Z");
    expect(timeAgo("2026-12-09T14:59:40.000Z", "America/Sao_Paulo", now)).toBe("agora há pouco");
    expect(timeAgo("2026-12-09T14:55:00.000Z", "America/Sao_Paulo", now)).toBe("há 5 minutos");
    expect(timeAgo("2026-12-09T14:00:00.000Z", "America/Sao_Paulo", now)).toBe("há 1 hora");
    expect(timeAgo("2026-12-09T13:00:00.000Z", "America/Sao_Paulo", now)).toBe("há 2 horas");
    expect(timeAgo("2026-12-06T15:00:00.000Z", "America/Sao_Paulo", now)).toBe("há 3 dias");
    expect(timeAgo("2026-09-01T15:00:00.000Z", "America/Sao_Paulo", now)).toBe("em 01/09/2026");
    expect(timeAgo(null, "America/Sao_Paulo", now)).toBe("nunca");
  });
});

describe("bancos (código com busca por nome)", () => {
  it("acha pelo nome, sem acento e sem caixa", () => {
    expect(searchBanks("itau").map((bank) => bank.code)).toContain("341");
    expect(searchBanks("BRASIL").map((bank) => bank.code)).toContain("001");
  });

  it("acha pelo código e o nome sai do código", () => {
    expect(searchBanks("237")[0]).toMatchObject({ code: "237" });
    expect(bankName("341")).toMatch(/Itaú/u);
    expect(bankName("999")).toBeNull();
    expect(bankName(null)).toBeNull();
  });

  it("sem texto devolve os mais usados e nunca passa de 8", () => {
    expect(searchBanks("").length).toBeLessThanOrEqual(8);
    expect(searchBanks("").length).toBeGreaterThan(0);
  });
});

describe("tipos de conta", () => {
  it("rótulos curtos e sem jargão", () => {
    expect(ACCOUNT_KIND_LABELS.corrente).toBe("Conta corrente");
    expect(ACCOUNT_KIND_LABELS.caixa).toBe("Caixa (dinheiro)");
    expect(ACCOUNT_KIND_LABELS.cartao_credito).toBe("Cartão de crédito");
  });
});
