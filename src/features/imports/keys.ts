import type { ImportRowStatus } from "./api";

/** F2-G7 — chaves do TanStack Query da importação (fora de `services/queryKeys.ts`). */
export const importKeys = {
  all: ["imports"] as const,
  batch: (id: string) => ["imports", "batch", id] as const,
  rows: (id: string, status: ImportRowStatus | undefined, page: number) => ["imports", "rows", id, status ?? "todas", page] as const,
  rowsOf: (id: string) => ["imports", "rows", id] as const,
  /** F2-FIX16: o que o corte do sistema anterior não trouxe (GET /api/legacy-migration-report). */
  legacyReport: ["imports", "legacy-report"] as const,
};
