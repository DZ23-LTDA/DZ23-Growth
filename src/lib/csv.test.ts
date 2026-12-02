import { describe, expect, it } from "vitest";
import { parseCsv, toCsvText } from "./csv";

describe("csv portability", () => {
  it("parses semicolon CSV, BOM and quoted delimiters", () => {
    expect(parseCsv('\uFEFFNome;E-mail;Tags\r\n"Maria; Silva";maria@example.com;vip|cliente')).toEqual([
      { nome: "Maria; Silva", e_mail: "maria@example.com", tags: "vip|cliente" },
    ]);
  });

  it("rejects unclosed quoted content", () => {
    expect(() => parseCsv('nome,email\n"Maria,maria@example.com')).toThrow("CSV_UNCLOSED_QUOTE");
  });
});


describe("toCsvText (F2-FIX5)", () => {
  it("não deixa texto virar fórmula no Excel", () => {
    const text = toCsvText([{ nome: '=HYPERLINK("x")', obs: "+1", tag: "@a", menos: "-x" }]);
    const linha = text.split("\r\n")[1];
    expect(linha).toBe(`"'=HYPERLINK(""x"")";'+1;'@a;'-x`);
  });
  it("número negativo continua número", () => {
    expect(toCsvText([{ valor: "-12,50" }]).split("\r\n")[1]).toBe('"-12,50"'.replace(/"/g, ""));
    expect(toCsvText([{ valor: -3 }]).split("\r\n")[1]).toBe("-3");
  });
});
