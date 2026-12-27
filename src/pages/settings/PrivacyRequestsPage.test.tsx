import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";
import { makeSubjectRequest } from "@/test/privacy";

import { PrivacyRequestsPage } from "./PrivacyRequestsPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const state = vi.hoisted(() => ({ items: [] as unknown[], fail: null as unknown, incomplete: 0, failIncomplete: null as unknown, filter: false }));

const VENCENDO = makeSubjectRequest({ id: "r-vencendo", protocol: "LGPD-2026-000120", requesterName: "Ana Lima", type: "eliminacao", daysToDue: 1, dueSoon: true });
const VENCIDO = makeSubjectRequest({ id: "r-vencido", protocol: "LGPD-2026-000118", requesterName: "Bruno Reis", type: "correcao", daysToDue: -2, dueSoon: true });
const TRANQUILO = makeSubjectRequest({ id: "r-tranquilo", protocol: "LGPD-2026-000123", requesterName: "Carla Dias", type: "acesso", daysToDue: 12, dueSoon: false });

const INCOMPLETO = makeSubjectRequest({ id: "r-incompleto", type: "eliminacao", status: "em_andamento", erasePending: true });

function defaultRoutes() {
  routeApi(mockedApi, {
    get: (path, options) => {
      if (path === "/api/privacy/subject-requests") {
        const query = (options as { query?: Record<string, unknown> } | undefined)?.query ?? {};
        if (query.erasePending === "true" && query.pageSize === 1) {
          if (state.failIncomplete) throw state.failIncomplete;
          return ok({ items: state.incomplete > 0 ? [INCOMPLETO] : [], total: state.incomplete, page: 1, pageSize: 1 });
        }
        if (state.fail) throw state.fail;
        // Como no servidor: um pedido pelo id vem em qualquer situação; a lista só traz a situação pedida quando o teste liga o filtro.
        const rows = (state.items as { id: string; status: string }[]).filter((row) => (query.id ? row.id === query.id : !state.filter || !query.status || row.status === query.status));
        return ok({ items: rows, total: rows.length, page: 1, pageSize: 50 });
      }
      if (path.endsWith("/doubts")) return ok({ items: [{ id: "d1", kind: "conversa", reason: "numero_parecido", phone: "5511988776655", name: "Marina", channel: "meta_whatsapp", lastMessageAt: null, count: 2, waiting: false }] });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, body) => {
      if (path.includes("/doubts/")) return ok({ request: makeSubjectRequest({ id: "r-duvida", type: "eliminacao", status: "concluido", response: "Cadastro anonimizado." }), items: [] });
      if (path === "/api/privacy/subject-requests") return ok(makeSubjectRequest({ ...(body as Record<string, unknown>), partyId: null, protocol: "LGPD-2026-000125" }));
      if (path.endsWith("/refuse")) return ok(makeSubjectRequest({ status: "recusado" }));
      if (path.endsWith("/complete")) return ok(makeSubjectRequest({ status: "concluido" }));
      throw new Error(`POST inesperado ${path}`);
    },
  });
}

function lastListQuery(): Record<string, unknown> {
  const calls = mockedApi.get.mock.calls.filter(([path, options]) => path === "/api/privacy/subject-requests" && (options as { query?: Record<string, unknown> }).query?.pageSize !== 1);
  return ((calls.at(-1)?.[1] as { query?: Record<string, unknown> } | undefined)?.query) ?? {};
}

