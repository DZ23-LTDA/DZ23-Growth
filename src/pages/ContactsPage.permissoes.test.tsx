import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiMock, makeParty, makeSummary, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";
import { api } from "@/lib/api";

import type { AccessAction, AccessResource } from "../../backend/shared/src/access-control";

/**
 * F1-FIX9 item 5, migrado na F2-G1 — Clientes: `?novo=1` só abre para quem pode criar; Editar e
 * Excluir só aparecem para quem pode editar/excluir clientes (na F2 as ações ficam na ficha, que
 * abre pela linha da tabela ou pelo cartão do celular).
 */
const state = vi.hoisted(() => ({
  denyActions: [] as Array<readonly [string, string]>,
  deny: [] as string[],
}));
const toastError = vi.hoisted(() => vi.fn());

vi.mock("sonner", () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return {
    useAccess: () => fakeAccess({
      deny: state.deny as AccessResource[],
      denyActions: state.denyActions as Array<readonly [AccessResource, AccessAction]>,
    }),
  };
});
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: () => null }));

import { ContactsPage } from "./ContactsPage";

const mockedApi = apiMock(api);
const JOAO = makeParty({ id: "c1", name: "João da Silva" });
const matchMediaOriginal = window.matchMedia;
const larguraOriginal = window.innerWidth;
const renderAt = (url: string) => renderWithProviders(<ContactsPage />, { url });

describe("Clientes respeita o perfil (F1-FIX9, migrado na F2-G1)", () => {
  beforeEach(() => {
    state.denyActions = [];
    state.deny = [];
    toastError.mockReset();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/parties") return ok({ items: [JOAO], total: 1, page: 1, pageSize: 20 });
        if (path === "/api/parties/c1") return ok(JOAO);
        if (path === "/api/parties/c1/summary") return ok(makeSummary({ partyId: "c1" }));
        if (path === "/api/price-lists" || path === "/api/salespeople") return ok({ items: [] });
        throw new Error(`GET inesperado ${path}`);
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: larguraOriginal });
  });

  it("?novo=1 sem permissão de criar: avisa e não abre o formulário", async () => {
    state.denyActions = [["customers", "create"]];
    renderAt("/dashboard/contatos?novo=1");
    await screen.findByText("João da Silva");
    expect(screen.queryByRole("dialog", { name: "Novo cliente" })).not.toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith("Seu perfil não permite criar clientes.", expect.anything());
  });

  it("sem editar nem excluir: os botões somem da lista, do celular e da ficha", async () => {
    state.denyActions = [["customers", "edit"], ["customers", "delete"]];
    setViewport(390);
    renderAt("/dashboard/contatos?registro=c1");
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(within(painel).queryByRole("button", { name: /Editar/u })).not.toBeInTheDocument();
    expect(within(painel).queryByRole("button", { name: /Excluir/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Editar", hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Excluir", hidden: true })).not.toBeInTheDocument();
  });

  it("com editar e excluir: os botões aparecem na ficha", async () => {
    renderAt("/dashboard/contatos?registro=c1");
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(within(painel).getByRole("button", { name: "Editar" })).toBeInTheDocument();
    expect(within(painel).getByRole("button", { name: "Excluir" })).toBeInTheDocument();
  });

  it("perfil sem vendas nem financeiro (ex.: Atendimento) não pede vendas nem títulos da pessoa", async () => {
    // Um 403 dessas consultas auxiliares abria o aviso global "Acesso restrito" por cima da tela.
    state.deny = ["sales", "finance_receivables"];
    renderAt("/dashboard/contatos?registro=c1");
    await screen.findByRole("dialog", { name: "João da Silva" });
    const paths = mockedApi.get.mock.calls.map(([path]) => path);
    expect(paths).not.toContain("/api/sales/documents");
    expect(paths).not.toContain("/api/finance");
    expect(screen.getAllByText("João da Silva").length).toBeGreaterThan(0);
  });
});
