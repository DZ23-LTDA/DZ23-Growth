import type { FinanceCategory } from "./api";

/** Profundidade máxima da árvore de categorias (a de cima conta 1), igual à do servidor. */
export const MAX_CATEGORY_DEPTH = 3;

export function depthOf(category: FinanceCategory, byId: ReadonlyMap<string, FinanceCategory>): number {
  let depth = 1;
  let current = category;
  while (current.parentId && depth <= MAX_CATEGORY_DEPTH + 1) {
    const parent = byId.get(current.parentId);
    if (!parent) break;
    depth += 1;
    current = parent;
  }
  return depth;
}
