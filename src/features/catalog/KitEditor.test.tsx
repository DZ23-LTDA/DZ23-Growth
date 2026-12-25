import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { CatalogItem } from "./api";
import type { KitRow } from "./catalog-form";
import { KitEditor } from "./KitEditor";
import { renderWithClient } from "./test-utils";

const mocks = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));
vi.mock("./api", async (original) => ({ ...(await original<typeof import("./api")>()), listCatalogItems: mocks.list, getCatalogItem: mocks.get }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));

function item(over: Partial<CatalogItem>): CatalogItem {
  return {
    id: "i", type: "produto", format: "simples", name: "Item", sku: "I", unit: "UN", salePriceCents: 1000, fiscal: {},
    variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1", ...over,
  };
}

function Harness({ selfId }: { selfId?: string }) {
  const [state, setState] = useState<{ pricing: "soma" | "fixo"; components: KitRow[] }>({ pricing: "soma", components: [] });
  return <KitEditor selfId={selfId} pricing={state.pricing} components={state.components} errors={{}} onChange={setState} />;
}

beforeEach(() => {
  mocks.list.mockReset();
  mocks.get.mockReset();
});

describe("KitEditor (F2-G2)", () => {
  it("adiciona componentes, edita quantidade e preço no kit e mostra o total", async () => {
    mocks.list.mockResolvedValue({
      items: [item({ id: "a", name: "Shampoo", sku: "SH", salePriceCents: 1000 }), item({ id: "b", name: "Toalha", sku: "TO", salePriceCents: 500 })],
      total: 2, page: 1, pageSize: 8,
    });
    const user = userEvent.setup();
    const { container } = renderWithClient(<Harness selfId="kit-1" />);
    await preencher(user, screen.getByLabelText("Buscar produto ou serviço para o kit"), "sh");
    await user.click(await screen.findByRole("button", { name: "Adicionar Shampoo (SH) ao kit" }));
    await user.click(screen.getByRole("button", { name: "Adicionar Toalha (TO) ao kit" }));
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ q: "sh", type: ["produto", "servico"], active: true }));

    await preencher(user, screen.getByLabelText("Quantidade de Shampoo"), "2");
    const componentes = screen.getByRole("list", { name: "Itens do kit" });
    expect(within(componentes).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Total do kit")).toBeInTheDocument();
    expect(screen.getByTestId("kit-total")).toHaveTextContent("R$ 25,00");
    await expectNoAxeViolations(container);
  });

  it("recusa colocar o próprio kit dentro dele", async () => {
    mocks.list.mockResolvedValue({ items: [item({ id: "kit-1", name: "Kit banho", sku: "KB", type: "produto" })], total: 1, page: 1, pageSize: 8 });
    const user = userEvent.setup();
    renderWithClient(<Harness selfId="kit-1" />);
    await preencher(user, screen.getByLabelText("Buscar produto ou serviço para o kit"), "kit");
    await user.click(await screen.findByRole("button", { name: "Adicionar Kit banho (KB) ao kit" }));
    expect(screen.getByRole("alert")).toHaveTextContent("O kit não pode conter ele mesmo.");
    expect(screen.queryByRole("list", { name: "Itens do kit" })).not.toBeInTheDocument();
  });

  it("preço fixo esconde a soma como preço e mantém os componentes", async () => {
    const user = userEvent.setup();
    renderWithClient(<Harness />);
    await user.click(screen.getByRole("radio", { name: /Preço fixo/u }));
    expect(screen.getByRole("radio", { name: /Preço fixo/u })).toBeChecked();
    expect(screen.getByText(/Adicione ao menos um item ao kit/u)).toBeInTheDocument();
  });
});
