/**
 * F3-I5 — regras do editor do DRE gerencial no navegador: a mesma validação do servidor (`validateLayout`, B7) para
 * recusar antes de enviar, mais a ordem das linhas e a chave de cada linha. O servidor continua sendo quem decide.
 */
import type { DreLineDraft } from "./api";

export type LayoutProblemCode =
  | "FORMULA_UNKNOWN_KEY" | "FORMULA_CYCLE" | "CATEGORY_IN_TWO_LINES" | "KEY_DUPLICATE"
  | "LABEL_EMPTY" | "GROUPS_EMPTY" | "CATEGORIES_EMPTY" | "FORMULA_EMPTY";

export interface LayoutProblem { key: string; code: LayoutProblemCode; message: string }

const MESSAGES: Record<LayoutProblemCode, string> = {
  FORMULA_CYCLE: "A fórmula depende dela mesma, direta ou por outra linha (circular). Tire essa linha da fórmula.",
  FORMULA_UNKNOWN_KEY: "A fórmula chama uma linha que não existe. Escolha uma linha da lista.",
  CATEGORY_IN_TWO_LINES: "Uma categoria desta linha já está em outra linha. Cada categoria fica em uma linha só.",
  KEY_DUPLICATE: "Já existe outra linha com a mesma chave. Mude o nome da linha.",
  LABEL_EMPTY: "Dê um nome à linha.",
  GROUPS_EMPTY: "Escolha ao menos um grupo.",
  CATEGORIES_EMPTY: "Escolha ao menos uma categoria.",
  FORMULA_EMPTY: "Escolha ao menos uma linha para a fórmula.",
};

export const problemMessage = (code: string): string => MESSAGES[code as LayoutProblemCode] ?? "Esta linha tem um erro. Confira os campos.";

/** A linha `key` consegue chegar nela mesma seguindo as fórmulas? */
function inCycle(start: string, formulas: Map<string, string[]>): boolean {
  const seen = new Set<string>();
  const stack = [...(formulas.get(start) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next === start) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(formulas.get(next) ?? []));
  }
  return false;
}

export function validateDraftLayout(lines: readonly DreLineDraft[]): LayoutProblem[] {
  const problems: Array<LayoutProblem & { index: number }> = [];
  const add = (index: number, code: LayoutProblemCode) => problems.push({ index, key: lines[index]!.key, code, message: MESSAGES[code] });

  const keys = new Set(lines.map((line) => line.key));
  const formulas = new Map<string, string[]>();
  for (const line of lines) if (line.kind === "formula" && line.formula) formulas.set(line.key, line.formula.terms.map((term) => term.key).filter((key) => keys.has(key)));

  const seenKeys = new Set<string>();
  const seenCategories = new Set<string>();
  lines.forEach((line, index) => {
    if (line.label.trim() === "") add(index, "LABEL_EMPTY");
    if (seenKeys.has(line.key)) add(index, "KEY_DUPLICATE");
    seenKeys.add(line.key);

    if (line.kind === "grupos" && (line.dreGroups ?? []).length === 0) add(index, "GROUPS_EMPTY");
    if (line.kind === "categorias") {
      const ids = line.categoryIds ?? [];
      if (ids.length === 0) add(index, "CATEGORIES_EMPTY");
      if (ids.some((id) => seenCategories.has(id))) add(index, "CATEGORY_IN_TWO_LINES");
      ids.forEach((id) => seenCategories.add(id));
    }
    if (line.kind === "formula") {
      const terms = line.formula?.terms ?? [];
      if (terms.length === 0) add(index, "FORMULA_EMPTY");
      if (terms.some((term) => !keys.has(term.key))) add(index, "FORMULA_UNKNOWN_KEY");
      if (inCycle(line.key, formulas)) add(index, "FORMULA_CYCLE");
    }
  });
  return problems.map(({ index: _index, ...problem }) => problem);
}

/** Troca a linha de lugar com a vizinha; nas pontas devolve a mesma lista. */
export function moveLine<T>(lines: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (index < 0 || index >= lines.length || target < 0 || target >= lines.length) return lines as T[];
  const next = [...lines];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** Move a linha `from` para a posição `to` (arrastar). */
export function reorderLine<T>(lines: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= lines.length || to >= lines.length) return lines as T[];
  const next = [...lines];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

const KEY_MAX = 40;

/** "(−) Pró-labore" → "pro_labore" (até 40 letras minúsculas, números ou _). */
export function slugKey(label: string): string {
  const slug = label
    .normalize("NFD").replace(/[̀-ͯ]/gu, "")
    .toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "")
    .slice(0, KEY_MAX).replace(/_+$/u, "");
  return slug === "" ? "linha" : slug;
}

/** Chave que ainda não existe no modelo: acrescenta `_2`, `_3`… quando o nome se repete. */
export function uniqueKey(label: string, existing: readonly string[]): string {
  const base = slugKey(label);
  if (!existing.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, KEY_MAX - suffix.length)}${suffix}`;
    if (!existing.includes(candidate)) return candidate;
  }
}
