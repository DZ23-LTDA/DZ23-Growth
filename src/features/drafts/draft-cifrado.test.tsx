import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext } from "@/contexts/tenant-context";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import { useAuthStore } from "@/stores/authStore";
import type { Tenant } from "@/types/tenant";

import { fetchDraftKey } from "./draft-key-client";
import { buildDraftKey, clearDrafts, DRAFT_TTL_MS, DRAFTS_OPENED_EVENT, loadDraft, lockDrafts, openDrafts, pendingDraftWrites, purgeExpiredDrafts, saveDraft, type DraftScope } from "./draft-storage";
import { enterDrafts, serverDraftKey, storedDraft, storedDrafts } from "./draft-test-utils";
import { DraftRestoredNotice } from "./DraftFormGuard";
import { useDraftForm } from "./useDraftForm";

vi.mock("./draft-key-client", () => ({ fetchDraftKey: vi.fn() }));

/* SEG-13: o que a pessoa preenchia só existe no navegador fechado com a chave que o servidor entrega a ela, naquela empresa, depois do login. */
const ana: DraftScope = { tenantId: "t", companyId: "c", userId: "ana" };
const FORM = "vendas:novo:venda";
const venda = { partyName: "Maria Cliente SINTETICA", notes: "fone do cliente 11999990000", items: [] };
const raw = () => storedDrafts().map(([, value]) => value).join("");
const enterAs = (id: string) => useAuthStore.setState({ user: { id } as never, sessionId: `s-${id}`, accessToken: "x" } as never);
const settled = () => vi.waitFor(() => expect(pendingDraftWrites()).toBe(0));

async function typed(scope = ana) {
  await enterDrafts(scope);
  saveDraft(scope, FORM, venda);
  await storedDraft(scope, FORM);
}

