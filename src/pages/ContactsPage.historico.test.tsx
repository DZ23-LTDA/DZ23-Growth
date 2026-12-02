import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiMock, makeParty, makeSummary, ok, renderWithProviders, routeApi } from "@/test/parties";
import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";

import { ContactsPage } from "./ContactsPage";

/**
 * F1-B7 (pendência da D4), migrado para o domínio novo na F2-G1: o painel do cliente tem a aba
 * Histórico e o cabeçalho respeita a permissão de criar.
 */
const access = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> }));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => access.current }));
vi.mock("@/components/ds/RecordHistory", () => ({
  RecordHistory: ({ resource, recordId }: { resource: string; recordId: string }) => (
    <p>{`histórico de ${resource}/${recordId}`}</p>
  ),
}));

const mockedApi = apiMock(api);
const JOAO = makeParty({ id: "c1", name: "João da Silva", tradeName: "Padaria do João", kind: "pj", document: { kind: "cnpj", value: "11222333000181" } });

function renderAt(url: string) {
  return renderWithProviders(<ContactsPage />, { url });
}

describe("ContactsPage — painel de detalhe e cabeçalho (F1-B7, migrado na F2-G1)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/parties") return ok({ items: [JOAO], total: 1, page: 1, pageSize: 20 });
        if (path === "/api/parties/c1") return ok(JOAO);
        if (path === "/api/parties/c1/summary") return ok(makeSummary({ partyId: "c1" }));
        throw new Error(`GET inesperado ${path}`);
      },
    });
  });

  it("o painel do cliente tem a aba Histórico com a trilha do registro", async () => {
    access.current = fakeAccess();
    renderAt("/dashboard/contatos?registro=c1");
    const painel = await screen.findByRole("dialog", { name: "João da Silva" });
    expect(painel).toHaveTextContent("11.222.333/0001-81");
    await userEvent.click(screen.getByRole("tab", { name: "Histórico" }));
    expect(await screen.findByText("histórico de parties/c1")).toBeInTheDocument();
  });

  it("sem permissão de criar, o botão de criar some do cabeçalho", () => {
    access.current = fakeAccess({ denyActions: [["customers", "create"]] });
    renderAt("/dashboard/contatos");
    expect(screen.getByRole("heading", { level: 1, name: "Clientes" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /novo cliente/i })).not.toBeInTheDocument();
  });

  it("com permissão de criar, o botão Novo cliente fica no cabeçalho", () => {
    access.current = fakeAccess();
    renderAt("/dashboard/contatos");
    const header = screen.getByRole("heading", { level: 1 }).closest("header");
    expect(header).not.toBeNull();
    expect(header!.querySelector("button")?.textContent ?? "").toMatch(/Novo cliente/u);
  });
});
