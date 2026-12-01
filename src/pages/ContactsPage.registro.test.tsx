import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ContactsPage } from "./ContactsPage";

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
// F1-FIX9: `?novo=1` só abre para quem pode criar clientes (aqui, perfil com acesso total).
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: () => ({
    data: [
      { id: "c1", name: "João da Silva", company: "Padaria do João", status: "Ativo", tags: [], createdAt: "2026-11-01T00:00:00.000Z" },
    ],
    isLoading: false,
  }),
  useCreateContact: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteContact: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks", () => ({
  useDeals: () => ({ data: [] }),
  useTasks: () => ({ data: [] }),
}));
vi.mock("@/components/forms/ClientFormDialog", () => ({
  ClientFormDialog: (props: { open: boolean; client: { name: string } | null }) =>
    props.open ? <div role="dialog" aria-label={props.client ? `Editar ${props.client.name}` : "Novo cliente"} /> : null,
}));

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ContactsPage />
    </MemoryRouter>,
  );
}

describe("ContactsPage abre o que a paleta pede (F1-G2)", () => {
  it("?registro=<id> abre o painel do cliente", async () => {
    renderAt("/dashboard/contatos?registro=c1");
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(painel).toHaveTextContent("Padaria do João");
  });

  it("?novo=1 abre o formulário de novo cliente", () => {
    renderAt("/dashboard/contatos?novo=1");
    expect(screen.getByRole("dialog", { name: "Novo cliente" })).toBeInTheDocument();
  });
});
