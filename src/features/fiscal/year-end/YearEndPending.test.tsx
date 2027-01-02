import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { FiscalPage } from "@/pages/FiscalPage";
import type { FakeAccessOptions } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";

import { apiError, fiscalRoutes, makeYearEnd, makeYearEndSale, newFake, renderFiscal, type FakeFiscal } from "../test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

/** R27-AVISO (R-27-33): a faixa em Notas fiscais e a lista das vendas de antes da virada ainda sem nota. Dados SINTETICOS. */
const mocked = apiMock(api);
const PATH = "/api/fiscal/v2/alerts/year-end-pending";
const OPEN = "/dashboard/fiscal?pendencia=vendas-sem-nota";
const SALES = [
  makeYearEndSale(41, { missingCents: 123_456, totalCents: 200_000, missing: ["servico"] }),
  makeYearEndSale(42, { situation: "rejeitada", partyName: null, origin: "pdv" }),
  makeYearEndSale(43, { situation: "em_processamento" }),
  makeYearEndSale(44, { situation: "sem_configuracao", factDate: "2026-02-03" }),
];
let server: FakeFiscal;

function serve(partial: Partial<FakeFiscal> = {}) {
  server = newFake({ yearEnd: makeYearEnd({ sales: SALES }), ...partial });
  routeApi(mocked, fiscalRoutes(server));
}
const strip = () => screen.findByRole("region", { name: "Vendas sem nota antes da virada" });
const calls = () => server.calls.filter((call) => call.path === PATH);

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
});

describe("faixa das vendas sem nota", () => {
  it("antes da virada: quantidade, valor, prazo e o que está em processamento à parte", async () => {
    serve();
    renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    const region = await strip();
    expect(region).toHaveTextContent("2 vendas de 2026 ainda sem nota");
    expect(region.textContent).toMatch(/R\$\s1\.334,56/u);
    expect(region).toHaveTextContent("Emita até 31/12/2026");
    expect(region).toHaveTextContent("Outra venda está com a nota em processamento");
    expect(within(region).getByRole("button", { name: "Ver as vendas sem nota" })).toHaveAttribute("aria-expanded", "false");
  });

  it("depois da virada: diz que está travada e manda falar com o contador, sem prometer solução", async () => {
    serve({ yearEnd: makeYearEnd({ sales: SALES, phase: "travada", today: "2027-01-01" }) });
    renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    const region = await strip();
    expect(region).toHaveTextContent("2 vendas de 2026 ficaram sem nota");
    expect(region).toHaveTextContent("está travada: a nota de venda de 2026 não está liberada");
    expect(region).toHaveTextContent("contador");
    expect(region).not.toHaveTextContent(/Emita|em breve|vamos resolver/u);
  });

  it("sem pendência a faixa não aparece; quem não vê notas emitidas não gera o pedido", async () => {
    serve({ yearEnd: null });
    const first = renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    await waitFor(() => expect(calls().length).toBeGreaterThan(0));
    await screen.findByRole("tab", { name: "Todas" });
    expect(screen.queryByRole("region", { name: "Vendas sem nota antes da virada" })).toBeNull();
    first.unmount();
    accessState.options = { deny: ["fiscal"] };
    serve();
    renderFiscal(<FiscalPage />, OPEN);
    await screen.findByRole("tab", { name: "Recebidas" });
    expect(calls()).toHaveLength(0);
  });

  it("falha ao conferir: diz que não conseguiu e deixa tentar de novo", async () => {
    const user = userEvent.setup();
    serve();
    server.overrides.set(`GET ${PATH}`, () => { throw apiError(500, "INTERNAL", "x"); });
    renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    expect(await screen.findByText("Não foi possível conferir as vendas sem nota.")).toBeInTheDocument();
    server.overrides.clear();
    await user.click(screen.getByRole("button", { name: "Conferir de novo" }));
    expect(await strip()).toHaveTextContent("2 vendas de 2026 ainda sem nota");
  });
});

