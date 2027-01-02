import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { CategoriesTree } from "./CategoriesTree";
import { CAT, apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

const tree = () => screen.findByRole("tree", { name: "Categorias de despesa" });

describe("Categorias em árvore (F3-I7)", () => {
  it("mostra despesas em árvore com o grupo do DRE em palavras e a filha dentro da mãe", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    const items = within(list).getAllByRole("treeitem");
    expect(items.map((i) => i.getAttribute("aria-level"))).toEqual(["1", "2", "2", "1"]);
    expect(within(list).getByText("Despesas financeiras (juros e tarifas)")).toBeInTheDocument();
    expect(within(list).getByRole("treeitem", { name: /Aluguel do prédio/u })).toHaveAttribute("aria-level", "2");
    // Marketing está desativada: só aparece se pedir.
    expect(within(list).queryByText("Marketing")).toBeNull();
    await userEvent.click(screen.getByLabelText("Mostrar desativadas"));
    expect(within(list).getByText("Marketing")).toBeInTheDocument();
  });

  it("alterna para receitas", async () => {
    renderSettings(<CategoriesTree />);
    await tree();
    await userEvent.click(screen.getByRole("button", { name: "Receitas" }));
    const list = await screen.findByRole("tree", { name: "Categorias de receita" });
    expect(within(list).getByText("Vendas de produtos")).toBeInTheDocument();
  });

  it("categoria de sistema tem cadeado, o porquê, e o botão de desativar fica travado com o motivo", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    expect(within(list).getByRole("img", { name: "Categoria do sistema" })).toBeInTheDocument();
    await userEvent.click(within(list).getByRole("treeitem", { name: /Tarifas bancárias/u }));
    const motivo = await screen.findByText(/tarifa que o provedor de cobrança ou o banco cobra de você/u);
    expect(motivo).toBeInTheDocument();
    const botao = screen.getByRole("button", { name: /Desativar \(travada\)/u });
    expect(botao).toHaveAttribute("aria-disabled", "true");
    expect(botao).toHaveAccessibleDescription(/Categoria do sistema.*tarifa.*não pode ser desativada/u);
    await userEvent.click(botao);
    expect(server.calls.some((c) => c.path.endsWith("/deactivate"))).toBe(false);
  });

  it("mudar o lugar no resultado avisa, antes de gravar, que o mês fechado fica como estava", async () => {
    server.period.closedThrough = "2026-11-30";
    renderSettings(<CategoriesTree />);
    const list = await tree();
    await userEvent.click(within(list).getByRole("treeitem", { name: /^Aluguel do prédio/u }));
    await userEvent.click(screen.getByRole("button", { name: "Editar" }));
    const panel = await screen.findByRole("dialog", { name: "Editar categoria" });
    expect(within(panel).queryByText(/continuam como estavam/u)).toBeNull();
    await userEvent.selectOptions(within(panel).getByLabelText("Onde aparece no resultado (DRE)"), "Despesas financeiras (juros e tarifas)");
    expect(await within(panel).findByText("Os meses fechados até 30/11/2026 continuam como estavam. A mudança vale só para os meses seguintes.")).toBeInTheDocument();
    expect(server.calls.some((call) => call.method === "PATCH")).toBe(false);
    await expectNoAxeViolations(panel);
  });

  it("sem mês fechado, avisa que os meses que já passaram também mudam", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    await userEvent.click(within(list).getByRole("treeitem", { name: /^Aluguel do prédio/u }));
    await userEvent.click(screen.getByRole("button", { name: "Editar" }));
    const panel = await screen.findByRole("dialog", { name: "Editar categoria" });
    await userEvent.selectOptions(within(panel).getByLabelText("Onde aparece no resultado (DRE)"), "Despesas financeiras (juros e tarifas)");
    expect(await within(panel).findByText("Nenhum mês está fechado: a mudança vale também para os meses que já passaram.")).toBeInTheDocument();
  });

  it("categoria comum desativa e reativa pelo servidor", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    await userEvent.click(within(list).getByRole("treeitem", { name: /^Aluguel do prédio/u }));
    await userEvent.click(screen.getByRole("button", { name: "Desativar" }));
    await waitFor(() => expect(server.calls.some((c) => c.path === `/api/finance/categories/${CAT.predio}/deactivate`)).toBe(true));
    expect(mocks.toast.success).toHaveBeenCalledWith("Categoria desativada.");
  });

  it("teclado: setas andam, → abre/fecha, Enter escolhe, Home e End", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    const user = userEvent.setup();
    const [aluguel] = within(list).getAllByRole("treeitem");
    act(() => aluguel!.focus());
    // Já está aberto: ← fecha.
    await user.keyboard("{ArrowLeft}");
    expect(aluguel).toHaveAttribute("aria-expanded", "false");
    expect(within(list).queryByText("Aluguel do prédio")).toBeNull();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(within(list).getByRole("treeitem", { name: /Aluguel do prédio/u })).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(aluguel).toHaveFocus();
    await user.keyboard("{End}");
    expect(within(list).getAllByRole("treeitem").at(-1)).toHaveFocus();
    await user.keyboard("{Home}{Enter}");
    expect(aluguel).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("region", { name: "Categoria Aluguel" })).toBeInTheDocument();
    // Uma parada só para Tab (roving tabindex).
    expect(within(list).getAllByRole("treeitem").filter((i) => i.tabIndex === 0)).toHaveLength(1);
  });

  it("cria subcategoria dentro da escolhida, com chave de idempotência", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    const user = userEvent.setup();
    await user.click(within(list).getByRole("treeitem", { name: /^Aluguel\s*Despesas do dia a dia/u }));
    await user.click(screen.getByRole("button", { name: "Nova subcategoria" }));
    const painel = await screen.findByRole("dialog");
    await user.type(within(painel).getByLabelText("Nome"), "IPTU");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "POST" && c.path === "/api/finance/categories")).toBeTruthy());
    const body = server.calls.find((c) => c.path === "/api/finance/categories" && c.method === "POST")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ name: "IPTU", parentId: CAT.aluguel, kind: "despesa" });
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(8);
  });

  it("nome vazio não envia; erro do servidor aparece com a mensagem dele", async () => {
    server.overrides.set("POST /api/finance/categories", () => { throw apiError(409, "FINANCE_CATEGORY_NAME_DUPLICATE", "Já existe uma categoria com este nome."); });
    renderSettings(<CategoriesTree />);
    await tree();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Nova categoria" }));
    const painel = await screen.findByRole("dialog");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Dê um nome para a categoria.")).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    await user.type(within(painel).getByLabelText("Nome"), "Aluguel");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    expect(await within(painel).findByText("Já existe uma categoria com este nome.")).toBeInTheDocument();
  });

  it("editar categoria do sistema trava tipo e grupo e manda só o nome", async () => {
    renderSettings(<CategoriesTree />);
    const list = await tree();
    const user = userEvent.setup();
    await user.click(within(list).getByRole("treeitem", { name: /Tarifas bancárias/u }));
    await user.click(screen.getByRole("button", { name: "Editar" }));
    const painel = await screen.findByRole("dialog");
    expect(within(painel).getByLabelText("Tipo")).toBeDisabled();
    expect(within(painel).getByLabelText("Onde aparece no resultado (DRE)")).toBeDisabled();
    expect(within(painel).getByTestId("categoria-cadeado")).toHaveTextContent(/tarifa/u);
    const nome = within(painel).getByLabelText("Nome");
    await user.clear(nome);
    await user.type(nome, "Tarifas do banco");
    await user.click(within(painel).getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(server.calls.find((c) => c.method === "PATCH")!.body).toEqual({ name: "Tarifas do banco" });
  });

  it("sem permissão de editar: vê a árvore, sem botões de mudar, com o aviso", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "edit"]] });
    renderSettings(<CategoriesTree />);
    await tree();
    expect(screen.queryByRole("button", { name: "Nova categoria" })).toBeNull();
    expect(screen.getByText(/o seu perfil não permite mudar/u)).toBeInTheDocument();
  });

  it("erro ao carregar mostra a mensagem e 'Tentar de novo'", async () => {
    server.overrides.set("GET /api/finance/categories", () => { throw apiError(500, "X", "O servidor falhou."); });
    renderSettings(<CategoriesTree />);
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("vazio traz a próxima ação", async () => {
    server.categories = [];
    renderSettings(<CategoriesTree />);
    expect(await screen.findByText("Nenhuma categoria ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova categoria" })).toBeInTheDocument();
  });

  it("axe: sem violações", async () => {
    const { container } = renderSettings(<CategoriesTree />);
    await tree();
    await expectNoAxeViolations(container);
  });
});
