import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { apiMock, routeApi } from "@/test/parties";
import { TenantContext } from "@/contexts/tenant-context";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import { useAuthStore } from "@/stores/authStore";
import { fetchDraftKey } from "@/features/drafts/draft-key-client";
import { loadDraft, lockDrafts, openDrafts, pendingDraftWrites, saveDraft, type DraftScope } from "@/features/drafts/draft-storage";
import { serverDraftKey, storedDrafts } from "@/features/drafts/draft-test-utils";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import type { UseAccessResult } from "@/features/access/useAccess";
import type { Tenant } from "@/types/tenant";

import { TitleForm } from "./TitleForm";
import { financeRoutes, newFake, renderFinance } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown as UseAccessResult } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: () => <p>h</p> }));
vi.mock("@/features/drafts/draft-key-client", () => ({ fetchDraftKey: vi.fn() }));

const mockedApi = apiMock(api);
const scopeOf = (id: string, company = "c"): DraftScope => ({ tenantId: "t", companyId: company, userId: id });
const ctxOf = (scope: DraftScope) => {
  const tenant = { company: { id: scope.companyId, name: "E" }, workspace: { id: "t", companyId: scope.companyId }, membership: { userId: scope.userId, companyId: scope.companyId, workspaceId: "t" } } as unknown as Tenant;
  return { tenant, tenants: [tenant], switchTenant: async () => undefined };
};
const settled = () => vi.waitFor(() => expect(pendingDraftWrites()).toBe(0));
const wait = (ms: number) => act(() => new Promise<void>((done) => { setTimeout(done, ms); }));
let releaseSettings: () => void = () => undefined;
let releaseKey: () => void = () => undefined;
const lateKey = () => vi.mocked(fetchDraftKey).mockImplementation((scope) => new Promise((resolve) => { releaseKey = () => resolve(serverDraftKey(scope)); }));

beforeEach(() => {
  mocks.access.current = fakeAccess();
  for (const fn of Object.values(mockedApi)) fn.mockReset();
  routeApi(mockedApi, financeRoutes(newFake()));
  const original = mockedApi.get.getMockImplementation()!;
  mockedApi.get.mockImplementation(async (path: string, arg?: unknown) => {
    if (path === "/api/finance/settings") {
      await new Promise<void>((resolve) => { releaseSettings = resolve; });
      return { success: true, data: { settings: { defaultFineBp: 300, defaultInterestMonthlyBp: 150 } } };
    }
    return original(path, arg);
  });
  vi.mocked(fetchDraftKey).mockReset().mockImplementation(serverDraftKey);
  useAuthStore.setState({ user: null, sessionId: null, accessToken: null } as never);
});

const title = (scope = scopeOf("ana"), onOpenChange = vi.fn()) => ({
  onOpenChange,
  ...renderFinance(<TenantContext.Provider value={ctxOf(scope)}><TitleForm direction="pagar" open onOpenChange={onOpenChange} /></TenantContext.Provider>),
});

