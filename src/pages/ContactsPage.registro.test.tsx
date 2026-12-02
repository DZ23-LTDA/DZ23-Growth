import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiMock, makeParty, makeSummary, ok, renderWithProviders, routeApi } from "@/test/parties";
import { api } from "@/lib/api";

import { ContactsPage } from "./ContactsPage";

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
// F1-FIX9: `?novo=1` só abre para quem pode criar clientes (aqui, perfil com acesso total).
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});

const mockedApi = apiMock(api);
const JOAO = makeParty({ id: "c1", name: "João da Silva", tradeName: "Padaria do João", kind: "pj", document: { kind: "cnpj", value: "11222333000181" } });

function renderAt(url: string) {
  return renderWithProviders(<ContactsPage />, { url });
}

describe("ContactsPage abre o que a paleta pede (F1-G2, migrado na F2-G1)", () => {
  beforeEach(() => {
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

  it("?registro=<id> abre o painel do cliente", async () => {
    renderAt("/dashboard/contatos?registro=c1");
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(painel).toHaveTextContent("11.222.333/0001-81");
  });

  it("?novo=1 abre o formulário de novo cliente", async () => {
    renderAt("/dashboard/contatos?novo=1");
    expect(await screen.findByRole("dialog", { name: "Novo cliente" })).toBeInTheDocument();
  });

  it("a tela lista o domínio novo de pessoas no papel cliente", async () => {
    renderAt("/dashboard/contatos");
    expect(await screen.findByText("João da Silva")).toBeInTheDocument();
    const call = mockedApi.get.mock.calls.find(([path]) => path === "/api/parties");
    expect((call?.[1] as { query: Record<string, unknown> }).query.role).toBe("customer");
  });
});
