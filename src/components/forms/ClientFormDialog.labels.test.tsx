import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";

import { ClientDialogField, ClientFormDialog } from "./ClientFormDialog";

/*
 * F1-J2 (primeiro uso, achado no e2e): os rótulos do "Novo cliente" não estavam ligados aos
 * campos. Quem usa leitor de tela ouvia "caixa de texto" sem saber qual, e o teste de primeiro uso
 * não achava o campo "Nome" pelo nome acessível. Cada campo precisa do nome do próprio rótulo.
 */
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: () => ({ data: [] }),
  useCreateContact: () => ({ mutate: vi.fn() }),
  useUpdateContact: () => ({ mutate: vi.fn() }),
}));

function ComEmpresa({ children }: { children: ReactNode }) {
  const value = useMemo<TenantContextValue>(() => ({
    tenant: {
      company: { id: "empresa-1", name: "Empresa", slug: "empresa", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
      workspace: { id: "ws", companyId: "empresa-1", name: "ws", slug: "ws" },
      membership: { id: "m", userId: "usuario-1", companyId: "empresa-1", workspaceId: "ws", role: "owner" },
    } as Tenant,
    tenants: [],
    switchTenant: async () => undefined,
  }), []);
  const client = useMemo(() => new QueryClient(), []);
  return (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={value}>{children}</TenantContext.Provider>
    </QueryClientProvider>
  );
}

describe("ClientFormDialog — rótulos ligados aos campos (F1-J2)", () => {
  it("cada campo de texto tem o nome do seu rótulo", () => {
    render(<ComEmpresa><ClientFormDialog open onOpenChange={() => undefined} /></ComEmpresa>);

    for (const rotulo of [
      "Nome *",
      "Telefone",
      "E-mail",
      "Empresa",
      "CPF/CNPJ",
      "Cidade",
      "Tags (separadas por vírgula)",
      "Observações",
      "Logradouro",
      "Número",
      "Complemento",
      "Bairro",
      "Cidade do endereço fiscal",
      "Código IBGE do município",
      "UF",
      "CEP",
    ]) {
      expect(screen.getByRole("textbox", { name: rotulo }), rotulo).toBeInTheDocument();
    }
    expect(screen.getByRole("combobox", { name: "Status" })).toBeInTheDocument();
  });
});

describe("F1-FIX9: campo do formulário de cliente que já traz id", () => {
  it("o rótulo usa o id do próprio campo", () => {
    render(
      <ClientDialogField label="Código interno">
        <input id="codigo-interno" />
      </ClientDialogField>,
    );
    expect(screen.getByLabelText("Código interno")).toHaveAttribute("id", "codigo-interno");
  });
});
