import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { releaseTime, type AiRequest } from "@/features/connection-actions/api";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import { AiRequestsPage } from "./AiRequestsPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/stores/authStore", () => ({ useAuthStore: (pick: (state: unknown) => unknown) => pick({ user: { id: "ana" } }) }));

const LIST = "/api/connection-operations";
const mocked = apiMock(api);

const request = (over: Partial<AiRequest> = {}): AiRequest => ({
  pedido: "p1", situacao: "incerto", titulo: "Enviar a proposta por e-mail", resumo: "Proposta 12 para SINTETICO Loja",
  valorCents: 125_000, efeitos: ["Manda um e-mail para o cliente"], destinatarios: ["loja@exemplo.test"],
  mensagem: "Ficou sem resultado. Confira antes de pedir de novo.", conexao: "SINTETICO Assistente", quando: "2026-12-20T15:00:00.000Z",
  conferir: { deFora: "o e-mail para o cliente", tela: "/dashboard/vendas" }, naoAconteceuApos: null, conferencia: null, ...over,
});
const answered = request({ pedido: "p2", situacao: "falhou", conferir: null, mensagem: "Uma pessoa conferiu: não saiu.", conferencia: { quando: "2026-12-21T12:00:00.000Z", quem: "ana", aconteceu: false } });

let current: AiRequest;
let more: boolean;
let listError: unknown;
let postError: unknown;
let posts: Array<{ path: string; body: unknown }>;

const listQueries = () => mocked.get.mock.calls.filter(([path]) => path === LIST).map(([, options]) => (options as { query: Record<string, unknown> }).query);
const open = (url = "/?pedido=p1") => renderWithProviders(<AiRequestsPage />, { url });
const panel = () => screen.findByRole("dialog", { name: "Enviar a proposta por e-mail" });

