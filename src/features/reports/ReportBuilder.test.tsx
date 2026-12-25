import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";
import type { MembershipRole } from "@/types/tenant";

import {
  ACCESS_ADMIN, ACCESS_DONO, ACCESS_FINANCEIRO, ACCESS_PERSONALIZADO, ACCESS_SOMENTE_LEITURA, ACCESS_VENDEDORA, DATASET_TITULOS, DATASET_VENDAS_ITENS, READ_PERMISSIONS,
  builderResult, definitionView, renderBuilder, serveApi, setServerPermissions, setServerProfile, type FakeCall, type FakeHandler,
} from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

let profile: EffectiveAccess | null = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

import { ReportsPage } from "@/pages/ReportsPage";

import { ReportBuilder } from "./ReportBuilder";

const DEF = definitionView();
const SHARED = definitionView({ id: "d2d2d2d2-2222-4222-8222-222222222222", name: "Vendas da empresa SINTETICO", visibility: "empresa", version: 3, isMine: false, ownerId: "usuario-9" });

let calls: FakeCall[] = [];
let items = [DEF, SHARED];

function serve(extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/datasets": () => ({ items: [DATASET_VENDAS_ITENS, DATASET_TITULOS] }),
    "GET /api/reports/definitions": () => ({ items }),
    "GET /api/reports/definitions/:id": ({ params }) => ({ definition: items.find((item) => item.id === params.id) ?? DEF }),
    "POST /api/reports/definitions/preview": () => ({ report: builderResult() }),
    "GET /api/reports/definitions/:id/run": ({ params }) => ({ definition: items.find((item) => item.id === params.id) ?? DEF, report: builderResult() }),
    ...extra,
  });
}
const callsTo = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);

function open(role: MembershipRole = "owner", access: EffectiveAccess | null = ACCESS_DONO) {
  profile = access;
  setServerProfile(access);
  return renderBuilder(<ReportBuilder />, { role });
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  Object.values(toast).forEach((fn) => fn.mockReset());
  profile = ACCESS_DONO;
  setServerProfile(ACCESS_DONO);
  items = [DEF, SHARED];
  setViewport(1280);
  window.localStorage.clear();
});

async function fillNewReport(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Novo relatório" }));
  await screen.findByRole("heading", { name: "Novo relatório personalizado" });
  await user.type(screen.getByLabelText("Nome do relatório"), "Vendas por produto SINTETICO");
  await user.click(screen.getByRole("radio", { name: /Vendas por item/u }));
  await user.click(screen.getByRole("checkbox", { name: "Produto" }));
  await user.click(screen.getByRole("checkbox", { name: "Faturamento após descontos" }));
}

