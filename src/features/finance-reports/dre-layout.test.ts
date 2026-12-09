import { describe, expect, it } from "vitest";

import type { DreLineDraft } from "./api";
import { moveLine, slugKey, uniqueKey, validateDraftLayout } from "./dre-layout";
import { CAT_ALUGUEL, CAT_VENDAS, DEFAULT_LINES } from "./test-fixtures";

const line = (key: string, extra: Partial<DreLineDraft> = {}): DreLineDraft => ({
  key, label: key, kind: "grupos", dreGroups: ["receita_bruta"], categoryIds: null, formula: null, showPercent: false, ...extra,
});
const formula = (key: string, keys: string[]): DreLineDraft =>
  line(key, { kind: "formula", dreGroups: null, formula: { op: "soma", terms: keys.map((term) => ({ key: term, sign: 1 as const })) } });

describe("validateDraftLayout (mesma regra do servidor, antes de enviar)", () => {
  it("o modelo padrão é válido", () => {
    expect(validateDraftLayout(DEFAULT_LINES)).toEqual([]);
  });

  it("fórmula circular: a linha que chama ela mesma e as duas que se chamam", () => {
    const self = validateDraftLayout([line("a"), formula("b", ["b"])]);
    expect(self).toEqual([expect.objectContaining({ key: "b", code: "FORMULA_CYCLE" })]);
    expect(self[0]!.message).toMatch(/circular/i);

    const pair = validateDraftLayout([line("a"), formula("b", ["c"]), formula("c", ["b"])]);
    expect(pair.map((p) => `${p.key}:${p.code}`).sort()).toEqual(["b:FORMULA_CYCLE", "c:FORMULA_CYCLE"]);
  });

  it("fórmula que chama uma linha que não existe", () => {
    const problems = validateDraftLayout([line("a"), formula("b", ["a", "fantasma"])]);
    expect(problems).toEqual([expect.objectContaining({ key: "b", code: "FORMULA_UNKNOWN_KEY" })]);
    expect(problems[0]!.message).toMatch(/não existe/i);
  });

  it("chave repetida e categoria em duas linhas", () => {
    expect(validateDraftLayout([line("a"), line("a")]).map((p) => p.code)).toContain("KEY_DUPLICATE");
    const twice = validateDraftLayout([
      line("a", { kind: "categorias", dreGroups: null, categoryIds: [CAT_ALUGUEL] }),
      line("b", { kind: "categorias", dreGroups: null, categoryIds: [CAT_ALUGUEL, CAT_VENDAS] }),
    ]);
    expect(twice).toEqual([expect.objectContaining({ key: "b", code: "CATEGORY_IN_TWO_LINES" })]);
  });

  it("linha sem nome, grupos vazios, categorias vazias e fórmula vazia pedem o que falta", () => {
    const problems = validateDraftLayout([
      line("a", { label: "  " }),
      line("b", { dreGroups: [] }),
      line("c", { kind: "categorias", dreGroups: null, categoryIds: [] }),
      line("d", { kind: "formula", dreGroups: null, formula: { op: "soma", terms: [] } }),
    ]);
    expect(problems.map((p) => `${p.key}:${p.code}`)).toEqual(["a:LABEL_EMPTY", "b:GROUPS_EMPTY", "c:CATEGORIES_EMPTY", "d:FORMULA_EMPTY"]);
  });
});

describe("ordem das linhas", () => {
  it("moveLine troca com a vizinha e não passa das pontas", () => {
    const lines = [line("a"), line("b"), line("c")];
    expect(moveLine(lines, 1, -1).map((l) => l.key)).toEqual(["b", "a", "c"]);
    expect(moveLine(lines, 1, 1).map((l) => l.key)).toEqual(["a", "c", "b"]);
    expect(moveLine(lines, 0, -1)).toBe(lines);
    expect(moveLine(lines, 2, 1)).toBe(lines);
  });
});

describe("chave da linha", () => {
  it("vem do nome, sem acento, em minúsculas e até 40 letras", () => {
    expect(slugKey("Despesas com Pessoal")).toBe("despesas_com_pessoal");
    expect(slugKey("(−) Pró-labore")).toBe("pro_labore");
    expect(slugKey("   ")).toBe("linha");
    expect(slugKey("x".repeat(60))).toHaveLength(40);
  });
  it("não repete uma chave que já existe", () => {
    expect(uniqueKey("Receita bruta", ["receita_bruta"])).toBe("receita_bruta_2");
    expect(uniqueKey("Receita bruta", ["receita_bruta", "receita_bruta_2"])).toBe("receita_bruta_3");
    expect(uniqueKey("Outra", ["receita_bruta"])).toBe("outra");
  });
});
