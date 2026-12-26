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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const state = vi.hoisted(() => ({ items: [] as unknown[], fail: null as unknown }));

const VENCENDO = makeSubjectRequest({ id: "r-vencendo", protocol: "LGPD-2026-000120", requesterName: "Ana Lima", type: "eliminacao", daysToDue: 1, dueSoon: true });
const VENCIDO = makeSubjectRequest({ id: "r-vencido", protocol: "LGPD-2026-000118", requesterName: "Bruno Reis", type: "correcao", daysToDue: -2, dueSoon: true });
const TRANQUILO = makeSubjectRequest({ id: "r-tranquilo", protocol: "LGPD-2026-000123", requesterName: "Carla Dias", type: "acesso", daysToDue: 12, dueSoon: false });

function defaultRoutes() {
  routeApi(mockedApi, {
    get: (path) => {
      if (path === "/api/privacy/subject-requests") {
        if (state.fail) throw state.fail;
        return ok({ items: state.items, total: state.items.length, page: 1, pageSize: 50 });
      }
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, body) => {
      if (path === "/api/privacy/subject-requests") return ok(makeSubjectRequest({ ...(body as Record<string, unknown>), partyId: null, protocol: "LGPD-2026-000125" }));
      if (path.endsWith("/refuse")) return ok(makeSubjectRequest({ status: "recusado" }));
      if (path.endsWith("/complete")) return ok(makeSubjectRequest({ status: "concluido" }));
      throw new Error(`POST inesperado ${path}`);
    },
  });
}

function lastListQuery(): Record<string, unknown> {
  const calls = mockedApi.get.mock.calls.filter(([path]) => path === "/api/privacy/subject-requests");
  return ((calls.at(-1)?.[1] as { query?: Record<string, unknown> } | undefined)?.query) ?? {};
}

describe("PrivacyRequestsPage — fila de pedidos de titulares (F2-H4)", () => {
  beforeEach(() => {
    accessState.options = {};
    state.items = [VENCENDO, VENCIDO, TRANQUILO];
    state.fail = null;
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

  it("apagamento incompleto avisa em qualquer filtro e abre a lista em andamento", async () => {
    state.items = [makeSubjectRequest({ id: "r-incompleto", type: "eliminacao", status: "em_andamento", erasePending: true })];
    renderWithProviders(<PrivacyRequestsPage />);
    expect(await screen.findByText(/1 apagamento está incompleto/u)).toBeInTheDocument();
    expect(await screen.findByRole("table", { name: "Pedidos de titulares" })).toHaveTextContent("Incompleto");
    await userEvent.click(screen.getByRole("button", { name: "Ver" }));
    await waitFor(() => expect(screen.getByLabelText("Situação")).toHaveValue("em_andamento"));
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
