import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { renderFiscal } from "../test-utils";
import { ReceivedList } from "./ReceivedList";
import {
  CAT_COMPRAS, FILE_XML, NOTE_1, NOTE_2, NOTE_3, NOW, PAYABLE_DOC, makeAlert, makeReceived, newReceivedFake, receivedRoutes, type FakeReceived,
} from "./received-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions }, download: vi.fn() }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("../download", () => ({ triggerDownload: mocks.download }));

const mockedApi = apiMock(api);
let fake: FakeReceived;

const MOINHO = "Moinho Sul Ltda";
const ATACADO = "Atacado Norte SA";

function twoNotes(): FakeReceived {
  return newReceivedFake({
    notes: [
      makeReceived({ id: NOTE_1, issuerName: MOINHO, manifestationDeadline: "2026-12-13" }),
      makeReceived({ id: NOTE_2, issuerName: ATACADO, manifestationDeadline: "2026-12-31", totalCents: 8000, xmlDownloaded: false }),
    ],
  });
}

function renderList(access: FakeAccessOptions = {}, url = "/dashboard/fiscal?aba=recebidas") {
  mocks.access.options = access;
  return renderFiscal(<ReceivedList />, url);
}

const button = (name: RegExp | string) => screen.findByRole("button", { name });
const receivedGets = () => mockedApi.get.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/received");
const lastQuery = () => (receivedGets().at(-1)?.[1] as { query?: Record<string, unknown> } | undefined)?.query ?? {};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  setViewport(1280);
  mocks.access.options = {};
  fake = twoNotes();
  routeApi(mockedApi, receivedRoutes(fake));
});