describe("PrivacyRequestsPage — fila de pedidos de titulares (F2-H4)", () => {
  beforeEach(() => {
    accessState.options = {};
    state.items = [VENCENDO, VENCIDO, TRANQUILO];
    state.fail = null;
    state.incomplete = 0;
    state.failIncomplete = null;
    state.filter = false;
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    defaultRoutes();
    setViewport(1280);
  });

  it("sem privacy_requests.view: tela de sem permissão, sem consultar o servidor", async () => {
    accessState.options = { deny: ["privacy_requests"] };
    renderWithProviders(<PrivacyRequestsPage />);
    expect(await screen.findByText("Sem permissão para ver os pedidos de titulares")).toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });

  it("começa pelos pedidos em aberto e mostra protocolo, quem pediu, tipo e prazo em dias", async () => {
    renderWithProviders(<PrivacyRequestsPage />);
    const table = await screen.findByRole("table", { name: "Pedidos de titulares" });
    expect(lastListQuery()).toMatchObject({ status: "aberto" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(table).toHaveTextContent("LGPD-2026-000120");
    expect(table).toHaveTextContent("Ana Lima");
    expect(table).toHaveTextContent("Eliminação dos dados");
    expect(table).toHaveTextContent("Vence amanhã");
    expect(table).toHaveTextContent("Vencido há 2 dias");
    expect(table).toHaveTextContent("Faltam 12 dias");
  });

  it("prazo vencendo em até 3 dias aparece destacado (texto, não só cor)", async () => {
    renderWithProviders(<PrivacyRequestsPage />);
    const table = await screen.findByRole("table", { name: "Pedidos de titulares" });
    const [vencendo, vencido, tranquilo] = within(table).getAllByRole("row").slice(1);
    expect(vencendo).toHaveTextContent("Vence em até 3 dias");
    expect(vencido).toHaveTextContent("Vence em até 3 dias");
    expect(tranquilo).not.toHaveTextContent("Vence em até 3 dias");
    expect(screen.getByText(/2 pedidos vencem em até 3 dias/u)).toBeInTheDocument();
  });

  it("pedido à espera de um processo aparece como Aguardando, com o motivo e sem o botão de concluir", async () => {
    const user = userEvent.setup();
    state.items = [makeSubjectRequest({ id: "r-aguardando", type: "eliminacao", status: "em_andamento", legalHold: { since: "2026-12-01T12:00:00.000Z", notice: "Parte dos dados fica guardada por exigência legal.", holds: [{ id: "h1", reason: "fiscalizacao", reference: null, createdAt: "2026-12-01T12:00:00.000Z" }] } })];
    renderWithProviders(<PrivacyRequestsPage />);
    const table = await screen.findByRole("table", { name: "Pedidos de titulares" });
    expect(table).toHaveTextContent("Aguardando");
    await user.click(within(table).getByText("LGPD-2026-000123"));
    expect(await screen.findByText("Parte dos dados fica guardada por exigência legal.")).toBeInTheDocument();
    expect(screen.getByText(/Fiscalização/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Concluir/u })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Recusar/u })).toBeInTheDocument();
  });

  it.each([
    ["ainda há processo", true],
    ["o processo saiu da frente, mas há conta em aberto", false],
  ])("decisão de apagar que não terminou o pedido: o detalhe fica aberto e mostra o que ainda segura (%s)", async (_caso, comProcesso) => {
    const user = userEvent.setup();
    const hold = { since: "2026-12-01T12:00:00.000Z", notice: "Parte dos dados fica guardada por exigência legal.", holds: [{ id: "h1", reason: "fiscalizacao" as const, reference: null, createdAt: "2026-12-01T12:00:00.000Z" }] };
    const waiting = makeSubjectRequest({ id: "r-aguardando", type: "eliminacao", status: "em_andamento", legalHold: hold });
    const depois = makeSubjectRequest({ id: "r-aguardando", type: "eliminacao", status: "em_andamento", ...(comProcesso ? { legalHold: { ...hold, holds: [{ id: "h2", reason: "processo_judicial" as const, reference: "autos 9", createdAt: "2026-12-10T12:00:00.000Z" }] } } : {}) });
    state.items = [waiting];
    renderWithProviders(<PrivacyRequestsPage />);
    await user.click(within(await screen.findByRole("table", { name: "Pedidos de titulares" })).getByText("LGPD-2026-000123"));
    const panel = await screen.findByRole("dialog");
    await user.click(within(panel).getByRole("button", { name: /Registrar decisão do pedido/u }));
    await user.type(within(panel).getByLabelText(/Por que apagar mesmo/u), "O advogado liberou");
    state.items = [depois];
    mockedApi.post.mockResolvedValueOnce(ok({ request: depois, blockedBy: "Há parcela em aberto desta pessoa." }));
    await user.click(within(panel).getByRole("button", { name: "Apagar mesmo assim" }));

    expect(await within(panel).findByText("Há parcela em aberto desta pessoa.")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    if (comProcesso) expect(within(panel).getByText(/Processo na Justiça: autos 9/u)).toBeInTheDocument();
    else expect(within(panel).queryByText(/Fiscalização/u)).not.toBeInTheDocument();
    await expectNoAxeViolations(panel);
  });

  it("decisão de apagar que concluiu o pedido fecha o detalhe", async () => {
    const user = userEvent.setup();
    state.items = [makeSubjectRequest({ id: "r-aguardando", type: "eliminacao", status: "em_andamento", legalHold: { since: "2026-12-01T12:00:00.000Z", notice: "Parte dos dados fica guardada.", holds: [{ id: "h1", reason: "fiscalizacao", reference: null, createdAt: "2026-12-01T12:00:00.000Z" }] } })];
    renderWithProviders(<PrivacyRequestsPage />);
    await user.click(within(await screen.findByRole("table", { name: "Pedidos de titulares" })).getByText("LGPD-2026-000123"));
    const panel = await screen.findByRole("dialog");
    await user.click(within(panel).getByRole("button", { name: /Registrar decisão do pedido/u }));
    await user.type(within(panel).getByLabelText(/Por que apagar mesmo/u), "O advogado liberou");
    mockedApi.post.mockResolvedValueOnce(ok({ request: makeSubjectRequest({ id: "r-aguardando", status: "concluido" }) }));
    await user.click(within(panel).getByRole("button", { name: "Apagar mesmo assim" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("filtros: só os que vencem em até 3 dias e por situação", async () => {
    const user = userEvent.setup();
    renderWithProviders(<PrivacyRequestsPage />);
    await screen.findByRole("table", { name: "Pedidos de titulares" });
    await user.click(screen.getByRole("checkbox", { name: "Só os que vencem em até 3 dias" }));
    await waitFor(() => expect(lastListQuery()).toMatchObject({ dueWithinDays: 3 }));
    await user.selectOptions(screen.getByLabelText("Situação"), "todos");
    await waitFor(() => expect(lastListQuery()).not.toHaveProperty("status"));
    await user.selectOptions(screen.getByLabelText("Situação"), "concluido");
    await waitFor(() => expect(lastListQuery()).toMatchObject({ status: "concluido" }));
  });

  it.each([["Concluir", "Resposta dada ao titular", "Concluir pedido"], ["Recusar", "Motivo da recusa", "Recusar pedido"]])("%s recusado por item que ficou em dúvida depois de abrir a tela: o painel mostra o que decidir, sem recarregar a página", async (abrir, campo, confirmar) => {
    const user = userEvent.setup();
    state.filter = true;
    state.items = [makeSubjectRequest({ id: "r-duvida", type: "eliminacao" })];
    mockedApi.post.mockImplementation(async () => {
      // A anonimização que achou a dúvida pôs o pedido em andamento: ele sai do filtro "Em aberto".
      state.items = [makeSubjectRequest({ id: "r-duvida", type: "eliminacao", status: "em_andamento", pendingDoubts: 1 })];
      throw apiError(409, "PRIVACY_DOUBTS_PENDING", "Falta decidir 1 item em dúvida. Abra o pedido.");
    });
    renderWithProviders(<PrivacyRequestsPage />);
    await user.click(within(await screen.findByRole("table", { name: "Pedidos de titulares" })).getByText("LGPD-2026-000123"));
    await user.click(await screen.findByRole("button", { name: `${abrir} LGPD-2026-000123` }));
    const dialog = await screen.findByRole("alertdialog");
    await user.type(within(dialog).getByLabelText(campo), "Texto SINTETICO");
    await user.click(within(dialog).getByRole("button", { name: confirmar }));
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancelar" }));
    expect(await screen.findByText(/Marina/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `${abrir} LGPD-2026-000123` })).not.toBeInTheDocument();
  });
  it("pedido com item em dúvida: decide no detalhe, sem concluir à mão, e o detalhe mostra a resposta quando termina", async () => {
    const user = userEvent.setup();
    state.items = [makeSubjectRequest({ id: "r-duvida", protocol: "LGPD-2026-000130", type: "eliminacao", status: "em_andamento", pendingDoubts: 1 })];
    renderWithProviders(<PrivacyRequestsPage />);
    const table = await screen.findByRole("table", { name: "Pedidos de titulares" });
    expect(table).toHaveTextContent("Falta decidir");
    await user.click(within(table).getByText("LGPD-2026-000130"));
    const panel = await screen.findByRole("dialog");
    await user.click(await within(panel).findByRole("button", { name: /Não é, manter: Conversa com Marina/u }));
    expect(within(panel).queryByRole("button", { name: /^Concluir/u })).not.toBeInTheDocument();
    expect(await within(panel).findByText("Cadastro anonimizado.")).toBeInTheDocument();
    expect(within(panel).queryByText(/Falta decidir/u)).not.toBeInTheDocument();
  });

  it("apagamentos incompletos: a contagem é a do servidor, em qualquer filtro, e o botão abre só eles", async () => {
    state.incomplete = 73;
    renderWithProviders(<PrivacyRequestsPage />);
    expect(await screen.findByText(/73 apagamentos estão incompletos/u)).toBeInTheDocument();
    state.items = [INCOMPLETO];
    await userEvent.click(screen.getByRole("button", { name: "Ver os incompletos" }));
    await waitFor(() => expect(lastListQuery()).toMatchObject({ status: "em_andamento", erasePending: "true" }));
    expect(screen.getByLabelText("Situação")).toHaveValue("em_andamento");
    await waitFor(() => expect(screen.getByRole("table", { name: "Pedidos de titulares" })).toHaveTextContent("Incompleto"));
    await userEvent.selectOptions(screen.getByLabelText("Situação"), "aberto");
    await waitFor(() => expect(lastListQuery()).not.toHaveProperty("erasePending"));
  });

  it("não deu para conferir os apagamentos: avisa em vez de calar, e tenta de novo", async () => {
    state.failIncomplete = apiError(500, "INTERNAL", "Falhou");
    renderWithProviders(<PrivacyRequestsPage />);
    expect(await screen.findByText(/Não deu para conferir se há apagamentos incompletos/u)).toBeInTheDocument();
    expect(await screen.findByRole("table", { name: "Pedidos de titulares" })).toBeInTheDocument();
    state.failIncomplete = null;
    state.incomplete = 1;
    await userEvent.click(screen.getByRole("button", { name: "Conferir de novo" }));
    expect(await screen.findByText(/1 apagamento está incompleto/u)).toBeInTheDocument();
  });

  it("fila vazia: diz que não há pedidos", async () => {
    state.items = [];
    renderWithProviders(<PrivacyRequestsPage />);
    expect(await screen.findByText("Nenhum pedido em aberto")).toBeInTheDocument();
  });

  it("erro: explica e oferece tentar de novo", async () => {
    state.fail = apiError(500, "INTERNAL", "Falhou");
    renderWithProviders(<PrivacyRequestsPage />);
    expect(await screen.findByText("Não foi possível carregar os pedidos")).toBeInTheDocument();
    state.fail = null;
    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Pedidos de titulares" })).toBeInTheDocument();
  });

  it("abrir um pedido mostra os detalhes; recusar exige o motivo e grava", async () => {
    const user = userEvent.setup();
    renderWithProviders(<PrivacyRequestsPage />);
    const table = await screen.findByRole("table", { name: "Pedidos de titulares" });
    await user.click(within(table).getByText("LGPD-2026-000120"));
    const panel = await screen.findByRole("dialog", { name: "Pedido LGPD-2026-000120" });
    expect(panel).toHaveTextContent("Ana Lima");
    await user.click(within(panel).getByRole("button", { name: "Recusar LGPD-2026-000120" }));
    const confirm = await screen.findByRole("alertdialog", { name: /Recusar o pedido LGPD-2026-000120/u });
    await user.click(within(confirm).getByRole("button", { name: "Recusar pedido" }));
    expect(within(confirm).getByText("Escreva o motivo da recusa.")).toBeInTheDocument();
    await user.type(within(confirm).getByLabelText("Motivo da recusa"), "Não foi possível confirmar a identidade.");
    await user.click(within(confirm).getByRole("button", { name: "Recusar pedido" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/privacy/subject-requests/r-vencendo/refuse",
      { reason: "Não foi possível confirmar a identidade." },
      expect.anything(),
    ));
  });

  it("sem privacy_requests.approve o pedido abre só para leitura", async () => {
    const user = userEvent.setup();
    accessState.options = { denyActions: [["privacy_requests", "approve"]] };
    renderWithProviders(<PrivacyRequestsPage />);
    const table = await screen.findByRole("table", { name: "Pedidos de titulares" });
    await user.click(within(table).getByText("LGPD-2026-000120"));
    const panel = await screen.findByRole("dialog", { name: "Pedido LGPD-2026-000120" });
    expect(within(panel).queryByRole("button", { name: /Concluir|Recusar/u })).not.toBeInTheDocument();
  });

  it("registrar pedido sem cadastro ligado (pessoa ainda não identificada)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<PrivacyRequestsPage />);
    await user.click(await screen.findByRole("button", { name: "Registrar pedido" }));
    const panel = await screen.findByRole("dialog", { name: "Registrar pedido de titular" });
    await user.type(within(panel).getByLabelText("Quem pediu"), "Diego Alves");
    await user.selectOptions(within(panel).getByLabelText("Tipo de pedido"), "confirmacao");
    await user.click(within(panel).getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    const body = mockedApi.post.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ requesterName: "Diego Alves", type: "confirmacao" });
    expect(body).not.toHaveProperty("partyId");
    expect(await within(panel).findByRole("status")).toHaveTextContent("LGPD-2026-000125");
  });

  it("sem privacy_requests.create não há \"Registrar pedido\"", async () => {
    accessState.options = { denyActions: [["privacy_requests", "create"]] };
    renderWithProviders(<PrivacyRequestsPage />);
    await screen.findByRole("table", { name: "Pedidos de titulares" });
    expect(screen.queryByRole("button", { name: "Registrar pedido" })).not.toBeInTheDocument();
  });

  it("em 390 px vira lista de cartões (sem tabela) e mantém o destaque do prazo", async () => {
    setViewport(390);
    renderWithProviders(<PrivacyRequestsPage />);
    const list = await screen.findByRole("list", { name: "Pedidos de titulares" });
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(list).toHaveTextContent("Vence em até 3 dias");
  });

  it("sem violações de acessibilidade (axe), em tela larga e em 390 px", async () => {
    const wide = renderWithProviders(<PrivacyRequestsPage />);
    await screen.findByRole("table", { name: "Pedidos de titulares" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = renderWithProviders(<PrivacyRequestsPage />);
    await screen.findByRole("list", { name: "Pedidos de titulares" });
    await expectNoAxeViolations(narrow.container);
  });
});
