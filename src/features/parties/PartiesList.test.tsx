import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";
import type { FakeAccessOptions } from "@/test/access";

import { PartiesList } from "./PartiesList";
import { apiError, apiMock, makeParty, makeSummary, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/ds/RecordHistory", () => ({ RecordHistory: () => <p>histórico</p> }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const MARIA = makeParty({ addresses: [{ kind: "principal", city: "Campinas", state: "SP" }] });
const PADARIA = makeParty({
  id: "22222222-2222-4222-8222-222222222222", kind: "pj", name: "Padaria Pão Bom Ltda", tradeName: "Pão Bom",
  document: { kind: "cnpj", value: "11222333000181" }, email: undefined, phone: "(11) 4000-1000",
});
const listState = vi.hoisted(() => ({ items: [] as unknown[], error: null as Error | null }));
const matchMediaOriginal = window.matchMedia;
const larguraOriginal = window.innerWidth;

function listCalls() {
  return mockedApi.get.mock.calls.filter(([path]) => path === "/api/parties").map(([, options]) => (options as { query: Record<string, unknown> }).query);
}

function renderList(props: Partial<Parameters<typeof PartiesList>[0]> = {}, url = "/dashboard/contatos") {
  return renderWithProviders(<PartiesList role="customer" {...props} />, { url });
}

describe("PartiesList (F2-G1)", () => {
  beforeEach(() => {
    accessState.options = {};
    listState.items = [MARIA, PADARIA];
    listState.error = null;
    toast.error.mockReset();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, {
      get: (path) => {
        if (path === "/api/parties") {
          if (listState.error) throw listState.error;
          return ok({ items: listState.items, total: listState.items.length, page: 1, pageSize: 20 });
        }
        const found = (listState.items as Array<{ id: string }>).find((party) => path === `/api/parties/${party.id}`);
        if (found) return ok(found);
        if (path.endsWith("/summary")) return ok(makeSummary());
        if (path === "/api/price-lists" || path === "/api/salespeople") return ok({ items: [] });
        throw new Error(`GET inesperado ${path}`);
      },
    });
    setViewport(1280);
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: larguraOriginal });
  });

  it("lista clientes (role=customer, ativos) com documento formatado e cidade", async () => {
    renderList();
    const table = await screen.findByRole("table", { name: "Clientes" });
    expect(within(table).getByText("Maria Souza")).toBeInTheDocument();
    expect(within(table).getByText("529.982.247-25")).toBeInTheDocument();
    expect(within(table).getByText("11.222.333/0001-81")).toBeInTheDocument();
    expect(within(table).getByText("Campinas/SP")).toBeInTheDocument();
    expect(listCalls()[0]).toMatchObject({ role: "customer", active: "true", page: 1 });
  });

  it("busca por documento com máscara vai ao servidor como digitada (ele aceita com ou sem máscara)", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Clientes" });
    await preencher(user, screen.getByLabelText("Buscar"), "11.222.333/0001-81");
    await waitFor(() => expect(listCalls().some((query) => query.q === "11.222.333/0001-81")).toBe(true));
  });

  it("filtros de etiqueta e situação viram parâmetros da lista", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Clientes" });
    await user.selectOptions(screen.getByLabelText("Situação"), "todos");
    await preencher(user, screen.getByLabelText("Etiqueta"), "vip");
    await waitFor(() => expect(listCalls().some((query) => query.tag === "vip" && !("active" in query))).toBe(true));
  });

  it("em 390 px vira lista de cartões (sem tabela) e o cartão abre a ficha", async () => {
    setViewport(390);
    const user = userEvent.setup();
    renderList();
    const list = await screen.findByRole("list", { name: "Clientes" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(within(list).getAllByRole("button")[0]!);
    expect(await screen.findByRole("dialog", { name: "Maria Souza" })).toBeInTheDocument();
  });

  it("?registro=<id> abre a ficha do cadastro, mesmo fora da página carregada", async () => {
    renderList({}, `/dashboard/contatos?registro=${PADARIA.id}`);
    expect(await screen.findByRole("dialog", { name: "Padaria Pão Bom Ltda" })).toBeInTheDocument();
  });

  it("?novo=1 sem permissão de criar avisa e não abre o formulário", async () => {
    accessState.options = { denyActions: [["customers", "create"]] };
    renderList({}, "/dashboard/contatos?novo=1");
    await screen.findByRole("table", { name: "Clientes" });
    expect(screen.queryByRole("dialog", { name: "Novo cliente" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Novo cliente" })).not.toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("Seu perfil não permite criar clientes.", expect.anything());
  });

  it("?novo=1 com permissão abre o formulário de novo cliente", async () => {
    renderList({}, "/dashboard/contatos?novo=1");
    expect(await screen.findByRole("dialog", { name: "Novo cliente" })).toBeInTheDocument();
  });

  it("lista vazia: convite para cadastrar e as ações extras (emptyActions)", async () => {
    listState.items = [];
    renderList({ emptyActions: <button type="button">Importar planilha</button> });
    expect(await screen.findByText("Nenhum cliente cadastrado ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importar planilha" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Novo cliente" }).length).toBeGreaterThan(0);
  });

  it("ações extras do cabeçalho (headerActions, F2-G7) ficam ao lado de Novo cliente", async () => {
    renderList({ headerActions: <a href="/importar">Importar</a> });
    const header = screen.getByRole("heading", { level: 1, name: "Clientes" }).closest("header")!;
    expect(within(header).getByRole("link", { name: "Importar" })).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: "Novo cliente" })).toBeInTheDocument();
  });

  it("busca sem resultado diz isso e oferece limpar os filtros", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Clientes" });
    listState.items = [];
    await preencher(user, screen.getByLabelText("Buscar"), "zzz");
    expect(await screen.findByText("Nenhum cadastro encontrado")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Limpar filtros" }));
    expect(screen.getByLabelText("Buscar")).toHaveValue("");
  });

  it("403 do servidor mostra \"sem permissão\" (nada de lista vazia enganosa)", async () => {
    listState.error = apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso");
    renderList();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (axe), em tela larga e em 390 px", async () => {
    const wide = renderList();
    await screen.findByRole("table", { name: "Clientes" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = renderList();
    await screen.findByRole("list", { name: "Clientes" });
    await expectNoAxeViolations(narrow.container);
  });
});
