import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined, isLoading: false, isError: false }) }));
vi.mock("@/services/hooks/useFiscal", () => ({
  useFiscalReadiness: () => ({ data: { ready: true, checks: [] }, isLoading: false, isError: false }),
  useFiscalDocuments: () => ({
    data: [
      { id: "nf-1", reference: "venda-1", type: "nfce", status: "autorizado", providerResponse: {}, updatedAt: "2026-11-30T12:00:00.000Z" },
      { id: "nf-2", reference: "venda-2", type: "nfce", status: "autorizado", providerResponse: {}, updatedAt: "2026-11-30T12:00:00.000Z" },
    ],
    isLoading: false,
    isError: false,
  }),
  useIssueFiscalDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRefreshFiscalDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useCancelFiscalDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/features/parties/lookups", () => ({ usePartyClients: () => ({ data: [] }) }));
vi.mock("@/services/hooks/usePos", () => ({ usePosSales: () => ({ data: [] }) }));
vi.mock("@/features/catalog/lookups", () => ({ useCatalogProducts: () => ({ data: [] }) }));
vi.mock("@/components/fiscal/NfseIssueCard", () => ({ NfseIssueCard: () => null }));
vi.mock("@/components/fiscal/TransportIssueCard", () => ({ TransportIssueCard: () => null }));

import { FiscalPage } from "./FiscalPage";

const renderAt = (url: string) => render(<MemoryRouter initialEntries={[url]}><FiscalPage /></MemoryRouter>);

describe("Notas fiscais mostra a nota achada na busca (F1-G3)", () => {
  it("?registro=<id> abre a aba de documentos e destaca a nota", () => {
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    renderAt("/dashboard/fiscal?registro=nf-2");
    expect(screen.getByRole("tab", { name: /Documentos/u })).toHaveAttribute("aria-selected", "true");
    const tabela = screen.getByTestId("fiscal-documents-desktop-table");
    const destacadas = within(tabela).getAllByRole("row").filter((row) => row.getAttribute("aria-current") === "true");
    expect(destacadas).toHaveLength(1);
    expect(destacadas[0]).toHaveTextContent("venda-2");
  });
});
