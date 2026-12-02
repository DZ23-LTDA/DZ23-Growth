import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { buildDraftKey } from "@/features/drafts/draft-storage";
import type { Tenant } from "@/types/tenant";

import { useAuthStore } from "@/stores/authStore";

import { TaskFormDialog } from "./TaskFormDialog";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// F2-I4: clientes e oportunidades da tarefa vêm dos domínios novos (pessoas e funil).
vi.mock("@/features/parties/lookups", () => ({
  usePartyClients: () => ({ data: [{ id: "p-1", name: "Padaria Sol", status: "Ativo", tags: [], createdAt: "" }] }),
}));
vi.mock("@/features/crm/lookups", () => ({
  useOpportunityOptions: () => ({ data: [{ id: "o-1", title: "Plano anual", stageName: "Proposta" }] }),
}));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
const { createTask } = vi.hoisted(() => ({ createTask: vi.fn() }));
vi.mock("@/services/hooks", () => ({
  useCreateTask: () => ({ mutate: createTask }),
  useUpdateTask: () => ({ mutate: vi.fn() }),
}));

function tenant(companyId: string): Tenant {
  return {
    company: { id: companyId, name: companyId, slug: companyId, plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
    workspace: { id: `ws-${companyId}`, companyId, name: "ws", slug: "ws" },
    membership: { id: "m", userId: "usuario-1", companyId, workspaceId: `ws-${companyId}`, role: "owner" },
  } as Tenant;
}

function ComEmpresa({ companyId, children }: { companyId: string; children: ReactNode }) {
  const value = useMemo<TenantContextValue>(() => ({ tenant: tenant(companyId), tenants: [], switchTenant: async () => undefined }), [companyId]);
  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}

function campo(rotulo: string): HTMLInputElement {
  return screen.getByText(rotulo).parentElement!.querySelector("input")!;
}

// F2-I4: os formulários de cliente, oportunidade e produto antigos saíram (o cadastro é o da ficha
// de pessoas, do funil e do catálogo, cada um com os próprios testes de rascunho). Fica a tarefa.
const casos: Array<{ nome: string; rotulo: string; montar: (onOpenChange: (open: boolean) => void) => ReactNode }> = [
  { nome: "TaskFormDialog", rotulo: "Título *", montar: (onOpenChange) => <TaskFormDialog open onOpenChange={onOpenChange} /> },
];

describe.each(casos)("$nome — rascunho e descartar (F1-H1)", ({ rotulo, montar }) => {
  beforeEach(() => localStorage.clear());

  it("abrir e fechar (Esc) sem editar fecha direto", () => {
    const onOpenChange = vi.fn();
    render(<>{montar(onOpenChange)}</>);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("editar e apertar Esc pergunta 'Descartar edições?' e não fecha", () => {
    const onOpenChange = vi.fn();
    render(<>{montar(onOpenChange)}</>);
    fireEvent.change(campo(rotulo), { target: { value: "Teste" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("alertdialog", { name: "Descartar edições?" })).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("'Cancelar' com edição pergunta e 'Descartar' fecha", () => {
    const onOpenChange = vi.fn();
    render(<>{montar(onOpenChange)}</>);
    fireEvent.change(campo(rotulo), { target: { value: "Teste" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    fireEvent.click(screen.getByRole("button", { name: "Descartar" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("TaskFormDialog — rascunho por empresa (migrado do formulário de cliente antigo, F2-I4)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("o rascunho volta na mesma empresa e não aparece na outra; salvar limpa a chave", () => {
    const chaveA = buildDraftKey({ tenantId: "ws-a", companyId: "a", userId: "usuario-1" }, "tarefas:novo");
    const primeiro = render(<ComEmpresa companyId="a"><TaskFormDialog open onOpenChange={vi.fn()} /></ComEmpresa>);
    fireEvent.change(campo("Título *"), { target: { value: "Ligar para a Padaria Sol" } });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(localStorage.getItem(chaveA)).toContain("Ligar para a Padaria Sol");
    primeiro.unmount();

    const naB = render(<ComEmpresa companyId="b"><TaskFormDialog open onOpenChange={vi.fn()} /></ComEmpresa>);
    expect(campo("Título *")).toHaveValue("");
    naB.unmount();

    const onOpenChange = vi.fn();
    render(<ComEmpresa companyId="a"><TaskFormDialog open onOpenChange={onOpenChange} /></ComEmpresa>);
    expect(campo("Título *")).toHaveValue("Ligar para a Padaria Sol");
    expect(screen.getByText("Recuperamos o que você estava preenchendo")).toBeInTheDocument();

    createTask.mockImplementationOnce((_data: unknown, options: { onSuccess: () => void }) => options.onSuccess());
    fireEvent.click(screen.getByRole("button", { name: "Criar tarefa" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(localStorage.getItem(chaveA)).toBeNull();
  });
});

describe("TaskFormDialog — responsável padrão e vínculos (F2-I4)", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    cleanup();
    useAuthStore.setState({ user: null });
  });

  it("nova tarefa nasce com o usuário logado como responsável, nunca um nome fictício", async () => {
    useAuthStore.setState({ user: { id: "usuario-1", name: "Marina Lopes", email: "marina@exemplo.test", role: "owner", permissions: [] } as never });
    render(<TaskFormDialog open onOpenChange={vi.fn()} />);
    await act(async () => {});
    expect(campo("Responsável")).toHaveValue("Marina Lopes");
    expect(screen.queryByDisplayValue("Ana Souza")).toBeNull();
  });

  it("sem usuário na sessão o responsável fica vazio", async () => {
    useAuthStore.setState({ user: null });
    render(<TaskFormDialog open onOpenChange={vi.fn()} />);
    await act(async () => {});
    expect(campo("Responsável")).toHaveValue("");
  });

  it("cliente e oportunidade vêm de pessoas e do funil novos", async () => {
    render(<TaskFormDialog open onOpenChange={vi.fn()} defaultClientId="p-1" defaultDealId="o-1" />);
    await act(async () => {});
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Padaria Sol");
    expect(dialog).toHaveTextContent("Plano anual · Proposta");
  });
});
