import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, renderWithProviders, routeApi } from "@/test/parties";
import { makeSubjectRequest } from "@/test/privacy";

import type { EraseDoubt } from "./api";
import { EraseDoubts } from "./EraseDoubts";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const mockedApi = apiMock(api);
const TALK: EraseDoubt = { id: "d1", kind: "conversa", reason: "outro_cadastro", phone: "5511988776655", name: "Marina", channel: "meta_whatsapp", lastMessageAt: "2026-12-10T15:00:00.000Z", count: 12, waiting: false };
const HELD: EraseDoubt = { ...TALK, id: "d2", name: "Rosa", reason: "guarda", waiting: true };
const PHONE: EraseDoubt = { ...TALK, id: "d3", kind: "telefone", reason: "telefone_ilegivel", phone: "98765", name: null, channel: null, lastMessageAt: null, count: 0 };
const REQUEST = makeSubjectRequest({ type: "eliminacao", status: "em_andamento", pendingDoubts: 3 });
const URL = `/api/privacy/subject-requests/${REQUEST.id}/doubts`;
const state = vi.hoisted(() => ({ items: [] as unknown[] }));

/** O servidor de mentira tira da lista o item decidido, como o de verdade. */
function serve() {
  routeApi(mockedApi, {
    get: (path) => { if (path !== URL) throw new Error(`GET inesperado ${path}`); return ok({ items: state.items }); },
    post: (path) => {
      state.items = state.items.filter((item) => !path.endsWith(`/${(item as EraseDoubt).id}`));
      return ok({ request: { ...REQUEST, status: state.items.length === 0 ? "concluido" : "em_andamento", pendingDoubts: state.items.length }, items: state.items });
    },
  });
}

describe("EraseDoubts — itens em dúvida do pedido do titular", () => {
  beforeEach(() => {
    state.items = [TALK, HELD, PHONE];
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    vi.mocked(toast.success).mockReset();
    serve();
  });

  it("mostra o que ajuda a reconhecer cada item e não oferece apagar o que um processo segura", async () => {
    const { container } = renderWithProviders(<EraseDoubts request={REQUEST} canApprove />);
    const list = await screen.findByRole("list", { name: "Falta decidir 3 itens que podem ser desta pessoa" });
    expect(list).toHaveTextContent("Conversa com Marina, (11) 98877-6655");
    expect(list).toHaveTextContent("também está em outro cadastro. 12 mensagens pelo WhatsApp; a última em 10/12/2026.");
    expect(list).toHaveTextContent("Há processo aberto de alguém desta conversa");
    expect(within(list).queryByRole("button", { name: /É desta pessoa, apagar: Conversa com Rosa/u })).not.toBeInTheDocument();
    expect(within(list).getByRole("button", { name: /Não é, manter: Conversa com Rosa/u })).toBeEnabled();
    await expectNoAxeViolations(container);
  });

  it("apagar pede confirmação; manter vai direto; o foco volta para o título e a tela recebe o pedido novo", async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    renderWithProviders(<EraseDoubts request={REQUEST} canApprove onChanged={onChanged} />);
    await user.click(await screen.findByRole("button", { name: /É desta pessoa, apagar: Conversa com Marina/u }));
    expect(mockedApi.post).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Voltar" }));
    await user.click(screen.getByRole("button", { name: /É desta pessoa, apagar: Conversa com Marina/u }));
    await user.click(screen.getByRole("button", { name: /^Apagar para sempre/u }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`${URL}/d1`, { decision: "apagar" }, expect.anything()));
    await waitFor(() => expect(screen.getByText("Falta decidir 3 itens que podem ser desta pessoa")).toHaveFocus());
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ pendingDoubts: 2 }));
    await user.click(await screen.findByRole("button", { name: /Não é, manter: Conversa com Rosa/u }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenLastCalledWith(`${URL}/d2`, { decision: "manter" }, expect.anything()));
  });

  it("telefone que não dá para ler: pede o número inteiro, com DDD, e procura as conversas dele", async () => {
    const user = userEvent.setup();
    state.items = [PHONE];
    renderWithProviders(<EraseDoubts request={{ ...REQUEST, pendingDoubts: 1 }} canApprove />);
    const field = await screen.findByLabelText("Número certo, com DDD");
    await user.type(field, "98765-4321");
    await user.click(screen.getByRole("button", { name: "Procurar as conversas" }));
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription("Escreva o número inteiro, com DDD. Se for de outro país, comece com + e o código do país.");
    expect(mockedApi.post).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "(11) 98765-4321");
    await user.click(screen.getByRole("button", { name: "Procurar as conversas" }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`${URL}/d3`, { decision: "apagar", phone: "(11) 98765-4321" }, expect.anything()));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Pedido concluído", expect.anything()));
  });

  it("seguir sem o número: antes de gravar, mostra o que fica de fora e o que o titular vai ler", async () => {
    const user = userEvent.setup();
    state.items = [PHONE];
    const { container } = renderWithProviders(<EraseDoubts request={{ ...REQUEST, pendingDoubts: 1 }} canApprove />);
    await user.click(await screen.findByRole("button", { name: /^Não sei o número, seguir sem ele/u }));
    expect(mockedApi.post).not.toHaveBeenCalled();
    const warning = screen.getByText(/As conversas do telefone 98765 não serão procuradas/u);
    expect(warning).toHaveTextContent("se existirem, continuam na Caixa de entrada e na memória da Sofia");
    expect(warning).toHaveTextContent("A resposta ao titular vai dizer isso");
    expect(warning).toHaveFocus();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Voltar" }));
    expect(screen.getByRole("button", { name: /^Não sei o número, seguir sem ele/u })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: /^Não sei o número, seguir sem ele/u }));
    await user.click(screen.getByRole("button", { name: /^Seguir sem procurar/u }));
    await waitFor(() => expect(mockedApi.post).toHaveBeenCalledWith(`${URL}/d3`, { decision: "manter" }, expect.anything()));
  });

  it("dois telefones na lista: cada campo aponta para o próprio aviso", async () => {
    const user = userEvent.setup();
    state.items = [PHONE, { ...PHONE, id: "d4", phone: "12345" }];
    renderWithProviders(<EraseDoubts request={{ ...REQUEST, pendingDoubts: 2 }} canApprove />);
    for (const button of await screen.findAllByRole("button", { name: "Procurar as conversas" })) await user.click(button);
    const ids = screen.getAllByLabelText("Número certo, com DDD").map((field) => field.getAttribute("aria-describedby"));
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
  });

  it("processo registrado enquanto a tela estava aberta: diz por que não apagou e o item continua", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockRejectedValueOnce(apiError(409, "PRIVACY_LEGAL_HOLD", "Há processo aberto ligado a esta conversa. Encerre o processo e decida de novo."));
    renderWithProviders(<EraseDoubts request={REQUEST} canApprove />);
    await user.click(await screen.findByRole("button", { name: /É desta pessoa, apagar: Conversa com Marina/u }));
    await user.click(screen.getByRole("button", { name: /^Apagar para sempre/u }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Não foi possível gravar a decisão", { description: expect.stringContaining("Há processo aberto") }));
    expect(screen.getByText("Conversa com Marina, (11) 98877-6655")).toBeInTheDocument();
  });

  it("quem não aprova pedidos vê só que falta decidir, sem consultar a lista", () => {
    renderWithProviders(<EraseDoubts request={REQUEST} canApprove={false} />);
    expect(screen.getByText("Falta decidir 3 itens que podem ser desta pessoa")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(mockedApi.get).not.toHaveBeenCalled();
  });
});
