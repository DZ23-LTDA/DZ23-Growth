import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { apiMock, makeParty, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";
import { api } from "@/lib/api";
import { usePageTitle } from "@/hooks/usePageTitle";

import { SuppliersPage } from "./SuppliersPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  // Comprador: vê e cria fornecedores, não vê clientes.
  return { useAccess: () => fakeAccess({ deny: ["customers"] }) };
});

const mockedApi = apiMock(api);
const matchMediaOriginal = window.matchMedia;
const larguraOriginal = window.innerWidth;

describe("SuppliersPage (F2-G1)", () => {
  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: larguraOriginal });
  });

  it("monta a lista no papel fornecedor (role=supplier) com o botão Novo fornecedor; 390 px em cartões", async () => {
    setViewport(390);
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/parties") {
          return ok({ items: [makeParty({ kind: "pj", name: "Distribuidora Sul", roles: ["supplier"], document: { kind: "cnpj", value: "11222333000181" } })], total: 1, page: 1, pageSize: 20 });
        }
        throw new Error(`GET inesperado ${path}`);
      },
    });
    renderWithProviders(<SuppliersPage />, { url: "/dashboard/fornecedores" });
    expect(screen.getByRole("heading", { level: 1, name: "Fornecedores" })).toBeInTheDocument();
    const lista = await screen.findByRole("list", { name: "Fornecedores" });
    expect(within(lista).getByText("Distribuidora Sul")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Novo fornecedor" })).toBeInTheDocument();
    const query = (mockedApi.get.mock.calls.find(([path]) => path === "/api/parties")![1] as { query: Record<string, unknown> }).query;
    expect(query.role).toBe("supplier");
    expect(vi.mocked(usePageTitle)).toHaveBeenCalledWith("Fornecedores");
  });
});
