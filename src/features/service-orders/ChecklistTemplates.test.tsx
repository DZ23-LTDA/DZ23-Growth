import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ChecklistTemplates } from "./ChecklistTemplates";
import { TEMPLATE_ID, installFake, makeTemplate, newFake, renderOs, type FakeServiceOrders, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  fake = newFake();
  installFake(mockedApi, fake);
});

const bodiesOf = (method: string) => fake.bodies.filter((call) => call.method === method);

describe("ChecklistTemplates — modelos de checklist da OS (REQ-F5-081, FIX-O11C)", () => {
  it("lista os modelos com a situação e a quantidade de itens; sem modelo, convida a criar o primeiro", async () => {
    fake.templates = [makeTemplate(), { ...makeTemplate(), id: "ffffffff-0000-4000-8000-000000000002", name: "Saída do equipamento", active: false }];
    renderOs(<ChecklistTemplates />);
    const list = await screen.findByRole("list", { name: "Modelos de checklist" });
    const first = within(list).getByRole("listitem", { name: "Entrada do equipamento" });
    expect(within(first).getByText("Ativo")).toBeInTheDocument();
    expect(within(first).getByText("2 itens")).toBeInTheDocument();
    const second = within(list).getByRole("listitem", { name: "Saída do equipamento" });
    expect(within(second).getByText("Desativado")).toBeInTheDocument();
    expect(within(second).getByRole("button", { name: "Reativar Saída do equipamento" })).toBeInTheDocument();
  });

  it("sem nenhum modelo, diz como começar", async () => {
    fake.templates = [];
    renderOs(<ChecklistTemplates />);
    expect(await screen.findByText(/Nenhum modelo de checklist cadastrado/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Novo modelo" })).toBeInTheDocument();
  });

  it("cria um modelo: nome, itens (texto, tipo, obrigatório), na ordem da tela", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Novo modelo" }));
    const form = await screen.findByRole("form", { name: "Novo modelo de checklist" });
    await user.type(within(form).getByLabelText("Nome do modelo"), "Revisão final");
    await user.type(within(form).getByLabelText("Texto do item 1"), "Testou a tela?");
    await user.selectOptions(within(form).getByLabelText("Tipo do item 1"), "sim_nao");
    await user.click(within(form).getByRole("checkbox", { name: "Item 1 é obrigatório" }));
    await user.click(within(form).getByRole("button", { name: "Adicionar item" }));
    await user.type(within(form).getByLabelText("Texto do item 2"), "Tensão medida (V)");
    await user.selectOptions(within(form).getByLabelText("Tipo do item 2"), "numero");
    await user.click(within(form).getByRole("button", { name: "Salvar modelo" }));
    await waitFor(() => expect(bodiesOf("POST")).toHaveLength(1));
    expect(bodiesOf("POST")[0]!.path).toBe("/api/service-orders/checklist-templates");
    expect(bodiesOf("POST")[0]!.body).toEqual({
      name: "Revisão final",
      items: [
        { key: "item_1", label: "Testou a tela?", type: "sim_nao", required: true },
        { key: "item_2", label: "Tensão medida (V)", type: "numero", required: false },
      ],
    });
    expect(await screen.findByRole("listitem", { name: "Revisão final" })).toBeInTheDocument();
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("edita: reordena os itens e troca o texto de um deles; as chaves não mudam e o corpo leva o modelo inteiro na ordem da tela", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Editar Entrada do equipamento" }));
    const form = await screen.findByRole("form", { name: "Editar modelo de checklist" });
    expect(within(form).getByLabelText("Nome do modelo")).toHaveValue("Entrada do equipamento");
    expect(within(form).getByLabelText("Texto do item 1")).toHaveValue("O equipamento liga?");
    expect(within(form).getByRole("button", { name: "Subir o item 1" })).toBeDisabled();
    expect(within(form).getByRole("button", { name: "Descer o item 2" })).toBeDisabled();
    await user.click(within(form).getByRole("button", { name: "Descer o item 1" }));
    expect(within(form).getByLabelText("Texto do item 1")).toHaveValue("Acessórios entregues");
    const second = within(form).getByLabelText("Texto do item 2");
    await user.clear(second);
    await user.type(second, "O equipamento liga sozinho?");
    await user.click(within(form).getByRole("button", { name: "Salvar modelo" }));
    await waitFor(() => expect(bodiesOf("PATCH")).toHaveLength(1));
    expect(bodiesOf("PATCH")[0]!.path).toBe(`/api/service-orders/checklist-templates/${TEMPLATE_ID}`);
    expect(bodiesOf("PATCH")[0]!.body).toEqual({
      name: "Entrada do equipamento",
      items: [
        { key: "acessorios", label: "Acessórios entregues", type: "texto", required: false },
        { key: "liga", label: "O equipamento liga sozinho?", type: "sim_nao", required: false },
      ],
    });
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
  });

  it("remove um item da lista de itens, mas não deixa o modelo sem item", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Editar Entrada do equipamento" }));
    const form = await screen.findByRole("form", { name: "Editar modelo de checklist" });
    await user.click(within(form).getByRole("button", { name: "Remover o item 1" }));
    expect(within(form).getByLabelText("Texto do item 1")).toHaveValue("Acessórios entregues");
    expect(within(form).queryByLabelText("Texto do item 2")).toBeNull();
    expect(within(form).getByRole("button", { name: "Remover o item 1" })).toBeDisabled();
  });

  it("desativa e reativa pelo botão, sem apagar nada", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Desativar Entrada do equipamento" }));
    await waitFor(() => expect(bodiesOf("PATCH")).toHaveLength(1));
    expect(bodiesOf("PATCH")[0]!.body).toEqual({ active: false });
    const item = await screen.findByRole("listitem", { name: "Entrada do equipamento" });
    expect(await within(item).findByText("Desativado")).toBeInTheDocument();
    await user.click(within(item).getByRole("button", { name: "Reativar Entrada do equipamento" }));
    await waitFor(() => expect(bodiesOf("PATCH")).toHaveLength(2));
    expect(bodiesOf("PATCH")[1]!.body).toEqual({ active: true });
    expect(await within(item).findByText("Ativo")).toBeInTheDocument();
  });

  it("mostra o erro do servidor em português e mantém o que a pessoa digitou", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/service-orders/checklist-templates", () => {
      throw apiError(422, "SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID", "Modelo de checklist fora das regras: de 1 a 100 itens, chave única (a-z, 0-9, _), rótulo e tipo sim_nao, texto ou numero.");
    });
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Novo modelo" }));
    const form = await screen.findByRole("form", { name: "Novo modelo de checklist" });
    await user.type(within(form).getByLabelText("Nome do modelo"), "Revisão final");
    await user.type(within(form).getByLabelText("Texto do item 1"), "Testou?");
    await user.click(within(form).getByRole("button", { name: "Salvar modelo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Modelo de checklist fora das regras");
    expect(within(form).getByLabelText("Nome do modelo")).toHaveValue("Revisão final");
  });

  it("erro ao desativar também aparece em português", async () => {
    const user = userEvent.setup();
    fake.forced.set(`PATCH /api/service-orders/checklist-templates/${TEMPLATE_ID}`, () => {
      throw apiError(403, "ACCESS_OWN_ONLY", "Seu acesso só vale para as suas ordens de serviço; esta ação é da empresa inteira.");
    });
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Desativar Entrada do equipamento" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Seu acesso só vale para as suas ordens de serviço");
  });

  // FIX-O12D (T-O11-07): o PATCH de um modelo que sumiu (outra pessoa mexeu, ou é de outra empresa) volta 404.
  const MISSING_MESSAGE = "Modelo de checklist não encontrado nesta empresa. Atualize a lista de modelos.";
  const listCalls = () => mockedApi.get.mock.calls.filter((call) => call[0] === "/api/service-orders/checklist-templates").length;

  it("404 ao desativar: avisa que o modelo sumiu e recarrega a lista", async () => {
    const user = userEvent.setup();
    fake.forced.set(`PATCH /api/service-orders/checklist-templates/${TEMPLATE_ID}`, () => {
      throw apiError(404, "SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN", MISSING_MESSAGE);
    });
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Desativar Entrada do equipamento" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Este modelo não existe mais nesta empresa. A lista foi atualizada.");
    await waitFor(() => expect(listCalls()).toBe(2));
  });

  it("404 ao salvar a edição: fecha o formulário, avisa que o modelo sumiu e recarrega a lista", async () => {
    const user = userEvent.setup();
    fake.forced.set(`PATCH /api/service-orders/checklist-templates/${TEMPLATE_ID}`, () => {
      throw apiError(404, "SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN", MISSING_MESSAGE);
    });
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Editar Entrada do equipamento" }));
    const form = await screen.findByRole("form", { name: "Editar modelo de checklist" });
    await user.click(within(form).getByRole("button", { name: "Salvar modelo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Este modelo não existe mais nesta empresa. A lista foi atualizada.");
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    await waitFor(() => expect(listCalls()).toBe(2));
  });

  it("não envia nada quando falta o nome ou o texto de um item (avisa na tela)", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Novo modelo" }));
    const form = await screen.findByRole("form", { name: "Novo modelo de checklist" });
    await user.click(within(form).getByRole("button", { name: "Salvar modelo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Informe o nome do modelo.");
    await user.type(within(form).getByLabelText("Nome do modelo"), "Revisão final");
    await user.click(within(form).getByRole("button", { name: "Salvar modelo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Escreva o texto de todos os itens.");
    expect(bodiesOf("POST")).toHaveLength(0);
  });

  it("cancelar fecha o formulário sem gravar", async () => {
    const user = userEvent.setup();
    renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Novo modelo" }));
    await user.type(await screen.findByLabelText("Nome do modelo"), "Rascunho");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(screen.queryByRole("form")).toBeNull();
    expect(bodiesOf("POST")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Novo modelo" })).toBeInTheDocument();
  });

  it("sem permissão de editar, só lê: nenhum botão de criar, editar ou desativar", async () => {
    mocks.access.options = { denyActions: [["service_orders", "edit"]] };
    renderOs(<ChecklistTemplates />);
    expect(await screen.findByRole("listitem", { name: "Entrada do equipamento" })).toBeInTheDocument();
    for (const name of [/Novo modelo/u, /^Editar/u, /^Desativar/u, /^Reativar/u]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("enquanto carrega mostra o carregando; se a lista falha, diz o que fazer", async () => {
    fake.forced.set("GET /api/service-orders/checklist-templates", () => new Promise(() => undefined));
    const view = renderOs(<ChecklistTemplates />);
    expect(await screen.findByText("Carregando os modelos de checklist…")).toBeInTheDocument();
    view.unmount();
    fake.forced.set("GET /api/service-orders/checklist-templates", () => { throw apiError(500, "INTERNAL", "Erro interno"); });
    renderOs(<ChecklistTemplates />);
    expect(await screen.findByText(/Não foi possível carregar os modelos de checklist/u)).toBeInTheDocument();
  });

  it("em 390 px o formulário abre e não tem violações de acessibilidade (o teste não mede rolagem horizontal)", async () => {
    setViewport(390);
    const user = userEvent.setup();
    const view = renderOs(<ChecklistTemplates />);
    await user.click(await screen.findByRole("button", { name: "Novo modelo" }));
    await screen.findByRole("form", { name: "Novo modelo de checklist" });
    await expectNoAxeViolations(view.container);
  });

  it("a lista, sozinha, também não tem violações de acessibilidade", async () => {
    const view = renderOs(<ChecklistTemplates />);
    await screen.findByRole("list", { name: "Modelos de checklist" });
    await expectNoAxeViolations(view.container);
  });
});
