import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, makeParty, ok, renderWithProviders, routeApi } from "@/test/parties";
import { makeSubjectRequest } from "@/test/privacy";

import { PartyPrivacyTab } from "./PartyPrivacyTab";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const PARTY = makeParty();
const HOLD = { id: "h1", partyId: PARTY.id, reason: "processo_judicial", reference: "autos 1", createdAt: "2026-12-01T12:00:00.000Z", releasedAt: null };
const NOTICE = "Parte dos seus dados precisa ficar guardada agora por exigência legal.";
const WAITING = makeSubjectRequest({ type: "eliminacao", status: "em_andamento", legalHold: { since: "2026-12-01T12:00:00.000Z", notice: NOTICE, holds: [{ id: "h1", reason: "processo_judicial", reference: "autos 1", createdAt: "2026-12-01T12:00:00.000Z" }] } });
const state = vi.hoisted(() => ({ items: [] as unknown[], holds: [] as unknown[], unreadable: [] as string[] }));

function defaultRoutes() {
  routeApi(mockedApi, {
    get: (path) => {
      if (path === "/api/privacy/subject-requests") return ok({ items: state.items, total: state.items.length, page: 1, pageSize: 50 });
      if (path === `/api/parties/${PARTY.id}/legal-holds`) return ok({ items: state.holds, unreadablePhones: state.unreadable });
      if (path.endsWith("/doubts")) return ok({ items: [{ id: "d1", kind: "conversa", reason: "outro_cadastro", phone: "5511988776655", name: "Marina", channel: "meta_whatsapp", lastMessageAt: null, count: 1, waiting: false }] });
      if (path === `/api/parties/${PARTY.id}/personal-data`) return ok({ party: { name: "Maria Souza" } });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, body) => {
      if (path === "/api/privacy/subject-requests") {
        return ok(makeSubjectRequest({ ...(body as Record<string, unknown>), protocol: "LGPD-2026-000124", dueAt: "2026-12-17T12:00:00.000Z" }));
      }
      if (path.endsWith("/legal-holds")) return ok({ ...HOLD, ...(body as Record<string, unknown>) });
      if (path.endsWith("/release")) return ok({ hold: { ...HOLD, releasedAt: "2026-12-20T12:00:00.000Z" }, resumed: [{ request: makeSubjectRequest({ status: "concluido" }) }] });
      if (path.endsWith("/legal-decision")) return ok({ request: WAITING, blockedBy: "Há parcela em aberto desta pessoa." });
      if (path.endsWith("/complete")) return ok(makeSubjectRequest({ status: "concluido" }));
      throw new Error(`POST inesperado ${path}`);
    },
  });
}

function renderTab(overrides: { anonymized?: boolean } = {}) {
  return renderWithProviders(<PartyPrivacyTab party={PARTY} anonymized={overrides.anonymized ?? false} />);
}

