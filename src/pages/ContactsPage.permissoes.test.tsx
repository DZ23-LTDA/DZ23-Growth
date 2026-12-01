import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource } from "../../backend/shared/src/access-control";

/**
 * F1-FIX9 item 5 — Clientes: `?novo=1` só abre para quem pode criar; Editar e Excluir só aparecem
 * para quem pode editar/excluir clientes.
 */
const state = vi.hoisted(() => ({
  denyActions: [] as Array<readonly [string, string]>,
  deny: [] as string[],
  calls: { deals: [] as boolean[], tasks: [] as boolean[] },
}));
const toastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return {
    useAccess: () => fakeAccess({
      deny: state.deny as AccessResource[],
      denyActions: state.denyActions as Array<readonly [AccessResource, AccessAction]>,
    }),
  };
});
vi.mock("@/services/hooks/useContacts", () => ({
  useContacts: () => ({
    data: [{ id: "c1", name: "João da Silva", company: "Padaria do João", status: "Ativo", tags: [], createdAt: "2026-11-01T00:00:00.000Z" }],
    isLoading: false,
    isSuccess: true,
    status: "success",
    dataUpdatedAt: Date.now(),
  }),
  useCreateContact: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteContact: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/services/hooks", () => ({
  useDeals: (options: { enabled?: boolean } = {}) => {
    state.calls.deals.push(options.enabled !== false);
    return { data: [] };
  },
  useTasks: (options: { enabled?: boolean } = {}) => {
    state.calls.tasks.push(options.enabled !== false);
    return { data: [] };
  },
}));
vi.mock("@/components/forms/ClientFormDialog", () => ({
  ClientFormDialog: (props: { open: boolean; client: { name: string } | null }) =>
    props.open ? <div role="dialog" aria-label={props.client ? `Editar ${props.client.name}` : "Novo cliente"} /> : null,
}));

import { ContactsPage } from "./ContactsPage";

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><ContactsPage /></MemoryRouter>);

describe("Clientes respeita o perfil (F1-FIX9)", () => {
  beforeEach(() => {
    state.denyActions = [];
    state.deny = [];
    state.calls.deals = [];
    state.calls.tasks = [];
    toastError.mockReset();
  });

  it("?novo=1 sem permissão de criar: avisa e não abre o formulário", () => {
    state.denyActions = [["customers", "create"]];
    renderAt("/dashboard/contatos?novo=1");
    expect(screen.queryByRole("dialog", { name: "Novo cliente" })).not.toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith("Seu perfil não permite criar clientes.", expect.anything());
  });

  it("sem editar nem excluir: os botões somem da tabela, do celular e do painel", async () => {
    state.denyActions = [["customers", "edit"], ["customers", "delete"]];
    renderAt("/dashboard/contatos?registro=c1");
    expect(screen.queryByRole("button", { name: "Editar", hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Excluir", hidden: true })).not.toBeInTheDocument();
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(within(painel).queryByRole("button", { name: /Editar/u })).not.toBeInTheDocument();
  });

  it("com editar e excluir: os botões aparecem", () => {
    renderAt("/dashboard/contatos");
    expect(screen.getAllByRole("button", { name: "Editar" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "Excluir" }).length).toBeGreaterThan(0);
  });

  it("perfil sem vendas nem tarefas (Financeiro, Contador) não pede oportunidades nem tarefas do cliente", () => {
    // Um 403 dessas consultas auxiliares abria o aviso global "Acesso restrito" por cima da tela.
    state.deny = ["sales", "tasks"];
    renderAt("/dashboard/contatos");
    expect(state.calls.deals.some(Boolean)).toBe(false);
    expect(state.calls.tasks.some(Boolean)).toBe(false);
    expect(screen.getAllByText("João da Silva").length).toBeGreaterThan(0);
  });
});