describe("ReceivedList — notas recebidas (F4-I4)", () => {
  it("lista emitente, valor, emissão, situação da manifestação e o prazo em destaque", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    renderList();
    const table = await screen.findByRole("table", { name: "Notas recebidas" });
    const row = table.querySelector<HTMLElement>(`[data-received-id="${NOTE_1}"]`)!;
    expect(within(row).getByText(MOINHO)).toBeInTheDocument();
    expect(within(row).getByText("R$ 1.250,50")).toBeInTheDocument();
    expect(within(row).getByText("05/12/2026")).toBeInTheDocument();
    expect(within(row).getByText("Sem manifestação")).toBeInTheDocument();
    const deadline = within(row).getByText("vence em 3 dias");
    expect(deadline).toHaveAttribute("data-tone", "danger");
    expect(within(row).getByText(/até 13\/12\/2026/u)).toBeInTheDocument();
    // O prazo mais folgado não alarma.
    const other = table.querySelector<HTMLElement>(`[data-received-id="${NOTE_2}"]`)!;
    expect(within(other).getByText("vence em 21 dias")).toHaveAttribute("data-tone", "neutral");
  });

  it("os totais do topo são os contadores do servidor", async () => {
    renderList();
    const summary = await screen.findByRole("group", { name: "Resumo das notas recebidas" });
    expect(within(summary).getByText("A manifestar")).toBeInTheDocument();
    expect(summary).toHaveTextContent(/A manifestar\s*2/u);
    expect(summary).toHaveTextContent(/Vencem em 7 dias\s*1/u);
  });

  it("usa os alertas de prazo do servidor no destaque; se a rota falhar, vale o prazo da própria lista", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    fake.alerts = [makeAlert(NOTE_1, 3)];
    const view = renderList();
    expect(await screen.findByText("Aviso de 3 dias enviado")).toBeInTheDocument();
    view.unmount();

    vi.clearAllMocks();
    fake.alertsFail = true;
    routeApi(mockedApi, receivedRoutes(fake));
    renderList();
    expect(await screen.findByText("vence em 3 dias")).toBeInTheDocument();
    expect(screen.queryByText(/Aviso de/u)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("o filtro 'A manifestar' pede só as notas a manifestar ao servidor", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    const filters = screen.getByRole("group", { name: "Filtros" });
    await user.click(within(filters).getByRole("button", { name: "A manifestar" }));
    await waitFor(() => expect(lastQuery().manifestation).toBe("a_manifestar"));
    expect(within(filters).getByRole("button", { name: "A manifestar" })).toHaveAttribute("aria-pressed", "true");
  });

  it("'Vence em 7 dias' troca o filtro de manifestação; 'Sem conta a pagar' soma com ele", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    const filters = screen.getByRole("group", { name: "Filtros" });
    await user.click(within(filters).getByRole("button", { name: "A manifestar" }));
    await user.click(within(filters).getByRole("button", { name: "Vence em 7 dias" }));
    await waitFor(() => expect(lastQuery().manifestation).toBe("vence_7_dias"));
    expect(within(filters).getByRole("button", { name: "A manifestar" })).toHaveAttribute("aria-pressed", "false");
    await user.click(within(filters).getByRole("button", { name: "Sem conta a pagar" }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ manifestation: "vence_7_dias", payable: "sem" }));
    await user.click(within(filters).getByRole("button", { name: "Limpar filtros" }));
    await waitFor(() => expect(lastQuery().manifestation).toBeUndefined());
    expect(lastQuery().payable).toBeUndefined();
  });

  it("abre já filtrada quando o link do Início ou do sino pede (?filtro=a_manifestar)", async () => {
    renderList({}, "/dashboard/fiscal?aba=recebidas&filtro=a_manifestar");
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(lastQuery().manifestation).toBe("a_manifestar");
    expect(screen.getByRole("button", { name: "A manifestar" })).toHaveAttribute("aria-pressed", "true");
  });

  it("sem notas: mostra o próximo passo; com filtro e sem resultado: oferece limpar", async () => {
    fake.notes = [];
    const user = userEvent.setup();
    renderList();
    expect(await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Buscar agora" }).length).toBeGreaterThan(0);
    await user.click(within(screen.getByRole("group", { name: "Filtros" })).getByRole("button", { name: "Sem conta a pagar" }));
    expect(await screen.findByRole("heading", { name: "Nenhuma nota com estes filtros" })).toBeInTheDocument();
  });

  it("carregando e erro com 'Tentar de novo'", async () => {
    const user = userEvent.setup();
    let fail = true;
    fake.forced.set("GET /api/fiscal/v2/received", () => {
      if (fail) throw apiError(500, "INTERNAL", "O servidor não conseguiu listar as notas recebidas.");
      return { success: true, data: { items: fake.notes, total: 2, counters: { toManifest: 2, dueIn7Days: 1 } } };
    });
    renderList();
    expect(screen.getByText("Carregando as notas recebidas…")).toBeInTheDocument();
    expect(await screen.findByText("O servidor não conseguiu listar as notas recebidas.")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Notas recebidas" })).toBeInTheDocument();
  });

  it("sem permissão: o atendente não vê a lista e nada é pedido ao servidor", async () => {
    renderList({ deny: ["fiscal_received"] });
    expect(await screen.findByText(/não inclui as notas recebidas/u)).toBeInTheDocument();
    expect(receivedGets()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Buscar agora" })).toBeNull();
  });

  it("403 do servidor vira o estado sem permissão, sem 'Tentar de novo'", async () => {
    fake.forced.set("GET /api/fiscal/v2/received", () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso.");
    });
    renderList();
    expect(await screen.findByText(/não inclui as notas recebidas/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("só ver: sem as ações que mudam alguma coisa (manifestar, lançar, buscar), mas baixa o XML", async () => {
    renderList({ denyActions: [["fiscal_received", "edit"], ["fiscal_received", "create"]] });
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: /^Ciência/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Confirmar/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Lançar conta a pagar/u })).toBeNull();
    expect(screen.queryByRole("button", { name: "Buscar agora" })).toBeNull();
    expect(screen.getByRole("button", { name: `Baixar XML — ${MOINHO}` })).toBeInTheDocument();
  });

  it("lançar conta a pagar exige poder criar contas a pagar também", async () => {
    renderList({ denyActions: [["finance_payables", "create"]] });
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: /^Lançar conta a pagar/u })).toBeNull();
    expect(screen.getByRole("button", { name: `Ciência — ${MOINHO}` })).toBeInTheDocument();
  });

  it("F7-FILA-EXTERNA: a manifestação que está saindo, não saiu ou ficou sem resposta aparece na nota", async () => {
    const sending = { action: "manifestar", code: null, since: "2026-12-26T12:00:00.000Z", responsibleId: "pessoa-sintetica" } as const;
    fake.notes = [
      makeReceived({ id: NOTE_1, issuerName: MOINHO, sending: { ...sending, state: "enviando" } }), makeReceived({ id: NOTE_2, issuerName: ATACADO, sending: { ...sending, state: "incerto" } }),
      makeReceived({ id: NOTE_3, issuerName: "Transportes Beta", sending: { ...sending, state: "enviado" } }),
    ];
    renderList();
    const row = (name: string) => screen.getByText(name).closest("tr")!;
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(row(MOINHO)).toHaveTextContent(/Enviando.*Não precisa manifestar de novo/u);
    expect(row(ATACADO)).toHaveTextContent(/Sem confirmação.*Responsável: quem fez o pedido/u);
    expect(row("Transportes Beta")).not.toHaveTextContent(/Enviado|Responsável/u);
  });

  it("cada nota mostra só as manifestações que cabem nela", async () => {
    fake.notes = [
      makeReceived({ id: NOTE_1, issuerName: MOINHO, manifestationStatus: "ciencia" }),
      makeReceived({ id: NOTE_2, issuerName: ATACADO, manifestationStatus: "confirmacao" }),
      makeReceived({ id: NOTE_3, issuerName: "Transportes Beta", model: "cte", xmlDownloaded: false }),
    ];
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: `Ciência — ${MOINHO}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Confirmar — ${MOINHO}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Desconhecer — ${MOINHO}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Operação não realizada — ${MOINHO}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Lançar conta a pagar — ${ATACADO}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Confirmar — ${ATACADO}` })).toBeNull();
    expect(screen.queryByRole("button", { name: `Ciência — ${ATACADO}` })).toBeNull();
    // FIX-O9 (28): depois de uma conclusiva (confirmação) também somem Desconhecer e Operação não realizada.
    expect(screen.queryByRole("button", { name: `Desconhecer — ${ATACADO}` })).toBeNull();
    expect(screen.queryByRole("button", { name: `Operação não realizada — ${ATACADO}` })).toBeNull();
    // CT-e não tem manifestação do destinatário, mas a conta a pagar vale para ele.
    expect(screen.queryByRole("button", { name: /^(Ciência|Confirmar|Desconhecer|Operação não realizada) — Transportes Beta/u })).toBeNull();
    expect(screen.getByRole("button", { name: "Lançar conta a pagar — Transportes Beta" })).toBeInTheDocument();
  });

  it("Ciência abre a prévia da manifestação; conclusiva também", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await button(`Ciência — ${MOINHO}`));
    expect(await screen.findByRole("dialog", { name: "Ciência da operação" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Voltar" }));
    await user.click(await button(`Operação não realizada — ${MOINHO}`));
    expect(await screen.findByRole("dialog", { name: "Operação não realizada" })).toBeInTheDocument();
  });

  it("depois da manifestação a lista se atualiza com a situação nova", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await button(`Ciência — ${MOINHO}`));
    await user.click(await button("Registrar ciência"));
    expect(await screen.findByText(/Manifestação registrada/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Fechar" }));
    const table = await screen.findByRole("table", { name: "Notas recebidas" });
    await waitFor(() => expect(within(table.querySelector<HTMLElement>(`[data-received-id="${NOTE_1}"]`)!).getByText("Ciência registrada")).toBeInTheDocument());
  });

  it("Baixar XML pede o link curto do arquivo guardado e dispara o download", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await button(`Baixar XML — ${MOINHO}`));
    await waitFor(() => expect(mocks.download).toHaveBeenCalledTimes(1));
    expect(mocks.download.mock.calls[0]![0]).toBe(`https://armazenamento.exemplo/${FILE_XML}?assinado=1`);
    expect(String(mocks.download.mock.calls[0]![1])).toMatch(/\.xml$/u);
    // A nota sem XML guardado não oferece o botão.
    expect(screen.queryByRole("button", { name: `Baixar XML — ${ATACADO}` })).toBeNull();
  });

  it("Baixar XML com o arquivo sumido: diz o que houve, sem quebrar", async () => {
    const user = userEvent.setup();
    fake.files = [];
    renderList();
    await user.click(await button(`Baixar XML — ${MOINHO}`));
    expect(await screen.findByText(/ainda não tem o XML guardado/u)).toBeInTheDocument();
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("lançar conta a pagar mostra as parcelas do XML e, depois de lançada, o botão some e entra o link do título", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await button(`Lançar conta a pagar — ${MOINHO}`));
    const dialog = await screen.findByRole("dialog", { name: "Lançar conta a pagar" });
    expect(await within(dialog).findByLabelText("Vencimento da parcela 1")).toHaveValue("2026-12-30");
    await user.selectOptions(within(dialog).getByLabelText("Categoria"), CAT_COMPRAS);
    await user.click(within(dialog).getByRole("button", { name: "Lançar conta a pagar" }));
    expect(await within(dialog).findByText(/Conta a pagar lançada/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Fechar" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: `Lançar conta a pagar — ${MOINHO}` })).toBeNull());
    expect(screen.getByRole("link", { name: `Ver conta a pagar — ${MOINHO}` })).toHaveAttribute("href", `/dashboard/financeiro?aba=pagar&registro=${PAYABLE_DOC}`);
    // A outra nota continua com o botão.
    expect(screen.getByRole("button", { name: `Lançar conta a pagar — ${ATACADO}` })).toBeInTheDocument();
  });

  it("o destaque dos avisos usa o total (count) do servidor, não o tamanho da lista, e pede o máximo de avisos", async () => {
    fake.alerts = [makeAlert(NOTE_1, 3)];
    fake.alertsCount = 7;
    renderList();
    expect(await screen.findByText("7 notas com aviso de prazo ativo")).toBeInTheDocument();
    const alertCalls = mockedApi.get.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/received/alerts");
    expect((alertCalls[0]?.[1] as { query?: Record<string, unknown> } | undefined)?.query).toEqual({ limit: 200 });
    // O aviso de cada nota continua vindo da lista.
    expect(screen.getByText("Aviso de 3 dias enviado")).toBeInTheDocument();
  });

  it("sem avisos ativos (count 0) o destaque não aparece; um só aviso fala no singular", async () => {
    const view = renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByText(/com aviso de prazo ativo/u)).toBeNull();
    view.unmount();
    fake.alerts = [makeAlert(NOTE_1, 1)];
    renderList();
    expect(await screen.findByText("1 nota com aviso de prazo ativo")).toBeInTheDocument();
  });
  it("'Importar produtos' aparece só para NF-e autorizada, com XML guardado, sem importação feita e para quem pode criar notas recebidas e produtos", async () => {
    fake.notes = [
      makeReceived({ id: NOTE_1, issuerName: MOINHO }),
      makeReceived({ id: NOTE_2, issuerName: ATACADO, xmlDownloaded: false }),
      makeReceived({ id: NOTE_3, issuerName: "Transportes Beta", model: "cte" }),
      makeReceived({ issuerName: "Padaria Lua", productImportId: "99999999-0000-4000-8000-000000000001" }),
      makeReceived({ issuerName: "Mercado Sol", manifestationStatus: "desconhecimento" }),
    ];
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.getByRole("button", { name: `Importar produtos — ${MOINHO}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Importar produtos — ${ATACADO}` })).toBeNull();
    expect(screen.queryByRole("button", { name: "Importar produtos — Transportes Beta" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Importar produtos — Padaria Lua" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Importar produtos — Mercado Sol" })).toBeNull();
    expect(screen.getByText("Produtos importados")).toBeInTheDocument();
  });

  it("'Importar produtos' exige também poder criar produtos", async () => {
    renderList({ denyActions: [["products", "create"]] });
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: /^Importar produtos/u })).toBeNull();
  });

  it("'Importar produtos' também some para quem não pode criar notas recebidas", async () => {
    renderList({ denyActions: [["fiscal_received", "create"]] });
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: /^Importar produtos/u })).toBeNull();
  });

  it("'Importar produtos' abre a prévia dos itens da nota e, depois de importar, a nota passa a mostrar 'Produtos importados'", async () => {
    const user = userEvent.setup();
    fake.notes = fake.notes.map((note) => ({ ...note, xmlDownloaded: true }));
    renderList();
    await user.click(await button(`Importar produtos — ${MOINHO}`));
    const dialog = await screen.findByRole("dialog", { name: "Importar produtos da nota" });
    await user.click(await within(dialog).findByRole("button", { name: "Importar produtos" }));
    expect(await within(dialog).findByText(/Produtos importados: 1 criado e 1 vinculado/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Fechar" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: `Importar produtos — ${MOINHO}` })).toBeNull());
    const row = document.querySelector<HTMLElement>(`[data-received-id="${NOTE_1}"]`)!;
    expect(within(row).getByText("Produtos importados")).toBeInTheDocument();
    // A outra nota continua com o botão.
    expect(screen.getByRole("button", { name: `Importar produtos — ${ATACADO}` })).toBeInTheDocument();
  });
  it("nota de homologação não oferece lançar conta a pagar (o ambiente vem na própria lista)", async () => {
    fake.notes = [
      makeReceived({ id: NOTE_1, issuerName: MOINHO, environment: "homologacao" }),
      makeReceived({ id: NOTE_2, issuerName: ATACADO, environment: "simulacao" }),
    ];
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: `Lançar conta a pagar — ${MOINHO}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Lançar conta a pagar — ${ATACADO}` })).toBeInTheDocument();
  });
  it("FIX-O10 (e): nota de homologação não oferece importar produtos e mostra o ambiente na própria lista", async () => {
    fake.notes = [
      makeReceived({ id: NOTE_1, issuerName: MOINHO, environment: "homologacao" }),
      makeReceived({ id: NOTE_2, issuerName: ATACADO, environment: "simulacao" }),
    ];
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: `Importar produtos — ${MOINHO}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Importar produtos — ${ATACADO}` })).toBeInTheDocument();
  });
  it("nota que já tem conta a pagar chega da lista sem o botão e com o link", async () => {
    fake.notes = [makeReceived({ id: NOTE_1, issuerName: MOINHO, payableDocumentId: PAYABLE_DOC })];
    renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    expect(screen.queryByRole("button", { name: /^Lançar conta a pagar/u })).toBeNull();
    expect(screen.getByRole("link", { name: `Ver conta a pagar — ${MOINHO}` })).toBeInTheDocument();
  });

  it("'Buscar agora' consulta cada estabelecimento ativo, mostra o resultado e atualiza a lista", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await button("Buscar agora"));
    expect(await screen.findByText(/Busca concluída: 2 notas novas/u)).toBeInTheDocument();
    const calls = mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/received/capture");
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toEqual({ establishmentId: "11111111-0000-4000-8000-000000000001" });
    await waitFor(() => expect(receivedGets().length).toBeGreaterThan(1));
  });

  it("comprador (sem as configurações fiscais) faz a 1ª busca: os estabelecimentos vêm da captura, não da configuração (FIX-O13)", async () => {
    fake.notes = [];
    const user = userEvent.setup();
    renderList({ deny: ["fiscal_setup"] });
    expect(await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" })).toBeInTheDocument();
    const search = screen.getAllByRole("button", { name: "Buscar agora" })[0]!;
    await waitFor(() => expect(search).toBeEnabled());
    await user.click(search);
    expect(await screen.findByText(/Busca concluída: 2 notas novas/u)).toBeInTheDocument();
    const calls = mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/received/capture");
    expect(calls.map((call) => call[1])).toEqual([{ establishmentId: "11111111-0000-4000-8000-000000000001" }]);
    // Nada das configurações fiscais é pedido.
    expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/establishments")).toBe(false);
  });

  it("só ver, sem notas: diz quem pode buscar as notas (FIX-O13)", async () => {
    fake.notes = [];
    renderList({ denyActions: [["fiscal_received", "edit"], ["fiscal_received", "create"]] });
    expect(await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" })).toBeInTheDocument();
    expect(screen.getByText(/Quem manifesta as notas recebidas \(como o comprador, o financeiro ou o contador\) busca as notas novas em "Buscar agora"/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Buscar agora" })).toBeNull();
  });

  it("'Buscar agora' com clique duplo manda um pedido só", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const base = receivedRoutes(fake);
    routeApi(mockedApi, { ...base, post: async (path, body) => { await gate; return base.post!(path, body); } });
    renderList();
    await user.dblClick(await button("Buscar agora"));
    release?.();
    await screen.findByText(/Busca concluída/u);
    expect(mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/received/capture")).toHaveLength(1);
  });

  it("quando a fonte pede para esperar (429), a mensagem do servidor aparece e nada quebra", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/fiscal/v2/received/capture", () => {
      throw apiError(429, "FISCAL_RECEIVED_TOO_SOON", "A última consulta não trouxe documento novo; a próxima consulta só depois do intervalo mínimo. Tente de novo mais tarde.");
    });
    renderList();
    await user.click(await button("Buscar agora"));
    expect(await screen.findByRole("alert")).toHaveTextContent("só depois do intervalo mínimo");
    expect(screen.getByRole("button", { name: "Buscar agora" })).toBeEnabled();
  });

  it("em 390 px a tabela vira cartões, sem rolagem lateral, com as mesmas ações", async () => {
    setViewport(390);
    renderList();
    const list = await screen.findByRole("list", { name: "Notas recebidas" });
    expect(screen.queryByRole("table")).toBeNull();
    const card = within(list).getByRole("article", { name: `Nota de ${MOINHO}` });
    expect(within(card).getByText("R$ 1.250,50")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: `Ciência — ${MOINHO}` })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: `Baixar XML — ${MOINHO}` })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade na tabela, nos cartões e nos estados", async () => {
    const wide = renderList();
    await screen.findByRole("table", { name: "Notas recebidas" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();

    setViewport(390);
    const narrow = renderList();
    await screen.findByRole("list", { name: "Notas recebidas" });
    await expectNoAxeViolations(narrow.container);
    narrow.unmount();

    fake.notes = [];
    const empty = renderList();
    await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" });
    await expectNoAxeViolations(empty.container);
  });
});