describe("Pedidos de IA para conferir (F7-FIX-K4F)", () => {
  beforeEach(() => {
    current = request(); more = false; listError = null; postError = null; posts = [];
    for (const fn of Object.values(mocked)) fn.mockReset();
    routeApi(mocked, {
      get: (path, options) => {
        if (path === LIST) {
          if (listError) throw listError;
          return ok({ itens: (options as { query: { situacao: string } }).query.situacao === "historico" ? [answered] : [current], haMais: more });
        }
        if (path === `${LIST}/p1`) return ok(current);
        throw apiError(404, "OPERATION_NOT_FOUND", "Pedido não encontrado.");
      },
      post: (path, body) => {
        posts.push({ path, body });
        if (postError) throw postError;
        const { aconteceu } = body as { aconteceu: boolean };
        current = request({ situacao: aconteceu ? "concluida" : "falhou", conferir: null, conferencia: { quando: "2026-12-21T12:00:00.000Z", quem: "ana", aconteceu } });
        return ok(current);
      },
    });
    setViewport(1280);
  });

  it("a lista diz o que a IA tentou, o valor, quando e por qual conexão", async () => {
    const { container } = open("/");
    const table = await screen.findByRole("table", { name: "Pedidos para conferir" });
    await waitFor(() => expect(table).toHaveTextContent("Enviar a proposta por e-mail"));
    for (const text of ["Proposta 12 para SINTETICO Loja", "1.250,00", "20/12/2026", "SINTETICO Assistente"]) expect(table).toHaveTextContent(text);
    expect(listQueries()[0]).toEqual({ situacao: "duvida", limit: 20 });
    await expectNoAxeViolations(container);
  });

  it("carregando, vazio, erro e sem permissão", async () => {
    mocked.get.mockImplementation(() => new Promise(() => undefined));
    const loading = open("/");
    expect(screen.queryByText("Nada para conferir")).not.toBeInTheDocument();
    loading.unmount();
    mocked.get.mockImplementation(async () => ok({ itens: [], haMais: false }));
    const empty = open("/");
    expect(await screen.findByText("Nada para conferir")).toBeInTheDocument();
    empty.unmount();
    // Resposta sem a lista é erro, nunca "nada para conferir".
    mocked.get.mockImplementation(async () => ok({}));
    const broken = open("/");
    expect(await screen.findByText("Não foi possível carregar os pedidos")).toBeInTheDocument();
    mocked.get.mockImplementation(async () => ok({ itens: [request()], haMais: false }));
    await userEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Enviar a proposta por e-mail")).toBeInTheDocument();
    broken.unmount();
    mocked.get.mockImplementation(async () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    open("/");
    expect(await screen.findByText("Sem permissão para ver estes pedidos")).toBeInTheDocument();
  });

  it("pelo teclado: abre o pedido, vê o que conferir e só grava com motivo", async () => {
    const user = userEvent.setup();
    open("/");
    const row = (await screen.findByText("Enviar a proposta por e-mail")).closest("tr")!;
    row.focus();
    await user.keyboard("{Enter}");
    const dialog = await panel();
    await waitFor(() => expect(dialog).toHaveTextContent("o e-mail para o cliente"));
    expect(dialog).toHaveTextContent("loja@exemplo.test");
    expect(within(dialog).getByRole("link", { name: "abrir a tela" })).toHaveAttribute("href", "/dashboard/vendas");
    await expectNoAxeViolations(dialog);
    within(dialog).getByRole("button", { name: "Não aconteceu" }).focus();
    await user.keyboard("{Enter}");
    const confirm = await screen.findByRole("alertdialog", { name: /^Não aconteceu:/u });
    expect(confirm).toHaveTextContent("A IA da conexão SINTETICO Assistente vai ler este texto");
    await expectNoAxeViolations(confirm);
    const save = within(confirm).getByRole("button", { name: "Gravar: não aconteceu" });
    await user.click(save);
    expect(within(confirm).getByText("Escreva como você conferiu.")).toBeInTheDocument();
    const reason = within(confirm).getByLabelText("Como você conferiu?");
    expect(reason).toHaveFocus();
    await user.type(reason, " oi ");
    await user.click(save);
    expect(within(confirm).getByText(/pelo menos 5 letras/u)).toBeInTheDocument();
    expect(posts).toEqual([]);
    await user.clear(reason);
    await user.type(reason, "  O cliente disse que não chegou  ");
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(posts).toEqual([{ path: `${LIST}/p1/resolve`, body: { aconteceu: false, motivo: "O cliente disse que não chegou" } }]);
    await waitFor(() => expect(dialog).toHaveTextContent("Não aconteceu · Você"));
    expect(within(dialog).queryByRole("button", { name: "Aconteceu" })).not.toBeInTheDocument();
  });

  it("enquanto a ação pode estar rodando, só 'não aconteceu' espera, com a hora em que libera", async () => {
    const until = "2026-12-20T15:10:20.000Z";
    current = request({ naoAconteceuApos: until });
    open();
    const dialog = await panel();
    const blocked = within(dialog).getByRole("button", { name: "Não aconteceu" });
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveAccessibleDescription(expect.stringContaining(`libera às ${releaseTime(until, "America/Sao_Paulo")}`));
    // Arredonda para cima: na hora mostrada já pode.
    expect(releaseTime(until, "America/Sao_Paulo")).toBe("12:11");
    // No relógio da empresa, não no do computador.
    expect(releaseTime(until, "America/Manaus")).toBe("11:11");
    expect(within(dialog).getByRole("button", { name: "Aconteceu" })).toBeEnabled();
  });

  it("recusa do servidor aparece no aviso, o texto escrito fica e o pedido é lido de novo", async () => {
    const user = userEvent.setup();
    postError = apiError(409, "OPERATION_STILL_RUNNING", "A ação ainda pode estar rodando. Tente depois das 12:11.");
    open();
    await user.click(within(await panel()).getByRole("button", { name: "Não aconteceu" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.type(within(confirm).getByLabelText("Como você conferiu?"), "Olhei e não saiu");
    current = request({ naoAconteceuApos: "2026-12-20T15:11:00.000Z" });
    await user.click(within(confirm).getByRole("button", { name: "Gravar: não aconteceu" }));
    expect(await within(confirm).findByRole("alert")).toHaveTextContent("Tente depois das 12:11.");
    expect(within(confirm).getByLabelText("Como você conferiu?")).toHaveValue("Olhei e não saiu");
    await user.click(within(confirm).getByRole("button", { name: "Voltar" }));
    await waitFor(async () => expect(within(await panel()).getByRole("button", { name: "Não aconteceu" })).toBeDisabled());
  });

  it("histórico: diz a resposta, quem deu e quando; e pede mais quando há", async () => {
    more = true;
    open("/?ver=historico");
    const table = await screen.findByRole("table", { name: "Pedidos já conferidos" });
    await waitFor(() => expect(table).toHaveTextContent("Não aconteceu · Você, em 21/12/2026"));
    await userEvent.click(screen.getByRole("button", { name: "Mostrar mais" }));
    expect(await screen.findByText(/Aqui aparecem os mais recentes/u)).toBeInTheDocument();
    expect(listQueries().at(-1)).toEqual({ situacao: "historico", limit: 50 });
    await userEvent.selectOptions(screen.getByLabelText("Mostrar"), "duvida");
    expect(await screen.findByRole("table", { name: "Pedidos para conferir" })).toBeInTheDocument();
  });

  it("pedido de outra pessoa ou empresa: diz que não está disponível, sem dar pista", async () => {
    open("/?pedido=outro");
    expect(await screen.findByText("Este pedido não está disponível para você")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aconteceu" })).not.toBeInTheDocument();
  });

  it("390 px: a lista vira cartões com os mesmos dados e abre o pedido", async () => {
    setViewport(390);
    const { container } = open("/");
    const list = await screen.findByRole("list", { name: "Pedidos para conferir" });
    await waitFor(() => expect(list).toHaveTextContent("1.250,00"));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(within(list).getByText("Enviar a proposta por e-mail"));
    expect(await panel()).toBeInTheDocument();
  });
});
