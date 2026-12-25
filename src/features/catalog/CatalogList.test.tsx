import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import type { CatalogItem } from "./api";
import { CatalogList } from "./CatalogList";
import { renderWithClient, restoreViewport, setViewport } from "./test-utils";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  categories: vi.fn(),
  remove: vi.fn(),
  duplicate: vi.fn(),
  access: { current: null as null | ReturnType<typeof import("@/test/access").fakeAccess> },
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  listCatalogItems: mocks.list,
  getCatalogItem: mocks.get,
  listCatalogCategories: mocks.categories,
  deleteCatalogItem: mocks.remove,
  duplicateCatalogItem: mocks.duplicate,
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

function item(over: Partial<CatalogItem>): CatalogItem {
  return {
    id: "p1", type: "produto", format: "simples", name: "Arroz 5 kg", sku: "ARZ-5", unit: "UN", salePriceCents: 2990,
    fiscal: { ncm: "10063021" }, variants: [], kit: null, active: true, ownerId: "u", isDemo: false, createdAt: "", updatedAt: "", version: "v1", ...over,
  };
}

const PRODUTOS = [
  item({}),
  item({ id: "p2", name: "Camiseta", sku: "CAM", salePriceCents: 4990, format: "com_variacao", variants: [
    { id: "v1", attributes: { Tamanho: "P" }, sku: "CAM-P", active: true },
    { id: "v2", attributes: { Tamanho: "M" }, sku: "CAM-M", active: true },
  ], active: false }),
];

beforeEach(() => {
  mocks.access.current = fakeAccess();
  mocks.list.mockReset().mockResolvedValue({ items: PRODUTOS, total: 2, page: 1, pageSize: 50 });
  mocks.get.mockReset();
  mocks.categories.mockReset().mockResolvedValue([{ id: "c1", name: "Mercearia" }]);
  mocks.remove.mockReset();
  mocks.duplicate.mockReset();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
  setViewport(1280);
});

afterEach(() => restoreViewport());

