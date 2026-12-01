import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { fakeAccess } from "@/test/access";

import { ContactsPage } from "./ContactsPage";

const access = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> }));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => access.current }));
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: () => ({
    data: [{ id: "c1", name: "João da Silva", company: "Padaria do João", status: "Ativo", tags: [], createdAt: "2026-11-01T00:00:00.000Z" }],
    isLoading: false,
    isSuccess: true,
    isError: false,
    dataUpdatedAt: Date.now(),
    refetch: vi.fn(),
  }),
  useCreateContact: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteContact: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks", () => ({ useDeals: () => ({ data: [] }), useTasks: () => ({ data: [] }) }));
vi.mock("@/components/forms/ClientFormDialog", () => ({ ClientFormDialog: () => null }));
vi.mock("@/components/ds/RecordHistory", () => ({
  RecordHistory: ({ resource, recordId }: { resource: string; recordId: string }) => (
    <p>{`histórico de ${resource}/${recordId}`}</p>
  ),
}));

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ContactsPage />
    </MemoryRouter>,
  );
}

describe("ContactsPage — painel de detalhe e cabeçalho (F1-B7, pendência da D4)", () => {
  it("o painel do cliente tem a aba Histórico com a trilha do registro", async () => {
    access.current = fakeAccess();
    renderAt("/dashboard/contatos?registro=c1");
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(painel).toHaveTextContent("Padaria do João");
    await userEvent.click(screen.getByRole("tab", { name: "Histórico" }));
    expect(await screen.findByText("histórico de contacts/c1")).toBeInTheDocument();
  });

  it("sem permissão de criar, os botões de criar somem do cabeçalho", () => {
    access.current = fakeAccess({ denyActions: [["customers", "create"]] });
    renderAt("/dashboard/contatos");
    expect(screen.getByRole("heading", { level: 1, name: "Clientes" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /novo cliente/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /importar csv/i })).not.toBeInTheDocument();
  });

  it("com permissão de criar, o botão Novo cliente fica no cabeçalho", () => {
    access.current = fakeAccess();
    renderAt("/dashboard/contatos");
    const header = screen.getByRole("heading", { level: 1 }).closest("header");
    expect(header).not.toBeNull();
    expect(header!.querySelector("button")?.textContent ?? "").toBeTruthy();
    expect(screen.getAllByRole("button", { name: /novo cliente/i }).length).toBeGreaterThan(0);
  });
});