describe("ReportBuilder — escolher conjunto, dimensão e medida; a prévia vem do servidor", () => {
  it("Vendas por item × Produto × Faturamento após descontos: o servidor devolve P1 R$ 420,00, P2 R$ 200,00 e o total R$ 620,00", async () => {
    serve();
    open();
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));

    const table = await screen.findByRole("table", { name: "Vendas por produto SINTETICO" });
    expect(within(table).getByText("P1 SINTETICO")).toBeInTheDocument();
    expect(within(table).getByText("R$ 420,00")).toBeInTheDocument();
    expect(within(table).getByText("R$ 200,00")).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "Faturamento após descontos" })).getByText("R$ 620,00")).toBeInTheDocument();
    expect(callsTo("POST", "/api/reports/definitions/preview")[0]?.body).toEqual({
      definition: { dataset: "vendas_itens", dimensions: ["produto"], measures: ["faturamento_liquido"], filters: [], sort: [], period: { preset: "mes_atual" }, comparison: "nenhuma" },
      page: 1, pageSize: 50,
    });
  });

  it("nenhuma soma no navegador: o total é o do servidor, mesmo quando não bate com as linhas da página", async () => {
    serve({ "POST /api/reports/definitions/preview": () => ({ report: builderResult({ totals: { faturamento_liquido: 100000 }, page: { page: 1, pageSize: 2, total: 40 } }) }) });
    open();
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    expect(within(await screen.findByRole("group", { name: "Faturamento após descontos" })).getByText("R$ 1.000,00")).toBeInTheDocument();
    expect(screen.queryByText("R$ 620,00")).toBeNull();
  });

  it("R-F6-86: na página de Relatórios, resultado com contagem cega mostra o aviso de dados parciais; sem o sinal, não mostra", async () => {
    let blind = true;
    serve({ "POST /api/reports/definitions/preview": () => ({ report: builderResult(blind ? { partial: true, blindCount: true } : {}) }) });
    renderBuilder(<ReportsPage />, { role: "owner", route: "/dashboard/relatorios?aba=meus-relatorios" });
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    expect(await screen.findByText("Parte dos dados não aparece pelo seu acesso.")).toBeInTheDocument();
    // O total do que a pessoa pode ver continua na tela.
    expect(within(screen.getByRole("group", { name: "Faturamento após descontos" })).getByText("R$ 620,00")).toBeInTheDocument();
    blind = false;
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    await waitFor(() => expect(screen.queryByText("Parte dos dados não aparece pelo seu acesso.")).toBeNull());
  });

  it("só as dimensões e medidas do servidor são oferecidas: dimensão desconhecida nunca aparece", async () => {
    serve();
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo relatório" }));
    await user.click(await screen.findByRole("radio", { name: /Vendas por item/u }));

    const dimensions = screen.getByRole("group", { name: /Agrupar por/u });
    expect(within(dimensions).getAllByRole("checkbox").map((box) => (box as HTMLInputElement).value)).toEqual(["produto", "canal", "dia"]);
    expect(screen.queryByText("Vendedor")).toBeNull();
    const measures = screen.getByRole("group", { name: /Medidas/u });
    expect(within(measures).getAllByRole("checkbox").map((box) => (box as HTMLInputElement).value)).toEqual(["faturamento_liquido", "vendas_quantidade"]);
  });

  it("filtros por cadastro (clientes) são editáveis; o de lista fechada e o de texto vão no corpo junto com o de cliente", async () => {
    serve({ "GET /api/parties": () => ({ items: [{ id: "c1c1c1c1-1111-4111-8111-111111111111", name: "Cliente SINTETICO" }] }) });
    open();
    const user = userEvent.setup();
    await fillNewReport(user);
    expect(screen.queryByText(/filtros por cadastro/iu)).toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Clientes" }), "cli");
    await user.click(await screen.findByRole("button", { name: "Cliente SINTETICO" }));
    await user.click(within(screen.getByRole("group", { name: "Canais" })).getByRole("checkbox", { name: "Caixa (PDV)" }));
    await user.type(screen.getByLabelText("Descrição do item contém"), "camisa");
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    await screen.findByRole("table", { name: "Vendas por produto SINTETICO" });
    expect((callsTo("POST", "/api/reports/definitions/preview")[0]?.body as { definition: { filters: unknown } }).definition.filters).toEqual([
      { key: "canal", op: "em_lista", values: ["pdv"] }, { key: "descricao", op: "texto_contem", text: "camisa" }, { key: "cliente", op: "em_lista", values: ["c1c1c1c1-1111-4111-8111-111111111111"] },
    ]);
  });
  it("não deixa escolher mais de duas dimensões nem salvar sem nome ou sem medida; nada é enviado", async () => {
    serve();
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Novo relatório" }));
    await user.click(await screen.findByRole("radio", { name: /Vendas por item/u }));
    await user.click(screen.getByRole("checkbox", { name: "Produto" }));
    await user.click(screen.getByRole("checkbox", { name: "Canal" }));
    expect(screen.getByRole("checkbox", { name: "Dia da emissão" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Pré-visualizar" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Salvar relatório" }));
    expect(await screen.findByText("Informe o nome do relatório.")).toBeInTheDocument();
    expect(screen.getByText("Escolha pelo menos uma medida.")).toBeInTheDocument();
    expect(callsTo("POST", "/api/reports/definitions")).toHaveLength(0);
  });
});

