/**
 * F4-I3 — chaves do TanStack Query de "emitir nota". Todas levam o id da empresa: trocar de empresa não mostra dado da
 * anterior. O prefixo é próprio (`fiscal-issue`) para não esbarrar nas chaves da lista de notas.
 */
import { originKey, type IssueDocumentType, type IssueOrigin } from "./api";

export const issueKeys = {
  all: (companyId: string) => ["fiscal-issue", companyId] as const,
  /** `key` = `originKey(origin)`. */
  origin: (companyId: string, key: string) => ["fiscal-issue", companyId, "origin", key] as const,
  preview: (companyId: string, origin: IssueOrigin, type: IssueDocumentType, nonce: number) =>
    ["fiscal-issue", companyId, "preview", originKey(origin), type, nonce] as const,
  document: (companyId: string, id: string) => ["fiscal-issue", companyId, "document", id] as const,
};
