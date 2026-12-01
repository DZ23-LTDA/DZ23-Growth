import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { buildDraftKey } from "@/features/drafts/draft-storage";
import type { Tenant } from "@/types/tenant";

import { ClientFormDialog } from "./ClientFormDialog";
import { OpportunityFormDialog } from "./OpportunityFormDialog";
import { ProductFormDialog } from "./ProductFormDialog";
import { TaskFormDialog } from "./TaskFormDialog";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/services/hooks/usePipeline", () => ({
  useDeals: () => ({ data: [{ id: "new", title: "Novo lead", deals: [] }] }),
  useCreateDeal: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateDeal: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
const { createContact } = vi.hoisted(() => ({ createContact: vi.fn() }));
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: () => ({ data: [] }),
  useCreateContact: () => ({ mutate: createContact }),
  useUpdateContact: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks/useProducts", () => ({
  useProducts: () => ({ data: [] }),
  useCreateProduct: () => ({ mutate: vi.fn() }),
  useUpdateProduct: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks", () => ({
  useCreateTask: () => ({ mutate: vi.fn() }),
  useUpdateTask: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/components/forms/CnpjLookupField", () => ({
  CnpjLookupField: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input aria-label="CNPJ" value={value} onChange={(event) => onChange(event.target.value)} />
  ),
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

const casos: Array<{ nome: string; rotulo: string; montar: (onOpenChange: (open: boolean) => void) => ReactNode }> = [
  { nome: "ClientFormDialog", rotulo: "Nome *", montar: (onOpenChange) => <ClientFormDialog open onOpenChange={onOpenChange} /> },
  { nome: "OpportunityFormDialog", rotulo: "Nome do lead *", montar: (onOpenChange) => <OpportunityFormDialog open onOpenChange={onOpenChange} /> },
  { nome: "ProductFormDialog", rotulo: "Nome *", montar: (onOpenChange) => <ProductFormDialog open onOpenChange={onOpenChange} /> },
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

describe("ClientFormDialog — rascunho por empresa", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("o rascunho volta na mesma empresa e não aparece na outra; salvar limpa a chave", () => {
    const chaveA = buildDraftKey({ tenantId: "ws-a", companyId: "a", userId: "usuario-1" }, "clientes:novo");
    const primeiro = render(<ComEmpresa companyId="a"><ClientFormDialog open onOpenChange={vi.fn()} /></ComEmpresa>);
    fireEvent.change(campo("Nome *"), { target: { value: "Padaria Sol" } });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(localStorage.getItem(chaveA)).toContain("Padaria Sol");
    primeiro.unmount();

    const naB = render(<ComEmpresa companyId="b"><ClientFormDialog open onOpenChange={vi.fn()} /></ComEmpresa>);
    expect(campo("Nome *")).toHaveValue("");
    naB.unmount();

    const onOpenChange = vi.fn();
    render(<ComEmpresa companyId="a"><ClientFormDialog open onOpenChange={onOpenChange} /></ComEmpresa>);
    expect(campo("Nome *")).toHaveValue("Padaria Sol");
    expect(screen.getByText("Recuperamos o que você estava preenchendo")).toBeInTheDocument();

    createContact.mockImplementationOnce((_data: unknown, options: { onSuccess: () => void }) => options.onSuccess());
    fireEvent.change(screen.getByText("Telefone").parentElement!.querySelector("input")!, { target: { value: "11999990000" } });
    fireEvent.click(screen.getByRole("button", { name: /Cadastrar cliente|Salvar/ }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(localStorage.getItem(chaveA)).toBeNull();
  });
});