describe("ReportBuilder — salvar", () => {
  it("cria a definição com chave de idempotência; se a resposta se perder, a nova tentativa leva a MESMA chave", async () => {
    let attempts = 0;
    serve({
      "POST /api/reports/definitions": () => {
        attempts += 1;
        if (attempts === 1) throw new ApiError({ code: "network", message: "Failed to fetch" });
        return { definition: definitionView({ id: "d3d3d3d3-3333-4333-8333-333333333333", name: "Vendas por produto SINTETICO" }), replayed: false };
      },
    });
    open();
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Salvar relatório" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/tente de novo/iu);

    await user.click(screen.getByRole("button", { name: "Salvar relatório" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    const [first, second] = callsTo("POST", "/api/reports/definitions").map((call) => call.body as { idempotencyKey: string; name: string; description: unknown });
    expect(first?.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(second).toMatchObject({ name: "Vendas por produto SINTETICO", description: null });
    expect(await screen.findByRole("heading", { name: "Meus relatórios" })).toBeInTheDocument();
  });

  it("nome já usado (409 REPORT_NAME_TAKEN): o erro aparece no campo e o que a pessoa digitou continua", async () => {
    serve({ "POST /api/reports/definitions": () => { throw apiError(409, "REPORT_NAME_TAKEN", "Você já tem um relatório com este nome. Escolha outro nome."); } });
    open();
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Salvar relatório" }));

    expect(await screen.findByText("Você já tem um relatório com este nome. Escolha outro nome.")).toBeInTheDocument();
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Vendas por produto SINTETICO");
    expect(screen.getByRole("checkbox", { name: "Produto" })).toBeChecked();
  });
});

describe("ReportBuilder — editar um relatório compartilhado volta a privado (R-F6-19): avisa ANTES de salvar", () => {
  async function openEditor(user: ReturnType<typeof userEvent.setup>, name = "Vendas da empresa SINTETICO") {
    await user.click(await screen.findByRole("button", { name: `Editar ${name}` }));
    await screen.findByRole("heading", { name: "Editar relatório personalizado" });
  }

  it("mostra o aviso assim que o editor abre e só grava depois da confirmação", async () => {
    serve({ "PATCH /api/reports/definitions/:id": ({ body }) => ({ definition: { ...SHARED, version: 4, visibility: "privada", name: (body as { name: string }).name } }) });
    open("admin", ACCESS_ADMIN);
    const user = userEvent.setup();
    await openEditor(user);

    expect(screen.getByRole("status")).toHaveTextContent("Este relatório é compartilhado com a empresa. Ao salvar, ele volta a ser privado e precisa ser compartilhado de novo.");
    await user.clear(screen.getByLabelText("Nome do relatório"));
    await user.type(screen.getByLabelText("Nome do relatório"), "Vendas da empresa (novo) SINTETICO");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));

    const confirm = await screen.findByRole("alertdialog", { name: "Salvar e voltar a privado?" });
    expect(callsTo("PATCH", `/api/reports/definitions/${SHARED.id}`)).toHaveLength(0);
    await user.click(within(confirm).getByRole("button", { name: "Salvar e deixar privado" }));

    await waitFor(() => expect(callsTo("PATCH", `/api/reports/definitions/${SHARED.id}`)).toHaveLength(1));
    expect(callsTo("PATCH", `/api/reports/definitions/${SHARED.id}`)[0]?.body).toMatchObject({ expectedVersion: 3, name: "Vendas da empresa (novo) SINTETICO" });
  });

  it("relatório com envio agendado: diz antes de editar e de novo na confirmação, com a conta atual do servidor, quantos deixam de receber (FIX-REV-B, B7)", async () => {
    const aviso = (count: number) => `Este relatório tem 2 envios agendados. Ao salvar, ${count} destinatários deixam de receber até o relatório ser compartilhado de novo com a empresa.`;
    let lost = 3;
    serve({ "GET /api/reports/definitions/:id": () => ({ definition: { ...SHARED, sendImpact: { schedules: 2, recipients: lost, suspended: 0, message: aviso(lost) } } }) });
    open("admin", ACCESS_ADMIN);
    const user = userEvent.setup();
    await openEditor(user);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(aviso(3)));
    lost = 4;
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Salvar e voltar a privado?" });
    expect(confirm).toHaveTextContent(aviso(4));
    expect(callsTo("PATCH", `/api/reports/definitions/${SHARED.id}`)).toHaveLength(0);
  });

  it("não deu para conferir os envios: diz isso e deixa a pessoa decidir", async () => {
    serve({ "GET /api/reports/definitions/:id": () => { throw apiError(503, "SERVICE_UNAVAILABLE", "x"); } });
    open("admin", ACCESS_ADMIN);
    const user = userEvent.setup();
    await openEditor(user);
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Salvar e voltar a privado?" });
    expect(confirm).toHaveTextContent("Não foi possível conferir se este relatório tem envios agendados. Se tiver, parte dos destinatários pode deixar de receber.");
    expect(within(confirm).getByRole("button", { name: "Salvar e deixar privado" })).toBeEnabled();
  });

  it("'Voltar' na confirmação não grava nada e mantém o que foi digitado", async () => {
    serve();
    open("admin", ACCESS_ADMIN);
    const user = userEvent.setup();
    await openEditor(user);
    await user.type(screen.getByLabelText("Nome do relatório"), " X");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Voltar e revisar" }));
    expect(callsTo("PATCH", `/api/reports/definitions/${SHARED.id}`)).toHaveLength(0);
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Vendas da empresa SINTETICO X");
  });

  it("relatório privado edita direto, sem aviso nem confirmação", async () => {
    serve({ "PATCH /api/reports/definitions/:id": () => ({ definition: { ...DEF, version: 2 } }) });
    open();
    const user = userEvent.setup();
    await openEditor(user, DEF.name);
    expect(screen.queryByText(/volta a ser privado/u)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(callsTo("PATCH", `/api/reports/definitions/${DEF.id}`)).toHaveLength(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("ReportBuilder — conflito de versão (409): diz o que houve, o próximo passo e não perde o que foi digitado", () => {
  it("mostra a explicação, mantém o texto e deixa salvar sobre a versão atual por escolha da pessoa", async () => {
    let patches = 0;
    serve({
      "PATCH /api/reports/definitions/:id": () => {
        patches += 1;
        if (patches === 1) throw apiError(409, "REPORT_CONCURRENT_UPDATE", "Outra pessoa mudou este item depois que você abriu. Recarregue a página e refaça a alteração.");
        return { definition: { ...DEF, version: 6 } };
      },
      "GET /api/reports/definitions/:id": () => ({ definition: { ...DEF, version: 5, name: "Nome que a outra pessoa pôs SINTETICO" } }),
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Editar ${DEF.name}` }));
    const name = await screen.findByLabelText("Nome do relatório");
    await user.clear(name);
    await user.type(name, "Meu nome novo SINTETICO");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Outra pessoa mudou este relatório depois que você abriu.");
    expect(alert).toHaveTextContent("O que você digitou continua aqui.");
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Meu nome novo SINTETICO");

    await user.click(within(alert).getByRole("button", { name: "Manter o que digitei e atualizar a versão" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Meu nome novo SINTETICO");

    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(callsTo("PATCH", `/api/reports/definitions/${DEF.id}`)).toHaveLength(2));
    expect(callsTo("PATCH", `/api/reports/definitions/${DEF.id}`)[1]?.body).toMatchObject({ expectedVersion: 5, name: "Meu nome novo SINTETICO" });
  });

  it("'Descartar o que digitei e abrir a versão atual' troca o formulário pelo do servidor", async () => {
    serve({
      "PATCH /api/reports/definitions/:id": () => { throw apiError(409, "REPORT_CONCURRENT_UPDATE", "Outra pessoa mudou este item depois que você abriu."); },
      "GET /api/reports/definitions/:id": () => ({ definition: { ...DEF, version: 5, name: "Nome que a outra pessoa pôs SINTETICO" } }),
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Editar ${DEF.name}` }));
    await user.type(await screen.findByLabelText("Nome do relatório"), " meu");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await user.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Descartar o que digitei e abrir a versão atual" }));
    await waitFor(() => expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Nome que a outra pessoa pôs SINTETICO"));
  });
});

describe("ReportBuilder — 403 na gravação (enquanto o servidor não informa a permissão de cada item)", () => {
  it("se o servidor recusar mesmo assim, a mensagem diz o motivo e a próxima ação, o formulário continua e nada vira sucesso", async () => {
    serve({ "POST /api/reports/definitions": () => { throw apiError(403, "AUTH_PERMISSION_DENIED", ""); } });
    open();
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Salvar relatório" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/papel.*não permite gravar.*quem administra/iu);
    expect(screen.getByLabelText("Nome do relatório")).toHaveValue("Vendas por produto SINTETICO");
    expect(toast.success).not.toHaveBeenCalled();
  });
});
describe("ReportBuilder — quem vê os botões", () => {
  it("dono vê 'Compartilhar com a empresa' no que é dele; financeiro cria e edita os próprios, mas NÃO vê o botão (R-F6-01)", async () => {
    serve();
    const dono = open();
    expect(await screen.findByRole("button", { name: `Compartilhar com a empresa: ${DEF.name}` })).toBeInTheDocument();
    dono.unmount();

    serve();
    open("agent", ACCESS_FINANCEIRO);
    expect(await screen.findByRole("button", { name: "Novo relatório" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: `Editar ${DEF.name}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /com a empresa/u })).toBeNull();
  });

  it("o papel do navegador é só um rótulo: financeiro cujo `membership.role` virou 'viewer' pelo mapeamento continua criando e editando os próprios", async () => {
    serve();
    open("viewer", ACCESS_FINANCEIRO);
    expect(await screen.findByRole("button", { name: "Novo relatório" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: `Editar ${DEF.name}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /com a empresa/u })).toBeNull();
  });
  it("administrador vê o botão e o que é da empresa ele edita; só o que está privado oferece compartilhar", async () => {
    serve();
    open("admin", ACCESS_ADMIN);
    expect(await screen.findByRole("button", { name: `Compartilhar com a empresa: ${DEF.name}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Compartilhar com a empresa: ${SHARED.name}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Editar ${SHARED.name}` })).toBeInTheDocument();
  });

  it("financeiro não edita nem arquiva o que é de outra pessoa; vendedora só abre", async () => {
    serve();
    open("agent", ACCESS_FINANCEIRO);
    await screen.findByText(SHARED.name);
    expect(screen.queryByRole("button", { name: `Editar ${SHARED.name}` })).toBeNull();
    expect(screen.queryByRole("button", { name: `Arquivar ${SHARED.name}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Abrir ${SHARED.name}` })).toBeInTheDocument();
  });

  it("perfil só-leitura abre os relatórios mas não vê Novo, Editar, Arquivar, Compartilhar nem Salvar visão (não há botão que dê erro)", async () => {
    serve();
    setServerPermissions(READ_PERMISSIONS);
    open("viewer", ACCESS_SOMENTE_LEITURA);
    const user = userEvent.setup();
    await screen.findByText(DEF.name);
    expect(screen.queryByRole("button", { name: "Novo relatório" })).toBeNull();
    for (const label of [/^Editar /u, /^Arquivar /u, /com a empresa$/u]) expect(screen.queryByRole("button", { name: label })).toBeNull();

    await user.click(screen.getByRole("button", { name: `Abrir ${DEF.name}` }));
    await screen.findByRole("table", { name: "Vendas por produto SINTETICO" });
    expect(screen.queryByRole("button", { name: "Salvar visão" })).toBeNull();
  });

  it("perfil PERSONALIZADO com criar, editar e excluir, mas o servidor informa papel de empresa só de leitura: nenhum botão de escrita (nem Salvar visão), e abrir continua", async () => {
    serve();
    setServerPermissions(READ_PERMISSIONS);
    open("owner", ACCESS_PERSONALIZADO);
    const user = userEvent.setup();
    await screen.findByText(DEF.name);
    expect(screen.queryByRole("button", { name: "Novo relatório" })).toBeNull();
    for (const label of [/^Editar /u, /^Arquivar /u, /com a empresa$/u]) expect(screen.queryByRole("button", { name: label })).toBeNull();
    await user.click(screen.getByRole("button", { name: `Abrir ${DEF.name}` }));
    await screen.findByRole("table", { name: "Vendas por produto SINTETICO" });
    expect(screen.queryByRole("button", { name: "Salvar visão" })).toBeNull();
  });

  it("o mesmo perfil personalizado, com o papel de gravação do servidor, vê todos os botões", async () => {
    serve();
    open("viewer", ACCESS_PERSONALIZADO);
    expect(await screen.findByRole("button", { name: "Novo relatório" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: `Editar ${SHARED.name}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Arquivar ${SHARED.name}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Compartilhar com a empresa: ${DEF.name}` })).toBeInTheDocument();
  });

  it("vendedora sem criar: lista o que pode abrir e nada de escrita", async () => {
    serve();
    open("agent", ACCESS_VENDEDORA);
    await screen.findByText(SHARED.name);
    expect(screen.queryByRole("button", { name: "Novo relatório" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Editar /u })).toBeNull();
  });
});

describe("ReportBuilder — abrir, compartilhar, arquivar e estados", () => {
  it("abrir executa no servidor e mostra o relatório; 'parcial' avisa que o acesso cortou parte dos dados", async () => {
    serve({ "GET /api/reports/definitions/:id/run": () => ({ definition: DEF, report: builderResult({ partial: true }) }) });
    open();
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${DEF.name}` }));
    expect(await screen.findByText("Parte dos dados não aparece pelo seu acesso.")).toBeInTheDocument();
    expect(callsTo("GET", `/api/reports/definitions/${DEF.id}/run`)[0]?.query).toEqual({ page: "1", pageSize: "50" });
    expect(screen.getByRole("button", { name: "Salvar visão" })).toBeInTheDocument();
  });

  it("conferência com diferença: alerta em destaque com o valor negativo como '-R$ 1,00'", async () => {
    serve({ "GET /api/reports/definitions/:id/run": () => ({ definition: DEF, report: builderResult({ reconciliation: [{ label: "Soma das linhas × total", reportCents: 61900, sourceCents: 62000, differenceCents: -100, source: "Mesma consulta" }] }) }) });
    open();
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${DEF.name}` }));
    expect(await screen.findByRole("alert")).toHaveTextContent("-R$ 1,00");
  });

  it("compartilhar abre a prévia; arquivar pede confirmação e usa a rota de arquivar", async () => {
    serve({
      "POST /api/reports/definitions/:id/share/preview": () => ({ preview: { definitionId: DEF.id, version: 1, name: DEF.name, description: null, dataset: "vendas_itens", datasetLabel: "Vendas por item", dimensions: ["Produto"], measures: ["Faturamento após descontos"], filters: [], period: { preset: "mes_atual" }, comparison: "nenhuma", audience: "empresa", notice: "n" }, previewHash: "a".repeat(64) }),
      "DELETE /api/reports/definitions/:id": () => ({ definition: { ...DEF, archivedAt: "2026-12-22T10:00:00.000Z" }, replayed: false }),
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Compartilhar com a empresa: ${DEF.name}` }));
    expect(await screen.findByRole("dialog", { name: "Compartilhar com a empresa" })).toBeInTheDocument();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancelar" }));

    await user.click(screen.getByRole("button", { name: `Arquivar ${DEF.name}` }));
    const confirm = await screen.findByRole("alertdialog", { name: "Arquivar este relatório?" });
    expect(callsTo("DELETE", `/api/reports/definitions/${DEF.id}`)).toHaveLength(0);
    await user.click(within(confirm).getByRole("button", { name: "Arquivar" }));
    await waitFor(() => expect(callsTo("DELETE", `/api/reports/definitions/${DEF.id}`)).toHaveLength(1));
  });

  it("lista vazia explica o próximo passo; erro de carga tem 'Tentar de novo'", async () => {
    items = [];
    serve();
    const first = open();
    expect(await screen.findByText("Nenhum relatório personalizado ainda")).toBeInTheDocument();
    expect(screen.getByText(/Crie um relatório/u)).toBeInTheDocument();
    first.unmount();

    serve({ "GET /api/reports/definitions": () => { throw apiError(503, "REPORT_TIMEOUT", "O relatório demorou demais."); } });
    open();
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("sem acesso a relatórios: tela de sem permissão, nenhuma leitura", async () => {
    serve();
    open("agent", { ...ACCESS_VENDEDORA, grants: [] });
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });
});

describe("ReportBuilder — 390 px e acessibilidade", () => {
  it("390 px: a lista vira cartões (sem tabela) e continua sem violação de acessibilidade", async () => {
    setViewport(390);
    serve();
    const { container } = open();
    await screen.findByText(DEF.name);
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("1280 px: lista, editor e prévia sem violação de acessibilidade", async () => {
    serve();
    const { container } = open();
    const user = userEvent.setup();
    await screen.findByText(DEF.name);
    await expectNoAxeViolations(container);
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    await screen.findByRole("table", { name: "Vendas por produto SINTETICO" });
    await expectNoAxeViolations(container);
  });

  it("390 px: o editor e a prévia em cartões", async () => {
    setViewport(390);
    serve();
    const { container } = open();
    const user = userEvent.setup();
    await fillNewReport(user);
    await user.click(screen.getByRole("button", { name: "Pré-visualizar" }));
    await screen.findByText("P1 SINTETICO");
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});
