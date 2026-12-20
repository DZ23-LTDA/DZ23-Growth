import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BranchProfileKey } from "@/app/modules/branch-profiles";
import { expectNoAxeViolations } from "@/test/axe";

import { NewRecordMenu } from "./NewRecordMenu";

const state = vi.hoisted(() => ({
  can: (() => true) as (resource: string, action: string) => boolean,
  branch: "nao_definido" as BranchProfileKey,
}));

vi.mock("./useNewRecordAccess", () => ({ useNewRecordCan: () => state.can }));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES[state.branch] };
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="local">{`${location.pathname}${location.search}`}</output>;
}

function renderMenu() {
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <NewRecordMenu />
      <LocationProbe />
    </MemoryRouter>,
  );
}

async function openMenu() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Novo" }));
  return { user, menu: await screen.findByRole("menu", { name: "Novo" }) };
}

describe("Menu Novo (F1-G3)", () => {
  beforeEach(() => {
    state.can = () => true;
    state.branch = "nao_definido";
  });

  it("lista só os tipos com formulário funcionando na F5, com o atalho ao lado", async () => {
    renderMenu();
    const { menu } = await openMenu();
    const nomes = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
    // F2-J1: Novo fornecedor (N F), Nova venda (N V) e Novo orçamento (N O) entram na virada.
    expect(nomes).toEqual([
      "Novo clienteN C",
      "Novo fornecedorN F",
      "Novo produtoN P",
      "Novo serviçoN S",
      "Nova tarefaN A",
      "Novo compromissoN E",
      "Nova oportunidadeN L",
      "Nova receitaN R",
      "Nova despesaN D",
      "Novo contratoN K",
      "Nova vendaN V",
      "Novo orçamentoN O",
      // F3-J1: o financeiro entra na virada (a nota fiscal só na F4).
      "Nova transferênciaN T",
      "Nova cobrançaN B",
      "Importar extratoN I",
      // F4-J1: a nota fiscal entra com a virada da F4 (para quem pode criar nota).
      "Nova nota fiscalN N",
      // F5-J1: com a virada entram o pedido de compra (que substitui a "Nova compra") e a OS.
      "Novo pedido de compraN G",
      "Nova OSN W",
    ]);
  });

  it("F4-J1: sem fiscal.create o menu Novo não lista Nova nota fiscal (N N)", async () => {
    state.can = (resource, action) => !(resource === "fiscal" && action === "create");
    renderMenu();
    const { menu } = await openMenu();
    expect(within(menu).queryByRole("menuitem", { name: /nota fiscal/iu })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /Novo cliente/u })).toBeInTheDocument();
  });

  it("F2-J1: sem create em fornecedores e vendas, Novo fornecedor, Nova venda e Novo orçamento somem", async () => {
    state.can = (resource, action) => !(action === "create" && (resource === "suppliers" || resource === "sales"));
    renderMenu();
    const { menu } = await openMenu();
    expect(within(menu).queryByRole("menuitem", { name: /fornecedor|venda|orçamento|oportunidade/iu })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /Novo cliente/u })).toBeInTheDocument();
  });

  it("segue a ordem do ramo (serviços: compromisso, OS, cliente…)", async () => {
    state.branch = "servicos";
    renderMenu();
    const { menu } = await openMenu();
    const primeiros = within(menu).getAllByRole("menuitem").slice(0, 3).map((item) => item.textContent);
    // F5-J1: a Nova OS vem logo depois do compromisso em serviços.
    expect(primeiros).toEqual(["Novo compromissoN E", "Nova OSN W", "Novo clienteN C"]);
  });

  it("vendedor sem products.create não vê Novo produto nem Novo serviço", async () => {
    state.can = (resource, action) => !(resource === "products" && action === "create");
    renderMenu();
    const { menu } = await openMenu();
    expect(within(menu).queryByRole("menuitem", { name: /Novo produto/u })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /Novo serviço/u })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /Novo cliente/u })).toBeInTheDocument();
  });

  it("escolher um item abre o formulário na tela do registro", async () => {
    renderMenu();
    const { user, menu } = await openMenu();
    await user.click(within(menu).getByRole("menuitem", { name: /Nova receita/u }));
    expect(screen.getByTestId("local")).toHaveTextContent("/dashboard/financeiro?novo=1&tipo=receber");
  });

  it("sem nenhum tipo permitido o botão não aparece (nada anunciado sem funcionar)", () => {
    state.can = () => false;
    renderMenu();
    expect(screen.queryByRole("button", { name: "Novo" })).toBeNull();
  });

  it("menu aberto sem violações de acessibilidade", async () => {
    const { container } = renderMenu();
    await openMenu();
    await expectNoAxeViolations(document.body);
    expect(container).toBeTruthy();
  });
});
