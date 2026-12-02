import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ContactsPage } from "./ContactsPage";
import { ProductsPage } from "./ProductsPage";
import { SuppliersPage } from "./SuppliersPage";

/**
 * F2-G7 — a importação volta às telas de Clientes, Fornecedores e Catálogo: "Importar planilha" no
 * estado vazio (prop `emptyActions`, G1/G2) e "Importar" no cabeçalho (prop `headerActions`).
 */
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess() };
});
vi.mock("@/features/parties/PartiesList", () => ({
  PartiesList: ({ role, emptyActions, headerActions }: { role: string; emptyActions?: ReactNode; headerActions?: ReactNode }) => (
    <div data-role={role}>
      <div data-testid="cabecalho">{headerActions}</div>
      <div data-testid="vazio">{emptyActions}</div>
    </div>
  ),
}));
vi.mock("@/features/catalog/CatalogList", () => ({
  CatalogList: ({ emptyActions, headerActions }: { emptyActions?: ReactNode; headerActions?: ReactNode }) => (
    <div>
      <div data-testid="cabecalho">{headerActions}</div>
      <div data-testid="vazio">{emptyActions}</div>
    </div>
  ),
}));

const PATH = "/dashboard/configuracoes/importar-dados";

function check(ui: ReactNode, destino: string) {
  render(<MemoryRouter>{ui}</MemoryRouter>);
  expect(within(screen.getByTestId("vazio")).getByRole("link", { name: "Importar planilha" })).toHaveAttribute("href", `${PATH}?destino=${destino}`);
  expect(within(screen.getByTestId("cabecalho")).getByRole("link", { name: "Importar" })).toHaveAttribute("href", `${PATH}?destino=${destino}`);
}

describe("entradas da importação nas listas (F2-G7)", () => {
  it("Clientes → destino clientes", () => check(<ContactsPage />, "clientes"));
  it("Fornecedores → destino fornecedores", () => check(<SuppliersPage />, "fornecedores"));
  it("Catálogo → destino produtos", () => check(<ProductsPage />, "produtos"));
});
