import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { ProductsPage } from "./pages";

import type { PlatformAggregate } from "@/features/platform-admin/platform-aggregate";

const repoMock = vi.hoisted(() => ({
  getAggregate: vi.fn(),
}));

vi.mock("@/features/platform-admin/PlatformAdminRepository", () => ({
  getPlatformAdminRepository: () => repoMock,
}));

function aggregate(overrides: Partial<PlatformAggregate["produtos"][number]>[] = []): PlatformAggregate {
  const base: PlatformAggregate["produtos"] = [
    {
      origem: "core",
      label: "Core",
      availability: "available",
      total: 2,
      lojas: [
        {
          origem: "core",
          id: "tenant-1",
          tenantId: "tenant-1",
          nome: "Organização Alfa",
          vertical: "core",
          status: "active",
          contato: null,
          contagens: { servicos: 0, profissionais: 0 },
        },
        {
          origem: "core",
          id: "tenant-2",
          tenantId: "tenant-2",
          nome: "Organização Beta",
          vertical: "core",
          status: "trial",
          contato: "(**) *****-**21",
          contagens: { servicos: 3, profissionais: 2 },
        },
      ],
    },
  ];

  const produtos = base.map((produto, index) => {
    const patch = overrides[index];
    return patch ? { ...produto, ...patch } : produto;
  });

  return {
    produtos,
    meta: {
      geradoEm: "2026-11-09T00:00:00.000Z",
      fonte: "server",
      filtros: ["marketplace_visible = true"],
    },
  };
}

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("Admin Master — página de Produtos", () => {
  it("renderiza só o Core, com total e uma linha por organização", async () => {
    repoMock.getAggregate.mockResolvedValue(aggregate());

    const { container } = renderWithQuery(<ProductsPage />);

    expect(await screen.findByText("Produtos do ecossistema")).toBeInTheDocument();
    expect(screen.getAllByTestId("produto-origem-core").length).toBeGreaterThan(0);
    expect(screen.getByTestId("produto-total-core")).toHaveTextContent("2");

    const origens = [...container.querySelectorAll("tbody tr")].map((linha) => linha.getAttribute("data-origin"));
    expect(origens).toEqual(["core", "core"]);
  });

  it("não transforma uma fonte indisponível em zero lojas", async () => {
    repoMock.getAggregate.mockResolvedValue(aggregate([{ availability: "unavailable", total: 0, lojas: [] }]));

    renderWithQuery(<ProductsPage />);

    expect(await screen.findByTestId("produto-indisponivel-core")).toBeInTheDocument();
    expect(screen.queryByTestId("produto-total-core")).not.toBeInTheDocument();
  });

  it("mostra contagens e contato mascarado, sem vazar telefone", async () => {
    repoMock.getAggregate.mockResolvedValue(aggregate());

    const { container } = renderWithQuery(<ProductsPage />);
    await screen.findByText("Produtos do ecossistema");

    expect(screen.getByTestId("servicos-core-tenant-2")).toHaveTextContent("3");
    expect(screen.getByTestId("profissionais-core-tenant-2")).toHaveTextContent("2");
    expect(container.textContent).toContain("(**) *****-**21");
    expect(container.textContent).not.toMatch(/\d{4,}/u);
  });

  it("trata a fonte indisponível com mensagem própria", async () => {
    repoMock.getAggregate.mockRejectedValue({
      code: "server",
      details: { serverCode: "PLATFORM_AGGREGATE_SOURCE_UNAVAILABLE" },
    });

    renderWithQuery(<ProductsPage />);

    expect(await screen.findByText(/A base do DZ23 não respondeu/u)).toBeInTheDocument();
  });

  it("mostra estado vazio quando não há organizações", async () => {
    repoMock.getAggregate.mockResolvedValue(aggregate([{ total: 0, lojas: [] }]));

    renderWithQuery(<ProductsPage />);

    expect(await screen.findByText("Nenhuma organização encontrada")).toBeInTheDocument();
  });
});