describe("PartyPrivacyTab — aba Privacidade da ficha (F2-H4)", () => {
  beforeEach(() => {
    accessState.options = {};
    state.items = [];
    state.holds = [];
    state.unreadable = [];
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    defaultRoutes();
  });

  it("pedido à espera de um processo: diz o motivo e a resposta ao titular, sem oferecer concluir", async () => {
    state.items = [WAITING];
    state.holds = [HOLD];
    const { container } = renderTab();
    const list = await screen.findByRole("list", { name: "Pedidos deste titular" });
    expect(list).toHaveTextContent("Aguardando desde 01/12/2026");
    expect(within(list).getByRole("list", { name: /Processos que seguram/u })).toHaveTextContent("Processo na Justiça: autos 1 (registrado em 01/12/2026)");
    expect(list).toHaveTextContent(NOTICE);
    expect(within(list).queryByRole("button", { name: /Concluir/u })).not.toBeInTheDocument();
    await screen.findByRole("list", { name: "Processos ligados a esta pessoa" });
    await expectNoAxeViolations(container);
  });

  it("seguir mesmo com o processo exige o motivo e avisa o que ainda impede", async () => {
    const user = userEvent.setup();
    state.items = [WAITING];
    renderTab();
    await user.click(await screen.findByRole("button", { name: /Registrar decisão do pedido/u }));
    const field = screen.getByLabelText("Por que apagar mesmo com este processo aberto?");
    await user.type(field, "curto");
    await user.click(screen.getByRole("button", { name: "Apagar mesmo assim" }));
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(mockedApi.post).not.toHaveBeenCalled();
    await user.type(field, " demais: o advogado liberou");
    await user.click(screen.getByRole("button", { name: "Apagar mesmo assim" }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("ainda não terminou"), { description: "Há parcela em aberto desta pessoa." }));
    expect(mockedApi.post).toHaveBeenCalledWith(`/api/privacy/subject-requests/${WAITING.id}/legal-decision`, { reason: "curto demais: o advogado liberou", holdIds: ["h1"] }, expect.anything());
  });

  it("lista de processos mudou: mostra a nova, não apaga e a próxima confirmação vai com ela", async () => {
    const user = userEvent.setup();
    state.items = [WAITING];
    renderTab();
    await user.click(await screen.findByRole("button", { name: /Registrar decisão do pedido/u }));
    await user.type(screen.getByLabelText("Por que apagar mesmo com este processo aberto?"), "O advogado liberou");
    const novo = { id: "h2", reason: "fiscalizacao", reference: "auto 7", createdAt: "2026-12-05T12:00:00.000Z" };
    mockedApi.post.mockRejectedValueOnce(apiError(409, "PRIVACY_LEGAL_HOLDS_CHANGED", "A lista de processos deste pedido mudou. Confira a lista nova e decida de novo.", { holds: [WAITING.legalHold!.holds![0], novo] }));
    await user.click(screen.getByRole("button", { name: "Apagar mesmo assim" }));
    expect(await screen.findByText(/Fiscalização: auto 7/u)).toBeInTheDocument();
    expect(screen.getByText(/A lista de processos deste pedido mudou/u)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Apagar mesmo assim" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenLastCalledWith(expect.stringContaining("/legal-decision"), { reason: "O advogado liberou", holdIds: ["h1", "h2"] }, expect.anything()));
  });

  it("registrar e encerrar processo; encerrar pede confirmação e conta que o apagamento terminou", async () => {
    const user = userEvent.setup();
    state.holds = [HOLD];
    renderTab();
    await user.click(await screen.findByRole("button", { name: "Encerrar: Processo na Justiça autos 1" }));
    expect(mockedApi.post).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Confirmar o encerramento/u }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Apagamento concluído", expect.anything()));
    expect(mockedApi.post).toHaveBeenCalledWith("/api/privacy/legal-holds/h1/release", {}, expect.anything());
    await user.click(screen.getByRole("button", { name: "Registrar processo" }));
    await user.selectOptions(screen.getByLabelText("Tipo"), "fiscalizacao");
    await user.type(screen.getByLabelText("Número ou referência (opcional)"), "auto 7");
    expect(screen.getByText(/Se a pessoa usou outro número antes/u)).toBeInTheDocument();
    await user.type(screen.getByLabelText("Telefones antigos (opcional)"), "(11) 93333-0001, 11 93333-0002,");
    await user.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`/api/parties/${PARTY.id}/legal-holds`, { reason: "fiscalizacao", reference: "auto 7", previousPhones: ["(11) 93333-0001", "11 93333-0002"] }, expect.anything()));
  });

  it("quem não aprova pedidos vê que está aguardando, mas não decide nem mexe nos processos", async () => {
    accessState.options = { denyActions: [["privacy_requests", "approve"]] };
    state.items = [{ ...WAITING, legalHold: { since: WAITING.legalHold!.since, notice: NOTICE } }];
    renderTab();
    expect(await screen.findByText(/Aguardando desde/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Registrar decisão/u })).not.toBeInTheDocument();
    expect(screen.queryByText("Processos ligados a esta pessoa")).not.toBeInTheDocument();
    expect(mockedApi.get.mock.calls.some(([path]) => String(path).endsWith("/legal-holds"))).toBe(false);
  });

  it("pedido com item em dúvida: mostra a lista e não oferece concluir, recusar nem anonimizar de novo", async () => {
    state.items = [makeSubjectRequest({ type: "eliminacao", status: "em_andamento", pendingDoubts: 1 })];
    renderTab();
    expect(await screen.findByRole("button", { name: /É desta pessoa, apagar: Conversa com Marina/u })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Pedidos deste titular" })).toHaveTextContent("Falta decidir");
    for (const name of [/^Concluir/u, /^Recusar/u, /^Anonimizar/u]) expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
  });

  it("telefone do cadastro que não dá para ler: avisa junto dos processos", async () => {
    state.unreadable = ["11 98765-43"];
    renderTab();
    expect(await screen.findByRole("note")).toHaveTextContent("Não dá para ler este telefone do cadastro: 11 98765-43. Corrija na ficha");
  });

  it("lista os pedidos deste titular com protocolo e prazo (consulta filtrada pela pessoa)", async () => {
    state.items = [makeSubjectRequest({ type: "acesso", daysToDue: 2, dueSoon: true })];
    renderTab();
    const list = await screen.findByRole("list", { name: "Pedidos deste titular" });
    expect(list).toHaveTextContent("LGPD-2026-000123");
    expect(list).toHaveTextContent("Acesso aos dados");
    expect(list).toHaveTextContent("Faltam 2 dias");
    expect(list).toHaveTextContent("Vence em até 3 dias");
    const call = mockedApi.get.mock.calls.find(([path]) => path === "/api/privacy/subject-requests");
    expect(call?.[1]).toMatchObject({ query: { partyId: PARTY.id } });
  });

  it("sem pedidos: diz que não há nenhum", async () => {
    renderTab();
    expect(await screen.findByText("Nenhum pedido deste titular ainda.")).toBeInTheDocument();
  });

  it("registrar pedido: nome vem da ficha, manda a pessoa e a chave, e mostra protocolo e prazo", async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole("button", { name: "Registrar pedido" }));
    expect(screen.getByLabelText("Quem pediu")).toHaveValue("Maria Souza");
    await user.selectOptions(screen.getByLabelText("Tipo de pedido"), "anonimizacao");
    await user.selectOptions(screen.getByLabelText("Canal"), "whatsapp");
    await user.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(1));
    const [path, body] = mockedApi.post.mock.calls[0]!;
    expect(path).toBe("/api/privacy/subject-requests");
    expect(body).toMatchObject({ requesterName: "Maria Souza", type: "anonimizacao", channel: "whatsapp", partyId: PARTY.id });
    expect(String((body as { idempotencyKey: string }).idempotencyKey).length).toBeGreaterThanOrEqual(8);
    const done = await screen.findByRole("status");
    expect(done).toHaveTextContent("LGPD-2026-000124");
    expect(done).toHaveTextContent("17/12/2026");
  });

  it("registrar sem tipo: erro no campo, com foco, e nada é enviado", async () => {
    const user = userEvent.setup();
    renderTab();
    await user.click(await screen.findByRole("button", { name: "Registrar pedido" }));
    await user.click(screen.getByRole("button", { name: "Registrar" }));
    const type = screen.getByLabelText("Tipo de pedido");
    expect(type).toHaveAttribute("aria-invalid", "true");
    expect(type).toHaveFocus();
    expect(screen.getByText("Escolha o tipo de pedido.")).toBeInTheDocument();
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("repetir o envio depois de falha de rede reusa a mesma chave (nada em dobro)", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValueOnce(apiError(503, "NETWORK", "Sem resposta"));
    renderTab();
    await user.click(await screen.findByRole("button", { name: "Registrar pedido" }));
    await user.selectOptions(screen.getByLabelText("Tipo de pedido"), "acesso");
    await user.click(screen.getByRole("button", { name: "Registrar" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Registrar" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledTimes(2));
    const keys = mockedApi.post.mock.calls.map(([, body]) => (body as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it("sem privacy_requests.create não há \"Registrar pedido\"; sem view não consulta a fila", async () => {
    accessState.options = { denyActions: [["privacy_requests", "create"], ["privacy_requests", "view"]] };
    renderTab();
    await screen.findByRole("button", { name: "Baixar dados do titular" });
    expect(screen.queryByRole("button", { name: "Registrar pedido" })).not.toBeInTheDocument();
    expect(mockedApi.get.mock.calls.some(([path]) => path === "/api/privacy/subject-requests")).toBe(false);
  });

  it("sem privacy_requests.approve: nem baixar, nem anonimizar, nem concluir", async () => {
    accessState.options = { denyActions: [["privacy_requests", "approve"]] };
    state.items = [makeSubjectRequest({ type: "anonimizacao" })];
    renderTab();
    await screen.findByRole("list", { name: "Pedidos deste titular" });
    expect(screen.queryByRole("button", { name: "Baixar dados do titular" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Anonimizar/u })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Concluir/u })).not.toBeInTheDocument();
  });

  it("baixar dados do titular gera o arquivo JSON", async () => {
    const createObjectURL = vi.fn(() => "blob:titular");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Baixar dados do titular" }));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(mockedApi.get).toHaveBeenCalledWith(`/api/parties/${PARTY.id}/personal-data`, expect.anything());
    expect(click).toHaveBeenCalled();
    click.mockRestore();
  });

  it("anonimizar só a partir de um pedido de anonimização em aberto; sem ele, explica o caminho", async () => {
    state.items = [makeSubjectRequest({ type: "acesso" })];
    const first = renderTab();
    expect(await screen.findByText(/registre antes um pedido de anonimização ou eliminação/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Anonimizar/u })).not.toBeInTheDocument();
    first.unmount();

    state.items = [makeSubjectRequest({ type: "anonimizacao", protocol: "LGPD-2026-000123" })];
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Anonimizar pelo pedido LGPD-2026-000123" }));
    expect(await screen.findByRole("alertdialog", { name: /Anonimizar Maria Souza/u })).toBeInTheDocument();
  });

  it("cadastro já anonimizado: sem baixar e sem anonimizar", async () => {
    state.items = [makeSubjectRequest({ type: "anonimizacao", status: "concluido" })];
    renderTab({ anonymized: true });
    await screen.findByRole("list", { name: "Pedidos deste titular" });
    expect(screen.queryByRole("button", { name: "Baixar dados do titular" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Anonimizar/u })).not.toBeInTheDocument();
  });

  it("apagamento incompleto: aparece como incompleto, sem concluir à mão, e tentar agora repete o mesmo pedido", async () => {
    const pending = makeSubjectRequest({ type: "anonimizacao", status: "em_andamento", erasePending: true });
    state.items = [pending];
    const done = { party: { id: PARTY.id, name: "Titular anonimizado", anonymizedAt: "2026-12-25T12:00:00.000Z", retentionUntil: null }, request: makeSubjectRequest({ ...pending, status: "concluido", erasePending: undefined }), erased: [], retained: [] };
    mockedApi.post.mockResolvedValueOnce(ok(done));
    renderTab({ anonymized: true });
    const list = await screen.findByRole("list", { name: "Pedidos deste titular" });
    expect(list).toHaveTextContent("Incompleto: falta apagar");
    expect(screen.queryByRole("button", { name: /Concluir|Recusar|Anonimizar/u })).not.toBeInTheDocument();
    await userEvent.click(within(list).getByRole("button", { name: `Tentar agora ${pending.protocol}` }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`/api/parties/${PARTY.id}/anonymize`, { requestId: pending.id, confirm: true }, expect.anything()));
  });

  it("concluir um pedido pede a resposta dada ao titular", async () => {
    const user = userEvent.setup();
    state.items = [makeSubjectRequest({ type: "acesso", protocol: "LGPD-2026-000123" })];
    renderTab();
    await user.click(await screen.findByRole("button", { name: "Concluir LGPD-2026-000123" }));
    const dialog = await screen.findByRole("alertdialog", { name: /Concluir o pedido LGPD-2026-000123/u });
    await user.click(within(dialog).getByRole("button", { name: "Concluir pedido" }));
    expect(within(dialog).getByText("Escreva a resposta dada ao titular.")).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText("Resposta dada ao titular"), "Dados enviados por e-mail em 02/12.");
    await user.click(within(dialog).getByRole("button", { name: "Concluir pedido" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(
      `/api/privacy/subject-requests/${state.items.length ? (state.items[0] as { id: string }).id : ""}/complete`,
      { response: "Dados enviados por e-mail em 02/12." },
      expect.anything(),
    ));
  });

  it("sem violações de acessibilidade (axe)", async () => {
    state.items = [makeSubjectRequest({ type: "anonimizacao", daysToDue: 1, dueSoon: true })];
    const { container } = renderTab();
    await screen.findByRole("list", { name: "Pedidos deste titular" });
    await expectNoAxeViolations(container);
  });
});
