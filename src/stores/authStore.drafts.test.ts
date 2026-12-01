import { beforeEach, describe, expect, it } from "vitest";

import { loadDraft, saveDraft } from "@/features/drafts/draft-storage";
import { useAuthStore } from "@/stores/authStore";

/*
 * F1-FIX3 item 11 (auditoria Codex, BAIXO): ao sair, os rascunhos de formulário não podem ficar no
 * navegador (computador compartilhado). `useAuthStore.clear()` é o ponto único por onde passam o
 * logout (AuthContext.signOut), a sessão que expira ou é revogada (renovação recusada) e a tela
 * "Sessão expirada"; é ali que os rascunhos são apagados.
 */
const scopeA = { tenantId: "tenant-a", companyId: "company-a", userId: "user-1" };
const scopeB = { tenantId: "tenant-b", companyId: "company-b", userId: "user-2" };

describe("rascunhos saem junto com a sessão (F1-FIX3 item 11)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("clear() da sessão (logout ou sessão expirada) apaga todos os rascunhos do navegador", () => {
    saveDraft(scopeA, "contato:novo", { name: "Cliente em digitação" });
    saveDraft(scopeB, "produto:novo", { name: "Produto em digitação" });
    expect(loadDraft(scopeA, "contato:novo")).not.toBeNull();

    useAuthStore.getState().clear();

    expect(loadDraft(scopeA, "contato:novo")).toBeNull();
    expect(loadDraft(scopeB, "produto:novo")).toBeNull();
    expect(Object.keys(localStorage).filter((key) => key.startsWith("dz23:draft:"))).toEqual([]);
  });

  it("não mexe no que não é rascunho", () => {
    localStorage.setItem("dz23.preferencia-qualquer", "1");
    saveDraft(scopeA, "contato:novo", { name: "x" });
    useAuthStore.getState().clear();
    expect(localStorage.getItem("dz23.preferencia-qualquer")).toBe("1");
  });
});