describe("SEG-13 rascunho no navegador", () => {
  beforeEach(() => {
    useAuthStore.setState({ user: null, sessionId: null, accessToken: null } as never);
    vi.mocked(fetchDraftKey).mockReset().mockImplementation(serverDraftKey);
  });

  it("com a sessão aberta ou encerrada pelo servidor, nada do que foi preenchido é legível; a mesma pessoa recupera ao entrar", async () => {
    enterAs("ana");
    await typed();
    expect(raw()).not.toMatch(/Maria|11999990000|partyName/u);
    expect(useAuthStore.getState().endedByServer()).toBe(1);
    await settled();
    expect(raw()).not.toBe("");
    expect(raw()).not.toMatch(/Maria|11999990000|partyName/u);
    expect(loadDraft(ana, FORM)).toBeNull();
    enterAs("ana");
    await enterDrafts(ana);
    expect(loadDraft(ana, FORM)?.values).toEqual(venda);
  });

  it("a chave de outra empresa, de outra pessoa ou de outro formulário não abre", async () => {
    await typed();
    const sealed = await storedDraft(ana, FORM);
    lockDrafts();
    for (const other of [{ ...ana, companyId: "outra" }, { ...ana, userId: "bia" }, { ...ana, tenantId: "outro" }]) {
      localStorage.setItem(buildDraftKey(other, FORM), sealed);
      await enterDrafts(other);
      expect(loadDraft(other, FORM)).toBeNull();
      expect(localStorage.getItem(buildDraftKey(other, FORM))).toBeNull();
    }
    localStorage.setItem(buildDraftKey(ana, "clientes:novo"), sealed);
    await enterDrafts(ana);
    expect(loadDraft(ana, "clientes:novo")).toBeNull();
    expect(loadDraft(ana, FORM)?.values).toEqual(venda);
  });

  it("a hora em claro não estica o prazo: mexida, o rascunho não abre", async () => {
    await typed();
    const sealed = JSON.parse(await storedDraft(ana, FORM)) as { at: number };
    lockDrafts();
    localStorage.setItem(buildDraftKey(ana, FORM), JSON.stringify({ ...sealed, at: sealed.at + 1 }));
    await enterDrafts(ana);
    expect(loadDraft(ana, FORM)).toBeNull();
  });

  it("vencido sai ao abrir o sistema e de hora em hora, sem ninguém entrar; o que não está cifrado também", async () => {
    await typed();
    lockDrafts();
    localStorage.setItem(buildDraftKey(ana, "versao-antiga"), JSON.stringify({ version: 1, savedAt: Date.now(), values: venda }));
    purgeExpiredDrafts();
    expect(storedDrafts().map(([key]) => key)).toEqual([buildDraftKey(ana, FORM)]);
    vi.useFakeTimers({ now: Date.now() });
    const off = installSessionCacheGuard();
    try {
      expect(storedDrafts()).toHaveLength(1);
      vi.advanceTimersByTime(DRAFT_TTL_MS + 60 * 60 * 1000);
      expect(storedDrafts()).toEqual([]);
    } finally {
      off();
      vi.useRealTimers();
    }
  });

  it("outra pessoa que entra apaga, mesmo o que ainda estava sendo gravado", async () => {
    const off = installSessionCacheGuard();
    try {
      enterAs("ana");
      await enterDrafts(ana);
      saveDraft(ana, FORM, venda);
      useAuthStore.getState().endedByServer();
      enterAs("bia");
      await settled();
      await new Promise((done) => { setTimeout(done, 20); });
      expect(storedDrafts()).toEqual([]);
    } finally { off(); }
  });

  it("apagar com a gravação em andamento não a deixa voltar, e a chave que chega depois do fim da sessão não abre nada", async () => {
    await enterDrafts(ana);
    saveDraft(ana, FORM, venda);
    clearDrafts();
    await new Promise((done) => { setTimeout(done, 20); });
    expect(storedDrafts()).toEqual([]);

    saveDraft(ana, FORM, venda);
    await storedDraft(ana, FORM);
    lockDrafts();
    let deliver!: () => void;
    const late = openDrafts(ana, (scope) => new Promise((resolve) => { deliver = () => resolve(serverDraftKey(scope)); }));
    lockDrafts();
    deliver();
    await late;
    expect(loadDraft(ana, FORM)).toBeNull();
    saveDraft(ana, FORM, { partyName: "depois do fim" });
    expect(loadDraft(ana, FORM)).toBeNull();
  });

  it("a sessão que acaba com os rascunhos já sendo decifrados não deixa nada na memória, nem a chave, nem o aviso de que abriram", async () => {
    await typed();
    lockDrafts();
    const sealed = localStorage.getItem(buildDraftKey(ana, FORM));
    const opened = vi.fn();
    window.addEventListener(DRAFTS_OPENED_EVENT, opened);
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const reading = vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      const plain = await decrypt(...args);
      lockDrafts();
      return plain;
    });
    try {
      await enterDrafts(ana);
      expect(reading).toHaveBeenCalledTimes(1);
      expect(loadDraft(ana, FORM)).toBeNull();
      expect(opened).not.toHaveBeenCalled();
      // Sem a chave na memória, o que se digitar agora não chega ao navegador, e o que já estava lá continua como estava.
      saveDraft(ana, FORM, { partyName: "depois do fim" });
      await settled();
      expect(localStorage.getItem(buildDraftKey(ana, FORM))).toBe(sealed);
      // A próxima entrada abre de novo, do que ficou cifrado.
      await enterDrafts(ana);
      expect(loadDraft(ana, FORM)?.values).toEqual(venda);
    } finally {
      reading.mockRestore();
      window.removeEventListener(DRAFTS_OPENED_EVENT, opened);
    }
  });

  it("sem a chave do servidor nada vai para o navegador, e não se promete que ficou", async () => {
    enterAs("ana");
    await openDrafts(ana, () => Promise.reject(new Error("sem rede")));
    saveDraft(ana, FORM, venda);
    expect(loadDraft(ana, FORM)?.values).toEqual(venda);
    expect(storedDrafts()).toEqual([]);
    // A rede voltou: o que estava na memória passa a ficar, cifrado.
    await enterDrafts(ana);
    await storedDraft(ana, FORM);
    expect(raw()).not.toContain("Maria");
    lockDrafts();
    localStorage.clear();
    await openDrafts(ana, () => Promise.resolve(null));
    saveDraft(ana, FORM, venda);
    expect(useAuthStore.getState().endedByServer()).toBe(0);
  });

  it("outra aba salvou ou descartou: esta não oferece mais o rascunho; gravou: esta recupera", async () => {
    const off = installSessionCacheGuard();
    try {
      await typed();
      const key = buildDraftKey(ana, FORM);
      const sealed = await storedDraft(ana, FORM);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: null }));
      expect(loadDraft(ana, FORM)).toBeNull();
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: sealed }));
      await vi.waitFor(() => expect(loadDraft(ana, FORM)?.values).toEqual(venda));
    } finally { off(); }
  });

  const tenant = { company: { id: "c" }, workspace: { id: "t", companyId: "c" }, membership: { userId: "ana", companyId: "c", workspaceId: "t" } } as unknown as Tenant;
  const context = { tenant, tenants: [tenant], switchTenant: async () => undefined };
  function Sale() {
    const form = useDraftForm({ formKey: FORM, initial: { partyName: "", notes: "" } });
    return <><DraftRestoredNotice form={form} /><input aria-label="Cliente" value={form.values.partyName} onChange={(event) => form.setValues((v) => ({ ...v, partyName: event.target.value }))} /></>;
  }

  it("sair da tela com a gravação em andamento e voltar logo: o que foi digitado está lá, e a última versão termina de gravar", async () => {
    await enterDrafts(ana);
    for (const name of ["Maria", "Maria Cliente", "Maria Cliente SINTETICA"]) {
      const view = render(<TenantContext.Provider value={context}><Sale /></TenantContext.Provider>);
      fireEvent.change(screen.getByLabelText("Cliente"), { target: { value: name } });
      view.unmount();
      expect(pendingDraftWrites()).toBe(1);
      const back = render(<TenantContext.Provider value={context}><Sale /></TenantContext.Provider>);
      expect(screen.getByLabelText("Cliente")).toHaveValue(name);
      back.unmount();
    }
    await settled();
    lockDrafts();
    await enterDrafts(ana);
    expect(loadDraft(ana, FORM)?.values).toMatchObject({ partyName: "Maria Cliente SINTETICA" });
  });

  it("a aba que sai da frente ou fecha grava na hora, cifrado, sem esperar o 1 s; ao recarregar, volta", async () => {
    await enterDrafts(ana);
    const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const view = render(<TenantContext.Provider value={context}><Sale /></TenantContext.Provider>);
    for (const [name, leave] of [
      ["Maria", () => { visible.mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); }],
      ["Maria Cliente", () => window.dispatchEvent(new Event("pagehide"))],
    ] as const) {
      fireEvent.change(screen.getByLabelText("Cliente"), { target: { value: name } });
      expect(pendingDraftWrites()).toBe(0);
      leave();
      expect(pendingDraftWrites()).toBe(1);
      await settled();
      expect(raw()).not.toContain("Maria");
    }
    lockDrafts();
    await enterDrafts(ana);
    expect(loadDraft(ana, FORM)?.values).toMatchObject({ partyName: "Maria Cliente" });
    view.unmount();
  });

  function DatedSale({ today }: { today: string }) {
    const form = useDraftForm({ formKey: FORM, initial: { partyName: "", date: "" } });
    const { setValues, rebase } = form;
    useEffect(() => {
      if (!today) return;
      setValues((v) => ({ ...v, date: v.date || today }));
      rebase();
    }, [today, setValues, rebase]);
    return <><DraftRestoredNotice form={form} /><input aria-label="Cliente" value={form.values.partyName} readOnly /><input aria-label="Data" value={form.values.date} readOnly /></>;
  }

  it("a tela que se preenche sozinha (o dia de hoje) antes de a chave chegar não apaga o rascunho guardado nem perde o dia", async () => {
    let deliver!: () => void;
    vi.mocked(fetchDraftKey).mockImplementation((scope) => new Promise((resolve) => { deliver = () => resolve(serverDraftKey(scope)); }));
    const fresh = render(<TenantContext.Provider value={context}><DatedSale today="2027-01-02" /></TenantContext.Provider>);
    act(() => deliver());
    await act(() => openDrafts(ana, fetchDraftKey));
    expect(screen.getByLabelText("Data")).toHaveValue("2027-01-02");
    fresh.unmount();

    await typed();
    lockDrafts();
    render(<TenantContext.Provider value={context}><DatedSale today="2027-01-02" /></TenantContext.Provider>);
    expect(storedDrafts()).toHaveLength(1);
    act(() => deliver());
    await waitFor(() => expect(screen.getByLabelText("Cliente")).toHaveValue(venda.partyName));
    expect(screen.getByText("Recuperamos o que você estava preenchendo")).toBeInTheDocument();
  });

  it("formulário que abre antes de a chave chegar recupera o rascunho quando ela chega; se a pessoa já digita, fica o que ela digita", async () => {
    await typed();
    lockDrafts();
    let deliver!: () => void;
    vi.mocked(fetchDraftKey).mockImplementation((scope) => new Promise((resolve) => { deliver = () => resolve(serverDraftKey(scope)); }));
    const view = render(<TenantContext.Provider value={context}><Sale /></TenantContext.Provider>);
    expect(screen.getByLabelText("Cliente")).toHaveValue("");
    expect(storedDrafts()).toHaveLength(1);
    act(() => deliver());
    await waitFor(() => expect(screen.getByLabelText("Cliente")).toHaveValue(venda.partyName));
    expect(screen.getByText("Recuperamos o que você estava preenchendo")).toBeInTheDocument();
    view.unmount();
    await settled();

    lockDrafts();
    render(<TenantContext.Provider value={context}><Sale /></TenantContext.Provider>);
    fireEvent.change(screen.getByLabelText("Cliente"), { target: { value: "Digitando agora" } });
    act(() => deliver());
    await new Promise((done) => { setTimeout(done, 30); });
    expect(screen.getByLabelText("Cliente")).toHaveValue("Digitando agora");
  });
});
