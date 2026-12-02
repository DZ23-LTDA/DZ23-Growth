import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

/**
 * F1-FIX9 — o cartão do certificado A1 não depende da lista de notas: se a primeira carga das notas
 * falhar, a pessoa ainda consegue vincular o certificado.
 */
const state = vi.hoisted(() => ({
  documentsError: null as unknown,
  deny: [] as string[],
  calls: { pos: [] as boolean[], contacts: [] as boolean[], products: [] as boolean[] },
}));
const record = (name: "pos" | "contacts" | "products", options: { enabled?: boolean } = {}) => {
  state.calls[name].push(options.enabled !== false);
  return { data: [] };
};

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: { cnpj: "12345678000190" }, isLoading: false, isError: false }) }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess({ deny: state.deny as never }) };
});
vi.mock("@/services/hooks/useFiscal", () => ({
  useFiscalReadiness: () => ({ data: { ready: true, checks: [] }, isLoading: false, isError: false }),
  useFiscalDocuments: () => ({
    data: undefined,
    status: "error",
    fetchStatus: "idle",
    isLoading: false,
    isError: true,
    error: state.documentsError,
    dataUpdatedAt: 0,
    refetch: vi.fn(),
  }),
  useIssueFiscalDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRefreshFiscalDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCancelFiscalDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
// F2-I4: clientes e produtos vêm de pessoas e do catálogo novos.
vi.mock("@/features/parties/lookups", () => ({ usePartyClients: (_role: string, o?: { enabled?: boolean }) => record("contacts", o) }));
vi.mock("@/services/hooks/usePos", () => ({ usePosSales: (o?: { enabled?: boolean }) => record("pos", o) }));
vi.mock("@/features/catalog/lookups", () => ({ useCatalogProducts: (o?: { enabled?: boolean }) => record("products", o) }));
vi.mock("@/components/fiscal/NfseIssueCard", () => ({ NfseIssueCard: () => null }));
vi.mock("@/components/fiscal/TransportIssueCard", () => ({ TransportIssueCard: () => null }));

import { FiscalPage } from "./FiscalPage";

const renderPage = () => render(<MemoryRouter initialEntries={["/dashboard/fiscal"]}><FiscalPage /></MemoryRouter>);

describe("Fiscal: certificado A1 separado das notas (F1-FIX9)", () => {
  beforeEach(() => {
    state.documentsError = null;
    state.deny = [];
    state.calls = { pos: [], contacts: [], products: [] };
  });

  it("notas com erro: mostra o erro das notas e mantém o cartão do certificado", () => {
    state.documentsError = new ApiError({ code: "server", httpStatus: 500, message: "falhou" });
    renderPage();

    expect(screen.getByRole("button", { name: /tentar de novo/i })).toBeInTheDocument();
    expect(screen.getByText("Certificado digital A1")).toBeInTheDocument();
    expect(screen.getByLabelText(/Arquivo A1/u)).toBeInTheDocument();
  });

  it("notas negadas (403): a tela é sem permissão e o certificado também some", () => {
    state.documentsError = new ApiError({ code: "forbidden", httpStatus: 403, message: "negado" });
    renderPage();

    expect(screen.getAllByText(/peça acesso a quem administra a empresa/i).length).toBeGreaterThan(0);
    expect(screen.queryByText("Certificado digital A1")).not.toBeInTheDocument();
  });

  it("Contador (sem caixa e sem produtos) não pede vendas do caixa nem produtos", () => {
    // Um 403 dessas listas auxiliares abria o aviso global "Acesso restrito" por cima das notas.
    state.documentsError = new ApiError({ code: "server", httpStatus: 500, message: "falhou" });
    state.deny = ["pos", "products"];
    renderPage();
    expect(state.calls.pos.some(Boolean)).toBe(false);
    expect(state.calls.products.some(Boolean)).toBe(false);
    expect(state.calls.contacts.some(Boolean)).toBe(true);
  });
});