describe("lista das vendas sem nota", () => {
  it("abre e fecha pelo teclado; a lista mostra venda, data, cliente, o que falta, a situação e o valor", async () => {
    const user = userEvent.setup();
    serve();
    renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    const open = within(await strip()).getByRole("button", { name: "Ver as vendas sem nota" });
    open.focus();
    await user.keyboard("{Enter}");
    const table = await screen.findByRole("table", { name: "Vendas sem nota" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/41.*10\/12\/2026.*Maria SINTETICA.*Serviços.*Sem nota/u);
    expect(rows[0]!.textContent).toMatch(/R\$\s1\.234,56/u);
    expect(rows[1]).toHaveTextContent(/Caixa.*Cliente sem nome.*Nota rejeitada/u);
    expect(within(rows[0]!).getByRole("link", { name: "Abrir a venda 41" })).toHaveAttribute("href", "/dashboard/vendas?documento=55555555-0000-4000-8000-000000000041");
    expect(screen.queryByRole("tab", { name: "Todas" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Voltar para as notas" }));
    expect(await screen.findByRole("tab", { name: "Todas" })).toBeInTheDocument();
  });

  it("o link do sino abre direto na lista; o filtro de situação pede ao servidor", async () => {
    const user = userEvent.setup();
    serve();
    renderFiscal(<FiscalPage />, OPEN);
    await screen.findByRole("table", { name: "Vendas sem nota" });
    await user.selectOptions(screen.getByLabelText("Situação"), "em_processamento");
    await waitFor(() => expect(calls().at(-1)!.query).toMatchObject({ situation: "em_processamento", limit: 50, offset: 0 }));
    expect(await screen.findByText("43")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Situação"), "nota_de_teste");
    expect(await screen.findByRole("heading", { name: "Nenhuma venda nesta situação" })).toBeInTheDocument();
  });

  it("cupom recusado por atraso: a venda diz o motivo e leva à orientação na nota", async () => {
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(41, { situation: "rejeitada", lateReceiptNoteId: "66666666-0000-4000-8000-000000000001" })], phase: "travada", today: "2027-01-02" }) });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText(/chegou atrasado à SEFAZ.*sem autorização.*contador/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver o que fazer com o cupom da venda 41" })).toHaveAttribute("href", "/dashboard/fiscal/66666666-0000-4000-8000-000000000001");
  });

  it("depois da virada a lista não manda emitir: diz que está travada e para falar com o contador", async () => {
    serve({ yearEnd: makeYearEnd({ sales: SALES, phase: "travada", today: "2027-01-02" }) });
    renderFiscal(<FiscalPage />, OPEN);
    const table = await screen.findByRole("table", { name: "Vendas sem nota" });
    expect(within(table).getAllByText(/Não dá para emitir pelo DZ23: a nota de venda de 2026 não está liberada nesta data/u)).toHaveLength(2);
    expect(table).not.toHaveTextContent(/emita\b|reenvie/iu);
  });

  it("venda gravada só depois da virada: diz o dia do registro e manda ao contador, mesmo com a emissão liberada", async () => {
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(41), makeYearEndSale(42, { recordedLate: "2027-01-15" })], phase: "liberada", today: "2027-01-20" }) });
    renderFiscal(<FiscalPage />, OPEN);
    const rows = within(await screen.findByRole("table", { name: "Vendas sem nota" })).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Abra a venda e emita a nota.");
    expect(rows[1]).toHaveTextContent(/Não dá para emitir pelo DZ23.*só foi gravada aqui em 15\/01\/2027.*contador/u);
    expect(rows[1]).not.toHaveTextContent("Abra a venda e emita");
  });

  it("sem nada pendente, o link antigo do sino mostra o vazio e o caminho de volta", async () => {
    serve({ yearEnd: null });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByRole("heading", { name: "Nenhuma venda sem nota" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Voltar para as notas" })).toBeInTheDocument();
  });

  it("carregando, sem permissão e erro com nova tentativa", async () => {
    const user = userEvent.setup();
    serve();
    let release: (value: unknown) => void = () => undefined;
    server.overrides.set(`GET ${PATH}`, () => new Promise((resolve) => { release = resolve; }));
    const first = renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText("Carregando as vendas sem nota…")).toBeInTheDocument();
    release({ success: true, data: makeYearEnd({ sales: [] }) });
    first.unmount();
    server.overrides.set(`GET ${PATH}`, () => { throw apiError(403, "ACCESS_ACTION_DENIED", "x"); });
    const second = renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText(/O seu perfil de acesso não inclui/u)).toBeInTheDocument();
    second.unmount();
    server.overrides.set(`GET ${PATH}`, () => { throw apiError(500, "INTERNAL", "x"); });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByRole("heading", { name: "Não foi possível carregar as vendas sem nota" })).toBeInTheDocument();
    server.overrides.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("table", { name: "Vendas sem nota" })).toBeInTheDocument();
  });

  it("mais de uma página: Próxima pede o deslocamento seguinte", async () => {
    const user = userEvent.setup();
    serve({ yearEnd: makeYearEnd({ sales: Array.from({ length: 51 }, (_, index) => makeYearEndSale(index + 1)) }) });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText("Página 1 de 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Próxima" }));
    expect(await screen.findByText("Página 2 de 2")).toBeInTheDocument();
    expect(calls().at(-1)!.query).toMatchObject({ offset: 50 });
  });

  it("quem não vê vendas lê a lista sem link para a venda", async () => {
    accessState.options = { deny: ["sales"] };
    serve();
    renderFiscal(<FiscalPage />, OPEN);
    await screen.findByRole("table", { name: "Vendas sem nota" });
    expect(screen.queryByRole("link", { name: "Abrir a venda 41" })).toBeNull();
  });

  it("venda nascida de um orçamento do caixa: diz a origem e leva à própria venda para emitir", async () => {
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(43, { origin: "orcamento_do_caixa" })] }) });
    renderFiscal(<FiscalPage />, OPEN);
    const row = within(await screen.findByRole("table", { name: "Vendas sem nota" })).getAllByRole("row")[1]!;
    expect(row).toHaveTextContent(/Orçamento do caixa/u);
    expect(row).toHaveTextContent(/Abra a venda e emita a nota/u);
    expect(within(row).getByRole("link", { name: "Abrir a venda 43" })).toHaveAttribute("href", expect.stringContaining("/dashboard/vendas?documento="));
  });

  it("marcar: pede por quê e o motivo, manda ao servidor e a venda sai da lista; a venda só no caixa vai como caixa e não tem link", async () => {
    const user = userEvent.setup();
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(41), makeYearEndSale(42, { origin: "pdv", number: "do caixa às 14:32", inSales: false })] }) });
    server.overrides.set("POST /api/fiscal/v2/sale-note-marks", () => {
      server.yearEnd = makeYearEnd({ sales: [makeYearEndSale(41)] });
      return { success: true, data: { mark: {} } };
    });
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByText("A venda está no caixa e ainda não chegou em Vendas. Confira o caixa.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /do caixa/u })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Marcar que a venda do caixa às 14:32 não vai ter nota aqui" }));
    const dialog = await screen.findByRole("dialog", { name: "A venda do caixa às 14:32 não vai ter nota pelo DZ23" });
    expect(dialog).toHaveTextContent("não emite nem cancela nota");
    expect(dialog).toHaveTextContent("contador");
    await user.click(within(dialog).getByRole("button", { name: "Marcar a venda" }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Escolha por que");
    await user.selectOptions(within(dialog).getByLabelText("Por que não vai ter nota"), "outro_sistema");
    await user.type(within(dialog).getByLabelText("Número da nota (opcional)"), "4512");
    await user.type(within(dialog).getByLabelText("Motivo"), "Nota do sistema antigo");
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Marcar a venda" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.posts).toEqual([{ path: "/api/fiscal/v2/sale-note-marks", body: { source: "caixa", saleId: "55555555-0000-4000-8000-000000000042", kind: "outro_sistema", reason: "Nota do sistema antigo", documentNumber: "4512" } }]);
    await waitFor(() => expect(screen.queryByText("do caixa às 14:32")).toBeNull());
  });

  it("marcar uma venda que já tem nota no DZ23 avisa antes de fechar", async () => {
    const user = userEvent.setup();
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(41)] }) });
    server.overrides.set("POST /api/fiscal/v2/sale-note-marks", () => ({ success: true, data: { mark: { notesHere: [{ id: "n-1", type: "nfe", number: "77", status: "autorizada" }] } } }));
    renderFiscal(<FiscalPage />, OPEN);
    await user.click(await screen.findByRole("button", { name: "Marcar que a venda 41 não vai ter nota aqui" }));
    const dialog = await screen.findByRole("dialog");
    await user.selectOptions(within(dialog).getByLabelText("Por que não vai ter nota"), "outro_sistema");
    await user.type(within(dialog).getByLabelText("Motivo"), "Nota do sistema antigo");
    await user.click(within(dialog).getByRole("button", { name: "Marcar a venda" }));
    const warning = await screen.findByRole("dialog", { name: "Venda 41 marcada, mas ela já tem nota no DZ23" });
    expect(warning).toHaveTextContent(/NF-e 77.*duas notas da mesma venda.*contador/u);
    await expectNoAxeViolations(warning);
    await user.click(within(warning).getByRole("button", { name: "Entendi" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("as marcadas: quem, quando e por quê, e desfazer com motivo; a recusa do servidor aparece no diálogo", async () => {
    const user = userEvent.setup();
    const mark = { id: "m-1", kind: "dispensada" as const, reason: "Conferido com o contador", documentNumber: null, accessKey: null, createdByName: "Ana SINTETICA", createdAt: "2026-12-26T15:00:00.000Z" };
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(41, { mark, situation: "rejeitada", factDate: "2027-01-05" })] }) });
    server.overrides.set("POST /api/fiscal/v2/sale-note-marks/m-1/undo", () => { throw apiError(409, "SALE_NOTE_MARK_ALREADY_UNDONE", "Esta marcação já foi desfeita. Atualize a lista."); });
    renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    expect(await screen.findByText(/1 venda marcada sem nota pelo DZ23/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ver as vendas sem nota" }));
    await user.selectOptions(await screen.findByLabelText("Situação"), "marcada");
    const table = await screen.findByRole("table", { name: "Vendas sem nota" });
    expect(table).toHaveTextContent(/05\/01\/2027.*Dispensada de nota.*Situação da nota no DZ23: nota rejeitada.*Conferido com o contador.*Marcada por Ana SINTETICA em 26\/12\/2026/u);
    await user.click(within(table).getByRole("button", { name: "Desfazer a marcação da venda 41" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Motivo"), "Marquei errado");
    await user.click(within(dialog).getByRole("button", { name: "Desfazer a marcação" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("já foi desfeita");
    expect(server.posts.at(-1)).toEqual({ path: "/api/fiscal/v2/sale-note-marks/m-1/undo", body: { reason: "Marquei errado" } });
  });

  it("as marcadas têm filtro de data; as outras situações não mostram nem mandam as datas", async () => {
    const user = userEvent.setup();
    const mark = { id: "m-1", kind: "dispensada" as const, reason: "Conferido com o contador", documentNumber: null, accessKey: null, createdByName: "Ana SINTETICA", createdAt: "2026-12-26T15:00:00.000Z" };
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(41, { mark, factDate: "2027-01-05" }), makeYearEndSale(42, { mark, factDate: "2026-12-10" })] }) });
    const { container } = renderFiscal(<FiscalPage />, OPEN);
    expect(screen.queryByLabelText("De")).toBeNull();
    await user.selectOptions(await screen.findByLabelText("Situação"), "marcada");
    expect(await screen.findByRole("button", { name: "Desfazer a marcação da venda 42" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2027-01-01" } });
    fireEvent.change(screen.getByLabelText("Até"), { target: { value: "2027-01-31" } });
    await waitFor(() => expect(calls().at(-1)!.query).toEqual({ situation: "marcada", limit: 50, offset: 0, since: "2027-01-01", until: "2027-01-31" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Desfazer a marcação da venda 42" })).toBeNull());
    expect(screen.getByRole("button", { name: "Desfazer a marcação da venda 41" })).toBeInTheDocument();
    await expectNoAxeViolations(container);
    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2027-01-20" } });
    expect(await screen.findByText("Nenhuma venda marcada nestas datas. Mude ou limpe as datas.")).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Situação"), "pendentes");
    await waitFor(() => expect(screen.queryByLabelText("De")).toBeNull());
    expect(await screen.findByRole("heading", { name: "Nenhuma venda sem nota" })).toBeInTheDocument();
  });

  it("quem não aprova notas fiscais vê a lista sem os botões de marcar", async () => {
    accessState.options = { denyActions: [["fiscal", "approve"]] };
    serve();
    renderFiscal(<FiscalPage />, OPEN);
    await screen.findByRole("table", { name: "Vendas sem nota" });
    expect(screen.queryByRole("button", { name: /não vai ter nota aqui/u })).toBeNull();
  });

  it("resposta sem a conta das marcadas: Notas fiscais e a lista abrem, com zero marcadas", async () => {
    serve({ yearEnd: null });
    server.overrides.set(`GET ${PATH}`, () => {
      const { marked: _marked, ...older } = makeYearEnd({ sales: SALES });
      return { success: true, data: { ...older, notify: false } };
    });
    const first = renderFiscal(<FiscalPage />, "/dashboard/fiscal");
    await waitFor(() => expect(calls().length).toBeGreaterThan(0));
    expect(await screen.findByRole("heading", { level: 1 })).toBeInTheDocument();
    expect(screen.queryByText(/sem nota pelo DZ23/u)).toBeNull();
    first.unmount();
    renderFiscal(<FiscalPage />, OPEN);
    expect(await screen.findByRole("option", { name: "Nota por outro sistema ou dispensada (0)" })).toBeInTheDocument();
  });

  it("390 px: cartões no lugar da tabela, sem problema de acessibilidade", async () => {
    setViewport(390);
    serve();
    const { container } = renderFiscal(<FiscalPage />, OPEN);
    const cards = await screen.findByRole("list", { name: "Vendas sem nota" });
    expect(within(cards).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});