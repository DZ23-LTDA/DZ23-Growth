import { describe, expect, it } from "vitest";

import { qrFormatBits, qrInternals, qrMatrix } from "./qr";
import { PIX } from "./test-fixtures";

/** Capacidade de bytes, nível M (tabela da norma ISO 18004), versões 1 a 20. */
const CAPACITY_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666];

describe("QR Code do Pix (qr.ts)", () => {
  it("as tabelas de blocos batem com a capacidade da norma (nível M, versões 1 a 20)", () => {
    CAPACITY_M.forEach((capacity, index) => {
      expect(qrInternals.byteCapacity(index + 1), `versão ${index + 1}`).toBe(capacity);
    });
  });

  it("os bits de formato do nível M batem com a tabela da norma", () => {
    const expected = [
      "101010000010010", "101000100100101", "101111001111100", "101101101001011",
      "100010111111001", "100000011001110", "100111110010111", "100101010100000",
    ];
    expected.forEach((bits, mask) => expect(qrFormatBits(mask).toString(2).padStart(15, "0"), `máscara ${mask}`).toBe(bits));
  });

  it("gera uma matriz quadrada com os três localizadores nos cantos", () => {
    const matrix = qrMatrix(PIX);
    expect(matrix).not.toBeNull();
    const size = matrix!.length;
    expect(size).toBe(matrix![0]!.length);
    expect((size - 17) % 4).toBe(0);
    for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) {
      expect(matrix![y]![x]).toBe(true);
      expect(matrix![y + 3]![x + 3]).toBe(true);
      expect(matrix![y + 1]![x + 1]).toBe(false);
    }
  });

  it("lendo a matriz de volta (máscara, ordem dos blocos e correção de erro), sai o mesmo texto", () => {
    for (const text of ["a", "https://app.dz23.test/cobranca/x", PIX, PIX + PIX.slice(0, 120)]) {
      const matrix = qrMatrix(text)!;
      expect(qrInternals.decode(matrix), text.slice(0, 20)).toBe(text);
    }
  });

  it("acentos entram como UTF-8", () => {
    expect(qrInternals.decode(qrMatrix("Cobrança de açaí")!)).toBe("Cobrança de açaí");
  });

  it("texto maior que a maior versão aceita não vira QR (a tela cai no copia e cola)", () => {
    expect(qrMatrix("x".repeat(700))).toBeNull();
    expect(qrMatrix("")).toBeNull();
  });
});
