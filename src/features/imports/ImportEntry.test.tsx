import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeAccessOptions } from "@/test/access";

import { ImportEntryLink } from "./ImportEntry";
import { IMPORT_DATA_PATH } from "./paths";

const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

function renderLink(props: Parameters<typeof ImportEntryLink>[0]) {
  return render(<MemoryRouter><ImportEntryLink {...props} /></MemoryRouter>);
}

describe("ImportEntryLink — entrada do assistente nas listas (F2-G7)", () => {
  beforeEach(() => {
    accessState.options = {};
  });

  it("leva ao assistente com o destino escolhido", () => {
    expect(IMPORT_DATA_PATH).toBe("/dashboard/configuracoes/importar-dados");
    renderLink({ target: "fornecedores", label: "Importar planilha" });
    expect(screen.getByRole("link", { name: "Importar planilha" })).toHaveAttribute("href", `${IMPORT_DATA_PATH}?destino=fornecedores`);
  });

  it("some sem data_imports.create", () => {
    accessState.options = { denyActions: [["data_imports", "create"]] };
    renderLink({ target: "clientes", label: "Importar" });
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("some sem poder cadastrar no destino (produtos → products)", () => {
    accessState.options = { denyActions: [["products", "create"]] };
    renderLink({ target: "produtos", label: "Importar" });
    expect(screen.queryByRole("link")).toBeNull();
  });
});
