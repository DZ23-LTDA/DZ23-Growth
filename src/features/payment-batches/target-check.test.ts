import { describe, expect, it } from "vitest";

import { checkTarget, maskTarget } from "./target-check";
import { linhaDe, PIX_KEY } from "./test-fixtures";

describe("checkTarget — mesma regra do servidor, antes de enviar (F3-I6)", () => {
  const base = { amountCents: 300_000, payOn: "2026-12-12" };

  it("boleto válido, com o valor e o vencimento certos, passa", () => {
    expect(checkTarget({ method: "boleto", target: linhaDe(300_000), ...base })).toBeNull();
  });

  it("aceita a linha com pontos e espaços", () => {
    const linha = linhaDe(300_000);
    const mascarada = `${linha.slice(0, 5)}.${linha.slice(5, 10)} ${linha.slice(10, 15)}.${linha.slice(15, 21)} ${linha.slice(21, 26)}.${linha.slice(26, 32)} ${linha[32]} ${linha.slice(33)}`;
    expect(checkTarget({ method: "boleto", target: mascarada, ...base })).toBeNull();
  });

  it("linha com dígito verificador errado é inválida", () => {
    const linha = linhaDe(300_000);
    const errada = `${linha.slice(0, 9)}${(Number(linha[9]) + 1) % 10}${linha.slice(10)}`;
    expect(checkTarget({ method: "boleto", target: errada, ...base })).toBe("Linha digitável inválida. Confira os números do boleto.");
  });

  it("valor impresso diferente do da conta diz os dois valores", () => {
    expect(checkTarget({ method: "boleto", target: linhaDe(299_999), ...base })).toBe("O valor do boleto (R$ 2.999,99) é diferente do valor da conta (R$ 3.000,00).");
  });

  it("boleto vencido antes do dia do pagamento é recusado; vencendo no dia, passa", () => {
    expect(checkTarget({ method: "boleto", target: linhaDe(300_000, "2026-12-10"), ...base })).toMatch(/Boleto vencido/u);
    expect(checkTarget({ method: "boleto", target: linhaDe(300_000, "2026-12-14"), ...base })).toBeNull();
  });

  it("vazio pede a informação", () => {
    expect(checkTarget({ method: "boleto", target: "  ", ...base })).toBe("Informe a linha digitável do boleto.");
    expect(checkTarget({ method: "pix_chave", target: "", ...base })).toBe("Informe a chave Pix do fornecedor.");
  });

  it("Pix: e-mail, CPF e chave aleatória valem; texto solto não", () => {
    expect(checkTarget({ method: "pix_chave", target: PIX_KEY, ...base })).toBeNull();
    expect(checkTarget({ method: "pix_chave", target: "529.982.247-25", ...base })).toBeNull();
    expect(checkTarget({ method: "pix_chave", target: "123e4567-e89b-12d3-a456-426614174000", ...base })).toBeNull();
    expect(checkTarget({ method: "pix_chave", target: "minha chave", ...base })).toMatch(/Chave Pix inválida/u);
  });
});

describe("maskTarget — a tela nunca mostra a chave nem a linha inteiras (F3-I6)", () => {
  it("chave Pix: mesma máscara do servidor (maskPixKey)", () => {
    expect(maskTarget("pix_chave", PIX_KEY)).toBe("fo…@exemplo.test");
    expect(maskTarget("pix_chave", "a@b.co")).toBe("…@b.co");
    expect(maskTarget("pix_chave", "52998224725")).toBe("…4725");
    expect(maskTarget("pix_chave", "123e4567-e89b-12d3-a456-426614174000")).toBe("123e…4000");
  });

  it("boleto: 5 primeiros e 6 últimos dígitos", () => {
    const linha = linhaDe(300_000);
    expect(maskTarget("boleto", linha)).toBe(`${linha.slice(0, 5)}…${linha.slice(-6)}`);
  });
});