describe("rascunho do título: multa e juros padrão", () => {
  it("padrão que chega não conta como edição: fecha sem perguntar e nada é gravado", async () => {
    const user = userEvent.setup();
    const view = title();
    await screen.findByLabelText("Multa (%)");
    await wait(50);
    releaseSettings();
    await waitFor(() => expect(screen.getByLabelText("Multa (%)")).toHaveValue("3"));
    await wait(1300);
    expect(storedDrafts()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(view.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("padrão antes da chave: o rascunho guardado volta, com a multa que a pessoa tinha posto", async () => {
    const first = title();
    fireEvent.change(await screen.findByLabelText("Descrição"), { target: { value: "ALUGUEL SINTETICO" } });
    await wait(30);
    releaseSettings();
    await waitFor(() => expect(screen.getByLabelText("Multa (%)")).toHaveValue("3"));
    fireEvent.change(screen.getByLabelText("Multa (%)"), { target: { value: "7" } });
    first.unmount();
    await settled();
    expect(storedDrafts()).toHaveLength(1);
    expect(JSON.stringify(storedDrafts())).not.toContain("ALUGUEL");
    lockDrafts();
    lateKey();
    title();
    await wait(30);
    releaseSettings();
    await waitFor(() => expect(screen.getByLabelText("Multa (%)")).toHaveValue("3"));
    await wait(1300);
    expect(storedDrafts()).toHaveLength(1);
    await act(async () => { releaseKey(); });
    await waitFor(() => expect(screen.getByLabelText("Descrição")).toHaveValue("ALUGUEL SINTETICO"));
    expect(screen.getByLabelText("Multa (%)")).toHaveValue("7");
  });

  it("pessoa que já digitou e recebe o padrão continua com edição: pergunta antes de fechar", async () => {
    const user = userEvent.setup();
    title();
    fireEvent.change(await screen.findByLabelText("Descrição"), { target: { value: "X" } });
    await wait(30);
    releaseSettings();
    await waitFor(() => expect(screen.getByLabelText("Multa (%)")).toHaveValue("3"));
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });
});

describe("rascunho: isolamento e fim de sessão", () => {
  async function guardar(scope: DraftScope) {
    await openDrafts(scope, serverDraftKey);
    saveDraft(scope, "financeiro:novo:pagar", { description: "SEGREDO DE ANA" });
    await settled();
    lockDrafts();
  }
  for (const [nome, outro] of [["outra pessoa", scopeOf("bia")], ["outra empresa", scopeOf("ana", "c2")]] as const) {
    it(`${nome}: a chave que chega depois do preenchimento não mostra o rascunho alheio`, async () => {
      await guardar(scopeOf("ana"));
      lateKey();
      title(outro);
      await wait(30);
      releaseSettings();
      await waitFor(() => expect(screen.getByLabelText("Multa (%)")).toHaveValue("3"));
      await act(async () => { releaseKey(); });
      await wait(100);
      expect(screen.getByLabelText("Descrição")).toHaveValue("");
      expect(loadDraft(outro, "financeiro:novo:pagar")).toBeNull();
    });
  }

  function Form() {
    const form = useDraftForm({ formKey: "k", initial: { nome: "" } });
    return <><input aria-label="Nome" value={form.values.nome} onChange={(e) => form.setValues({ nome: e.target.value })} /><button onClick={form.clearOnSave}>salvou</button><button onClick={form.discardDraft}>descartou</button></>;
  }
  const mount = (scope = scopeOf("ana")) => render(<TenantContext.Provider value={ctxOf(scope)}><Form /></TenantContext.Provider>);
  const hide = () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); window.dispatchEvent(new Event("pagehide")); });
  };
  const type = (v: string) => fireEvent.change(screen.getByLabelText("Nome"), { target: { value: v } });

  for (const botao of ["salvou", "descartou"]) {
    it(`${botao} com a gravação em andamento, depois esconder: nada volta`, async () => {
      await openDrafts(scopeOf("ana"), serverDraftKey);
      const view = mount();
      type("Maria");
      hide();
      expect(pendingDraftWrites()).toBe(1);
      fireEvent.click(screen.getByText(botao));
      hide();
      await settled();
      await wait(1200);
      hide();
      view.unmount();
      await wait(50);
      expect(storedDrafts()).toEqual([]);
    });
  }

  it("sem chave, esconder a aba não deixa nada no navegador, nem em claro", async () => {
    vi.mocked(fetchDraftKey).mockResolvedValue(null);
    mount();
    await wait(20);
    type("Maria");
    hide();
    await wait(1200);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("Maria");
    expect(storedDrafts()).toEqual([]);
  });

  it("sair por conta própria com a tela aberta e esconder depois: apagado e não volta; outra conta entra e não vê", async () => {
    const off = installSessionCacheGuard();
    try {
      useAuthStore.setState({ user: { id: "ana" }, sessionId: "s", accessToken: "x" } as never);
      await openDrafts(scopeOf("ana"), serverDraftKey);
      const view = mount();
      type("Maria");
      hide();
      act(() => useAuthStore.getState().clear());
      hide();
      await wait(1200);
      view.unmount();
      await wait(50);
      expect(storedDrafts()).toEqual([]);
    } finally { off(); }
  });

  it("sessão encerrada pelo servidor; outra pessoa entra e esconde a aba: o de Ana some e não aparece", async () => {
    const off = installSessionCacheGuard();
    try {
      useAuthStore.setState({ user: { id: "ana" }, sessionId: "s", accessToken: "x" } as never);
      await openDrafts(scopeOf("ana"), serverDraftKey);
      const view = mount();
      type("Maria");
      hide();
      act(() => { useAuthStore.getState().endedByServer(); });
      view.unmount();
      await settled();
      expect(storedDrafts()).toHaveLength(1);
      act(() => useAuthStore.setState({ user: { id: "bia" }, sessionId: "s2", accessToken: "y" } as never));
      lateKey();
      mount(scopeOf("bia"));
      hide();
      await act(async () => { releaseKey(); });
      await wait(50);
      expect(screen.getByLabelText("Nome")).toHaveValue("");
      expect(storedDrafts()).toEqual([]);
    } finally { off(); }
  });
});

describe("rascunho: pedidos da chave", () => {
  function Inline() {
    const form = useDraftForm({ formKey: "k", initial: { nome: "" }, sensitiveFields: ["nome"] });
    const [, tick] = useState(0);
    return <><input aria-label="Nome" value={form.values.nome} onChange={(e) => { form.setValues({ nome: e.target.value }); tick((n) => n + 1); }} /></>;
  }
  it("servidor sem a chave: digitar 20 letras não pede a chave de novo a cada letra", async () => {
    vi.mocked(fetchDraftKey).mockResolvedValue(null);
    render(<TenantContext.Provider value={ctxOf(scopeOf("ana"))}><Inline /></TenantContext.Provider>);
    for (let n = 1; n <= 20; n += 1) { fireEvent.change(screen.getByLabelText("Nome"), { target: { value: "x".repeat(n) } }); await wait(5); }
    expect(vi.mocked(fetchDraftKey).mock.calls.length).toBeLessThanOrEqual(1);
  });
  it("o mesmo no formulário de título de verdade", async () => {
    vi.mocked(fetchDraftKey).mockRejectedValue(new Error("429"));
    title();
    const campo = await screen.findByLabelText("Descrição");
    await wait(30);
    const antes = vi.mocked(fetchDraftKey).mock.calls.length;
    for (let n = 1; n <= 20; n += 1) { fireEvent.change(campo, { target: { value: "x".repeat(n) } }); await wait(5); }
    expect(vi.mocked(fetchDraftKey).mock.calls.length - antes).toBe(0);
  });
});
