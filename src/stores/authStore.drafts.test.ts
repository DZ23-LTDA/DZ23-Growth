import { beforeEach, describe, expect, it } from "vitest";

import { loadDraft, saveDraft } from "@/features/drafts/draft-storage";
import { enterDrafts, storedDraft, storedDrafts } from "@/features/drafts/draft-test-utils";
import { useAuthStore } from "@/stores/authStore";

/*
 * F1-FIX3 item 11 (auditoria Codex, BAIXO): ao sair, os rascunhos de formulário não podem ficar no
 * navegador (computador compartilhado): `useAuthStore.clear()`, por onde passa o logout (AuthContext.signOut), apaga todos.
 * SEG-13: quando é o servidor que encerra a sessão (`endedByServer`), a pessoa não pediu para sair: o rascunho dela fica, só dela.
 */
const scopeA = { tenantId: "tenant-a", companyId: "company-a", userId: "user-1" };
const scopeB = { tenantId: "tenant-b", companyId: "company-b", userId: "user-2" };

describe("rascunhos saem junto com a sessão (F1-FIX3 item 11)", () => {
  beforeEach(async () => {
    await enterDrafts(scopeA);
    await enterDrafts(scopeB);
  });

  it("clear() da sessão (logout) apaga todos os rascunhos do navegador", () => {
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

  it("sessão encerrada pelo servidor: fica só o rascunho da própria pessoa, com o que foi digitado por último", async () => {
    useAuthStore.setState({ user: { id: "user-1" } as never });
    saveDraft(scopeA, "contato:novo", { name: "Cliente em digitação" });
    saveDraft(scopeB, "produto:novo", { name: "De outra pessoa" });
    const flushed = () => saveDraft(scopeA, "contato:novo", { name: "Cliente em digitação, até a última letra" });
    window.addEventListener("dz23:drafts-flush", flushed, { once: true });

    expect(useAuthStore.getState().endedByServer()).toBe(1);

    expect(useAuthStore.getState().user).toBeNull();
    expect(localStorage.getItem("dz23.auth")).toBeNull();
    // Até a pessoa entrar de novo, nem o programa lê.
    expect(loadDraft(scopeA, "contato:novo")).toBeNull();
    await storedDraft(scopeA, "contato:novo");
    expect(storedDrafts()).toHaveLength(1);
    expect(storedDrafts()[0]![1]).not.toMatch(/Cliente|digita/u);
    await enterDrafts(scopeA);
    expect(loadDraft(scopeA, "contato:novo")?.values).toEqual({ name: "Cliente em digitação, até a última letra" });
  });
});
