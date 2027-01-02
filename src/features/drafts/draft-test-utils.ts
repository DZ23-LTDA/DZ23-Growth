import { vi } from "vitest";

import { buildDraftKey, DRAFT_KEY_PREFIX, loadDraft, openDrafts, type DraftScope } from "./draft-storage";
import { importDraftKey } from "./draft-vault";

/** A chave que o servidor daria: sempre a mesma para a mesma pessoa na mesma empresa, outra para as demais. */
export async function serverDraftKey(scope: DraftScope) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([scope.tenantId, scope.companyId, scope.userId])));
  return importDraftKey(btoa(String.fromCharCode(...new Uint8Array(digest))));
}

/** A pessoa entrou nesta empresa: abre os rascunhos dela. */
export const enterDrafts = (scope: DraftScope) => openDrafts(scope, serverDraftKey);

/** O que está gravado no navegador, como quem abre as ferramentas dele vê. */
export const storedDrafts = () => Object.entries({ ...localStorage }).filter(([key]) => key.startsWith(DRAFT_KEY_PREFIX)) as Array<[string, string]>;

export const isDraftKept = (scope: DraftScope, formKey: string) => loadDraft(scope, formKey) !== null;

/** Cifrar termina um instante depois de gravar. */
export const storedDraft = (scope: DraftScope, formKey: string) => vi.waitFor(() => {
  const sealed = localStorage.getItem(buildDraftKey(scope, formKey));
  if (!sealed) throw new Error("ainda não gravado");
  return sealed;
});
