import { describe, expect, it } from "vitest";

import { DEFAULT_SCALE_LABEL_FORMAT, ean13CheckDigit, parseScaleLabel, quantityFromPriceLabel } from "./scale-label";

/** Monta a etiqueta SINTETICO com o dígito verificador certo. */
function label(body12: string): string {
  return `${body12}${ean13CheckDigit(body12)}`;
}

describe("etiqueta de balança EAN-13 com prefixo 2 (F5-D7, PEND-86)", () => {
  it("dígito verificador do EAN-13", () => {
    expect(ean13CheckDigit("200123001500")).toBe(8);
    expect(ean13CheckDigit("789000000001")).toBe(7);
  });

  it("formato padrão (preço): código 5 dígitos + preço 5 dígitos em centavos", () => {
    expect(parseScaleLabel(label("200123001500"))).toEqual({ productCode: "00123", kind: "preco", valueCents: 1500, weightGrams: null });
  });

  it("formato peso: o mesmo lugar traz o peso em gramas", () => {
    expect(parseScaleLabel(label("200123000750"), { ...DEFAULT_SCALE_LABEL_FORMAT, kind: "peso" }))
      .toEqual({ productCode: "00123", kind: "peso", valueCents: null, weightGrams: 750 });
  });

  it("não é etiqueta: outro prefixo, tamanho errado, letras ou dígito verificador errado", () => {
    expect(parseScaleLabel("7890000000017")).toBeNull();
    expect(parseScaleLabel("20012300150")).toBeNull();
    expect(parseScaleLabel("20012300150X8")).toBeNull();
    expect(parseScaleLabel("2001230015001")).toBeNull();
  });

  it("valor zero não é etiqueta válida", () => {
    expect(parseScaleLabel(label("200123000000"))).toBeNull();
  });

  it("etiqueta de preço vira quantidade em milésimos pelo preço do quilo (meio para o par)", () => {
    // R$ 15,00 de um produto a R$ 50,00 o kg = 0,300 kg.
    expect(quantityFromPriceLabel(1500, 5000)).toBe(300);
    // R$ 10,00 a R$ 30,00 o kg = 0,3333… → 333 milésimos.
    expect(quantityFromPriceLabel(1000, 3000)).toBe(333);
    expect(quantityFromPriceLabel(1500, 0)).toBeNull();
  });
});