describe("CatalogList (F2-G2)", () => {
  it("lista produtos do catálogo novo com preço em reais, variações e situação", async () => {
    const { container } = renderWithClient(<CatalogList />);
    const tabela = await screen.findByRole("table", { name: "Produtos" });
    expect(within(tabela).getByText("Arroz 5 kg")).toBeInTheDocument();
    expect(within(tabela).getByText("R$ 29,90")).toBeInTheDocument();
    expect(within(tabela).getByText("2 variações")).toBeInTheDocument();
    expect(within(tabela).getByText("Inativo")).toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({ type: "produto", page: 1 }));
    await expectNoAxeViolations(container);
  });

  it("serviços aparecem como serviço, sem coluna de estoque", async () => {
    mocks.list.mockResolvedValue({ items: [item({ id: "s1", type: "servico", name: "Instalação", sku: "INST" })], total: 1, page: 1, pageSize: 50 });
    const user = userEvent.setup();
    renderWithClient(<CatalogList />);
    await user.click(await screen.findByRole("tab", { name: /Serviços/u }));
    const tabela = await screen.findByRole("table", { name: "Serviços" });
    expect(within(tabela).getByText("Instalação")).toBeInTheDocument();
    expect(screen.queryByText("Estoque")).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ type: "servico" })));
    expect(screen.getByRole("button", { name: "Novo serviço" })).toBeInTheDocument();
  });

  it("a busca vai para a API (nome, SKU, GTIN ou NCM)", async () => {
    const user = userEvent.setup();
    renderWithClient(<CatalogList />);
    await screen.findByRole("table", { name: "Produtos" });
    await preencher(user, screen.getByLabelText("Buscar no catálogo"), "arroz");
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(expect.objectContaining({ q: "arroz", page: 1 })));
  });

  it("sem permissão de criar ou editar, somem os botões de criar e de reajustar", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["products", "create"], ["products", "edit"], ["products", "delete"]] });
    renderWithClient(<CatalogList />);
    await screen.findByRole("table", { name: "Produtos" });
    expect(screen.queryByRole("button", { name: "Novo produto" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reajustar preços" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Excluir Arroz 5 kg" })).not.toBeInTheDocument();
  });

  it("catálogo vazio mostra a próxima ação e as ações extras (emptyActions)", async () => {
    mocks.list.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 });
    renderWithClient(<CatalogList emptyActions={<button type="button">Importar planilha</button>} />);
    expect(await screen.findByText("Nenhum produto cadastrado")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importar planilha" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cadastrar produto" })).toBeInTheDocument();
  });

  it("ações extras do cabeçalho (headerActions, F2-G7)", async () => {
    renderWithClient(<CatalogList headerActions={<a href="/importar">Importar</a>} />);
    const header = screen.getByRole("heading", { level: 1, name: "Catálogo" }).closest("header")!;
    expect(within(header).getByRole("link", { name: "Importar" })).toBeInTheDocument();
  });

  it("excluir item em uso explica que é para inativar", async () => {
    mocks.remove.mockRejectedValue(new ApiError({
      code: "conflict", httpStatus: 409,
      message: "Este item está em uso (kit, tabela de preço, venda ou contrato). Inative em vez de excluir.",
      details: { serverCode: "CATALOG_ITEM_IN_USE" },
    }));
    const user = userEvent.setup();
    renderWithClient(<CatalogList />);
    await user.click(await screen.findByRole("button", { name: "Excluir Arroz 5 kg" }));
    const confirmar = await screen.findByRole("alertdialog");
    await user.click(within(confirmar).getByRole("button", { name: "Excluir" }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringMatching(/Inative em vez de excluir/u)));
  });

  it("erro ao carregar mostra 'Tentar de novo'", async () => {
    mocks.list.mockRejectedValue(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    renderWithClient(<CatalogList />);
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("em 390 px vira lista de cartões, sem tabela", async () => {
    setViewport(390);
    const { container } = renderWithClient(<CatalogList />);
    const lista = await screen.findByRole("list", { name: "Produtos" });
    expect(within(lista).getByText("Arroz 5 kg")).toBeInTheDocument();
    // As ações principais ficam no cartão (sem tabela com rolagem lateral).
    expect(within(lista).getByRole("button", { name: "Editar Arroz 5 kg" })).toBeInTheDocument();
    expect(within(lista).getByRole("button", { name: "Excluir Arroz 5 kg" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("F2-J1: as abas quebram linha em tela estreita, sem caixa de rolagem lateral (gate de 390 px)", async () => {
    setViewport(390);
    renderWithClient(<CatalogList />);
    const abas = await screen.findByRole("tablist");
    expect(abas.className).toMatch(/\bflex-wrap\b/u);
    expect(abas.className).not.toMatch(/\bmin-w-max\b/u);
    for (let node = abas.parentElement; node; node = node.parentElement) {
      expect(node.className, "nenhum ancestral com rolagem lateral").not.toMatch(/\boverflow-x-(auto|scroll)\b/u);
    }
  });

  it("?registro=<id> abre o item para editar e ?novo=1&tipo=servico abre um serviço novo", async () => {
    mocks.get.mockResolvedValue({ item: item({ id: "p9", name: "Feijão" }), warnings: [] });
    renderWithClient(<CatalogList />, "/dashboard/produtos?registro=p9");
    expect(await screen.findByRole("dialog", { name: "Editar Feijão" })).toBeInTheDocument();
  });

  it("?novo=1&tipo=servico abre o formulário de serviço na aba de serviços", async () => {
    renderWithClient(<CatalogList />, "/dashboard/produtos?novo=1&tipo=servico");
    expect(await screen.findByRole("dialog", { name: "Novo serviço" })).toBeInTheDocument();
    // Com o painel aberto o resto da página fica oculto para a tecnologia assistiva (`hidden: true`).
    expect(screen.getByRole("tab", { name: /Serviços/u, hidden: true })).toHaveAttribute("aria-selected", "true");
  });
});
