import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { createMemoryRouter, Link, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";

import { buildDraftKey, clearDrafts, DRAFT_KEY_PREFIX, type DraftScope } from "./draft-storage";
import { DraftFormGuard, DraftRestoredNotice } from "./DraftFormGuard";
import { useDraftForm } from "./useDraftForm";

function tenant(companyId: string, userId = "usuario-1"): Tenant {
  return {
    company: { id: companyId, name: `Empresa ${companyId}`, slug: companyId, plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
    workspace: { id: `ws-${companyId}`, companyId, name: "ws", slug: "ws" },
    membership: { id: `m-${companyId}`, userId, companyId, workspaceId: `ws-${companyId}`, role: "owner" },
  } as Tenant;
}

function TenantWrapper({ current, children }: { current: Tenant | null; children: ReactNode }) {
  const value = useMemo<TenantContextValue | null>(
    () => (current ? { tenant: current, tenants: [current], switchTenant: async () => undefined } : null),
    [current],
  );
  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}

const scopeA: DraftScope = { tenantId: "ws-a", companyId: "a", userId: "usuario-1" };
const scopeB: DraftScope = { tenantId: "ws-b", companyId: "b", userId: "usuario-1" };

interface FormValues {
  nome: string;
  email?: string;
  senha: string;
  observacao: string;
}

const initial: FormValues = { nome: "", senha: "", observacao: "" };

function ClienteForm({ onClose = vi.fn(), onSave = vi.fn(), active = true }: { onClose?: () => void; onSave?: () => void; active?: boolean }) {
  const form = useDraftForm<FormValues>({ formKey: "clientes:novo", initial, sensitiveFields: ["observacao"], active });
  return (
    <div>
      <DraftRestoredNotice form={form} />
      <label>
        Nome
        <input value={form.values.nome} onChange={(event) => form.setValues((v) => ({ ...v, nome: event.target.value }))} />
      </label>
      <label>
        Senha
        <input value={form.values.senha} onChange={(event) => form.setValues((v) => ({ ...v, senha: event.target.value }))} />
      </label>
      <label>
        Observação
        <input value={form.values.observacao} onChange={(event) => form.setValues((v) => ({ ...v, observacao: event.target.value }))} />
      </label>
      <span data-testid="sujo">{form.isDirty ? "sim" : "não"}</span>
      <button type="button" onClick={() => form.requestClose(onClose)}>Cancelar</button>
      <button type="button" onClick={() => { form.clearOnSave(); onSave(); }}>Salvar</button>
      <DraftFormGuard form={form} />
    </div>
  );
}

function digitar(rotulo: string, valor: string) {
  fireEvent.change(screen.getByLabelText(rotulo), { target: { value: valor } });
}

function avancarAutosave() {
  act(() => {
    vi.advanceTimersByTime(1000);
  });
}

describe("useDraftForm", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("abrir e fechar sem editar fecha direto, sem perguntar", () => {
    const onClose = vi.fn();
    render(<TenantWrapper current={tenant("a")}><ClienteForm onClose={onClose} /></TenantWrapper>);
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("apagar o que digitou volta a ficar limpo (vazio igual a não preenchido)", () => {
    const onClose = vi.fn();
    render(<TenantWrapper current={tenant("a")}><ClienteForm onClose={onClose} /></TenantWrapper>);
    digitar("Nome", "Ana");
    expect(screen.getByTestId("sujo")).toHaveTextContent("sim");
    digitar("Nome", "");
    expect(screen.getByTestId("sujo")).toHaveTextContent("não");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("fechar com edição pergunta; 'Continuar editando' recebe o foco e mantém o formulário", () => {
    const onClose = vi.fn();
    render(<TenantWrapper current={tenant("a")}><ClienteForm onClose={onClose} /></TenantWrapper>);
    digitar("Nome", "Ana");
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    const dialogo = screen.getByRole("alertdialog", { name: "Descartar edições?" });
    expect(dialogo).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continuar editando" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Continuar editando" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Nome")).toHaveValue("Ana");
  });

  it("'Descartar' fecha, volta ao inicial e apaga o rascunho", () => {
    const onClose = vi.fn();
    render(<TenantWrapper current={tenant("a")}><ClienteForm onClose={onClose} /></TenantWrapper>);
    digitar("Nome", "Ana");
    avancarAutosave();
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    fireEvent.click(screen.getByRole("button", { name: "Descartar" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Nome")).toHaveValue("");
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).toBeNull();
  });

  it("salva o rascunho depois de 1 s e ele volta ao remontar, com a faixa de recuperação", () => {
    const { unmount } = render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Padaria Sol");
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).toBeNull();
    avancarAutosave();
    unmount();

    render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    expect(screen.getByLabelText("Nome")).toHaveValue("Padaria Sol");
    expect(screen.getByText(/Recuperamos o que você estava preenchendo/)).toBeInTheDocument();
  });

  it("guarda o que foi digitado ao desmontar antes do 1 s", () => {
    const { unmount } = render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Mercado Lua");
    unmount();
    render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    expect(screen.getByLabelText("Nome")).toHaveValue("Mercado Lua");
  });

  it("'Descartar' na faixa de recuperação volta ao inicial e apaga a chave", () => {
    const { unmount } = render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Padaria Sol");
    avancarAutosave();
    unmount();
    render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    fireEvent.click(screen.getByRole("button", { name: "Descartar rascunho recuperado" }));
    expect(screen.getByLabelText("Nome")).toHaveValue("");
    expect(screen.queryByText(/Recuperamos/)).not.toBeInTheDocument();
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).toBeNull();
  });

  it("rascunho por empresa: o rascunho da empresa A nunca aparece na B, nem trocando com a tela aberta", () => {
    const { rerender, unmount } = render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Cliente da empresa A");
    avancarAutosave();

    rerender(<TenantWrapper current={tenant("b")}><ClienteForm /></TenantWrapper>);
    expect(screen.getByLabelText("Nome")).toHaveValue("");
    expect(screen.queryByText(/Recuperamos/)).not.toBeInTheDocument();
    avancarAutosave();
    expect(localStorage.getItem(buildDraftKey(scopeB, "clientes:novo"))).toBeNull();
    unmount();

    render(<TenantWrapper current={tenant("b")}><ClienteForm /></TenantWrapper>);
    expect(screen.getByLabelText("Nome")).toHaveValue("");
    expect(screen.queryByText(/Recuperamos/)).not.toBeInTheDocument();

    const chaves = Object.keys(localStorage).filter((chave) => chave.startsWith(DRAFT_KEY_PREFIX));
    expect(chaves).toEqual([buildDraftKey(scopeA, "clientes:novo")]);
  });

  it("depois de clearDrafts da empresa anterior, o formulário aberto volta ao inicial", () => {
    render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Cliente da empresa A");
    avancarAutosave();
    act(() => {
      clearDrafts({ companyId: "a" });
    });
    expect(screen.getByLabelText("Nome")).toHaveValue("");
    avancarAutosave();
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).toBeNull();
  });

  it("senha e campos sensíveis do formulário nunca vão para o storage", () => {
    render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Ana");
    digitar("Senha", "Senha@Forte1");
    digitar("Observação", "nota interna");
    avancarAutosave();
    const bruto = localStorage.getItem(buildDraftKey(scopeA, "clientes:novo")) ?? "";
    expect(bruto).toContain("Ana");
    expect(bruto).not.toContain("Senha@Forte1");
    expect(bruto).not.toContain("nota interna");
  });

  it("salvar limpa a chave e não pergunta ao fechar", () => {
    const onClose = vi.fn();
    render(<TenantWrapper current={tenant("a")}><ClienteForm onClose={onClose} /></TenantWrapper>);
    digitar("Nome", "Ana");
    avancarAutosave();
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    avancarAutosave();
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("sem empresa ou usuário no contexto não grava nada", () => {
    render(<TenantWrapper current={null}><ClienteForm /></TenantWrapper>);
    digitar("Nome", "Ana");
    avancarAutosave();
    expect(Object.keys(localStorage).filter((chave) => chave.startsWith(DRAFT_KEY_PREFIX))).toEqual([]);
  });

  it("formulário inativo (diálogo fechado) não grava e recarrega ao abrir", () => {
    const { rerender } = render(<TenantWrapper current={tenant("a")}><ClienteForm active={false} /></TenantWrapper>);
    digitar("Nome", "Ana");
    avancarAutosave();
    expect(localStorage.getItem(buildDraftKey(scopeA, "clientes:novo"))).toBeNull();
    rerender(<TenantWrapper current={tenant("a")}><ClienteForm active /></TenantWrapper>);
    expect(screen.getByLabelText("Nome")).toHaveValue("");
  });

  it("fechar a aba com edição pede confirmação do navegador", () => {
    render(<TenantWrapper current={tenant("a")}><ClienteForm /></TenantWrapper>);
    const limpo = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(limpo);
    expect(limpo.defaultPrevented).toBe(false);
    digitar("Nome", "Ana");
    const sujo = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(sujo);
    expect(sujo.defaultPrevented).toBe(true);
  });
});

describe("useDraftForm com troca de rota", () => {
  beforeEach(() => localStorage.clear());

  function montar() {
    const router = createMemoryRouter(
      [
        { path: "/form", element: <><Link to="/outra">Ir para outra tela</Link><ClienteForm /></> },
        { path: "/outra", element: <p>Outra tela</p> },
      ],
      { initialEntries: ["/form"] },
    );
    render(<TenantWrapper current={tenant("a")}><RouterProvider router={router} /></TenantWrapper>);
    return router;
  }

  it("sem edição navega direto", async () => {
    montar();
    fireEvent.click(screen.getByRole("link", { name: "Ir para outra tela" }));
    expect(await screen.findByText("Outra tela")).toBeInTheDocument();
  });

  it("com edição segura a navegação até a pessoa decidir", async () => {
    montar();
    digitar("Nome", "Ana");
    fireEvent.click(screen.getByRole("link", { name: "Ir para outra tela" }));
    expect(await screen.findByRole("alertdialog", { name: "Descartar edições?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continuar editando" }));
    expect(screen.getByLabelText("Nome")).toHaveValue("Ana");
    expect(screen.queryByText("Outra tela")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "Ir para outra tela" }));
    fireEvent.click(await screen.findByRole("button", { name: "Descartar" }));
    expect(await screen.findByText("Outra tela")).toBeInTheDocument();
  });
});
