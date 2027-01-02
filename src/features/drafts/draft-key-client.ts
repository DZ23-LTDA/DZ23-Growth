import { runtime } from "@/config/runtime";
import { api } from "@/lib/api";

import type { DraftScope } from "./draft-storage";
import { importDraftKey, type DraftKey } from "./draft-vault";

/** Pede ao servidor a chave dos rascunhos da sessão. De outra pessoa ou de outra empresa (troca no meio do pedido), não serve. */
export async function fetchDraftKey(scope: DraftScope): Promise<DraftKey | null> {
  if (!runtime.USE_REST_API) return null;
  const raw = await api.get<unknown>("/api/auth/draft-key", { skipGlobalErrorHandler: true, retry: false });
  const { data } = raw as { data?: { companyId?: string; userId?: string; key?: string } };
  if (!data?.key || data.companyId !== scope.companyId || data.userId !== scope.userId) return null;
  return importDraftKey(data.key);
}
