import type { MatchState } from "./api";

/**
 * F5-D7 — chaves do TanStack Query da conciliação de cartões (empresa na 2ª posição). A prévia da baixa fica fora do prefixo
 * `card-reconciliation`: confirmar refaz as listas sem trocar a prévia que a pessoa confere.
 */
export const cardReconKeys = {
  all: (companyId: string) => ["card-reconciliation", companyId] as const,
  files: (companyId: string) => ["card-reconciliation", companyId, "files"] as const,
  file: (companyId: string, fileId: string) => ["card-reconciliation", companyId, "file", fileId] as const,
  matches: (companyId: string, fileId: string, state: MatchState | "todos") => ["card-reconciliation", companyId, "matches", fileId, state] as const,
};
