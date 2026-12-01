import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeState = vi.hoisted(() => ({ USE_REST_API: true }));

// F1-FIX9: `?novo=1` só abre para quem pode criar; aqui, perfil com acesso total.
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/config/runtime", () => ({ runtime: runtimeState }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/services/documents-api.service", () => ({
  DocumentsApiClient: {
    list: vi.fn().mockResolvedValue([
      { id: "doc-1", filename: "Contrato Aurora.pdf", mimeType: "application/pdf", status: "ready", sizeBytes: 2048, createdAt: "2026-07-14T00:00:00.000Z" },
      { id: "doc-2", filename: "Alvará.pdf", mimeType: "application/pdf", status: "ready", sizeBytes: 2048, createdAt: "2026-07-14T00:00:00.000Z" },
    ]),
  },
}));
// F1-B7: a lista (a mesma consulta do useEntityCrud) decide o estado da tela.
vi.mock("@/services/hooks", () => ({ useDocumentsHooks: { useList: () => ({ data: [{ id: "ref-1" }], isSuccess: true }) } }));
vi.mock("@/services/hooks/useEntityCrud", () => ({
  useEntityCrud: () => ({
    items: [{ id: "ref-1", name: "Tabela de preços", type: "PDF", tags: [], status: "Ativo", sizeKb: 1 }],
    isLoading: false, create: vi.fn(), update: vi.fn(), remove: vi.fn(),
  }),
}));
vi.mock("@/components/common/EntityFormDialog", () => ({
  EntityFormDialog: (props: { open: boolean; title: string }) => (props.open ? <div role="dialog" aria-label={props.title} /> : null),
}));

import { DocumentsPage } from "./DocumentsPage";

function renderAt(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}><DocumentsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Documentos abre o que a busca pede (F1-G3)", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    runtimeState.USE_REST_API = true;
  });

  it("com o servidor: ?registro=<id> destaca o documento na lista", async () => {
    renderAt("/dashboard/documentos?registro=doc-2");
    const tabela = await screen.findByTestId("documents-desktop-table");
    const destacadas = within(tabela).getAllByRole("row").filter((row) => row.getAttribute("aria-current") === "true");
    expect(destacadas).toHaveLength(1);
    expect(destacadas[0]).toHaveTextContent("Alvará.pdf");
  });

  it("referências locais: ?novo=1 abre o cadastro e ?registro=<id> abre a referência", () => {
    runtimeState.USE_REST_API = false;
    const novo = renderAt("/dashboard/documentos?novo=1");
    expect(screen.getByRole("dialog", { name: "Nova referência de documento" })).toBeInTheDocument();
    novo.unmount();
    renderAt("/dashboard/documentos?registro=ref-1");
    expect(screen.getByRole("dialog", { name: "Editar referência de documento" })).toBeInTheDocument();
  });
});
