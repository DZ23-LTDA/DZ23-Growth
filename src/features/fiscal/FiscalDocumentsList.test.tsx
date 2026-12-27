import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { FiscalDocumentsList } from "./FiscalDocumentsList";
import { triggerDownload } from "./download";
import { ESTAB_FILIAL, ESTAB_MATRIZ, PESSOA_MARIA, PESSOA_PADARIA, apiError, fiscalRoutes, makeDoc, makeModels, newFake, renderFiscal, type FakeFiscal } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("./download", () => ({ triggerDownload: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeFiscal;

const AUTORIZADA = makeDoc({ number: "101", series: "1", recipientPartyId: PESSOA_PADARIA, totals: { documentCents: 15000, withheldCents: 0, expectedNetCents: 15000 }, accessKey: "35261212345678000195550010000001011000001015" });
const PROCESSANDO = makeDoc({ number: null, series: null, status: "processando", authorizedAt: null, protocol: null, recipientPartyId: null, totals: { documentCents: 2990, withheldCents: 0, expectedNetCents: 2990 } });
const REJEITADA = makeDoc({
  number: null, series: null, status: "rejeitada", authorizedAt: null, protocol: null, recipientPartyId: PESSOA_MARIA,
  totals: { documentCents: 45000, withheldCents: 0, expectedNetCents: 45000 },
  rejection: { code: "778", message: "Rejeição 778: informado NCM inexistente na tabela oficial para o item 1." },
});
const CANCELADA = makeDoc({ number: "99", status: "cancelada", totals: { documentCents: 8000, withheldCents: 0, expectedNetCents: 8000 } });
const INCERTA = makeDoc({ number: "103", status: "situacao_incerta" });
const CONTINGENCIA = makeDoc({ number: "104", status: "em_contingencia" });
const CANCELANDO = makeDoc({ number: "105", status: "cancelamento_pendente" });

function listCalls() {
  return server.calls.filter((call) => call.path === "/api/fiscal/v2/documents");
}

function renderList(props: Partial<Parameters<typeof FiscalDocumentsList>[0]> = {}, access: FakeAccessOptions = {}, url = "/dashboard/fiscal") {
  mocks.access.options = access;
  return renderFiscal(<FiscalDocumentsList {...props} />, url);
}

describe("FiscalDocumentsList — notas emitidas com estado claro (F4-I1)", () => {
  beforeEach(() => {
    server = newFake({ documents: [AUTORIZADA, PROCESSANDO, REJEITADA, CANCELADA] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    vi.mocked(triggerDownload).mockReset();
    routeApi(mockedApi, fiscalRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra os quatro totalizadores com os números do servidor", async () => {
    // O servidor conta tudo o que bate com o período, não só a página: os números não saem das linhas mostradas.
    server.counters = { pendentes: 7, autorizadas: 120, canceladas: 3, rejeitadas: 2, amountsCents: null, reformTaxesCents: null };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const totals = screen.getByRole("group", { name: "Totais do período" });
    const read = (label: string) => within(totals).getByText(label).closest("dl")!.textContent;
    expect(read("Pendentes")).toContain("7");
    expect(read("Autorizadas")).toContain("120");
    expect(read("Canceladas")).toContain("3");
    expect(read("Rejeitadas")).toContain("2");
    // Sem filtro de situação, o total do período é o `total` do servidor (4 notas na lista falsa), não a soma das páginas.
    expect(read("Total do período")).toContain("4");
  });

  it("totalizadores com valor e quantidade: os valores são os do servidor, em reais, nunca a soma das linhas", async () => {
    server.counters = {
      pendentes: 7, autorizadas: 120, canceladas: 3, rejeitadas: 2,
      amountsCents: { pendentes: 123_456, autorizadas: 98_765_432, canceladas: 800, rejeitadas: 45_000, total: 98_934_688 },
      reformTaxesCents: null,
    };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const totals = screen.getByRole("group", { name: "Totais do período" });
    const read = (label: string) => within(totals).getByText(label).closest("dl")!.textContent ?? "";
    expect(read("Pendentes")).toContain("R$ 1.234,56");
    expect(read("Pendentes")).toContain("7");
    expect(read("Autorizadas")).toContain("R$ 987.654,32");
    expect(read("Canceladas")).toContain("R$ 8,00");
    expect(read("Rejeitadas")).toContain("R$ 450,00");
    expect(read("Total do período")).toContain("R$ 989.346,88");
  });

  it("servidor sem os valores: só a quantidade (nada é somado na tela)", async () => {
    server.counters = { pendentes: 1, autorizadas: 1, canceladas: 1, rejeitadas: 1, amountsCents: null, reformTaxesCents: null };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const totals = screen.getByRole("group", { name: "Totais do período" });
    expect(within(totals).queryByText(/R\$/u)).toBeNull();
  });

  it("FIX-CODEX-O6 D2: totais de UM ambiente só — diz qual e avisa que os outros ficaram fora; o total é o do ambiente", async () => {
    server.counters = {
      pendentes: 0, autorizadas: 2, canceladas: 0, rejeitadas: 0,
      amountsCents: { pendentes: 0, autorizadas: 5_000, canceladas: 0, rejeitadas: 0, total: 5_000 },
      reformTaxesCents: null, environment: "producao", otherEnvironments: ["homologacao", "simulacao"],
    };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const totals = screen.getByRole("group", { name: "Totais do período" });
    expect(within(totals).getByText("Totais de produção")).toBeInTheDocument();
    expect(within(totals).getByText("Notas de homologação e simulação não entram nestes totais.")).toBeInTheDocument();
    // A lista falsa tem 4 notas, mas o total do período é o do ambiente somado (2), nunca a mistura.
    expect(within(totals).getByText("Total do período").closest("dl")!.textContent).toContain("2");
  });

  it("FIX-CODEX-O6 D2: só simulação: o título diz que os totais não têm valor fiscal", async () => {
    server.counters = { pendentes: 0, autorizadas: 1, canceladas: 0, rejeitadas: 0, amountsCents: null, reformTaxesCents: null, environment: "simulacao", otherEnvironments: [] };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const totals = screen.getByRole("group", { name: "Totais do período" });
    expect(within(totals).getByText("Totais da simulação — sem valor fiscal")).toBeInTheDocument();
    expect(within(totals).queryByText(/não entram nestes totais/u)).toBeNull();
  });

  it("com filtro de situação, o total do período continua sendo o do período inteiro", async () => {
    const user = userEvent.setup();
    server.counters = { pendentes: 1, autorizadas: 10, canceladas: 2, rejeitadas: 3, amountsCents: null, reformTaxesCents: null };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await user.selectOptions(screen.getByLabelText("Situação"), "autorizada");
    await waitFor(() => expect(listCalls().at(-1)!.query).toMatchObject({ status: "autorizada" }));
    const totals = screen.getByRole("group", { name: "Totais do período" });
    expect(within(totals).getByText("Total do período").closest("dl")!.textContent).toContain("16");
  });

  it("estado com cor e texto: cada situação aparece com o rótulo do plano", async () => {
    server.documents = [AUTORIZADA, PROCESSANDO, REJEITADA, CANCELADA, INCERTA, CONTINGENCIA, CANCELANDO];
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const table = screen.getByTestId("fiscal-desktop-table");
    for (const label of ["Autorizada", "Processando…", "Rejeitada — veja o motivo", "Cancelada", "Situação incerta — consultando", "Em contingência", "Cancelamento em andamento"]) {
      expect(within(table).getByText(label)).toBeInTheDocument();
    }
  });

  it("colunas Série-Nº, Emissão, Cliente, Tipo, Situação e Valor com o que o servidor mandou", async () => {
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const table = screen.getByTestId("fiscal-desktop-table");
    for (const column of ["Série-Nº", "Emissão", "Cliente", "Tipo", "Situação", "Valor"]) {
      expect(within(table).getByRole("columnheader", { name: column })).toBeInTheDocument();
    }
    const row = within(table).getByRole("link", { name: "Abrir a nota 1-101" }).closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("09/12/2026");
    expect(row).toHaveTextContent("Padaria Sol");
    expect(row).toHaveTextContent("NF-e");
    expect(row).toHaveTextContent("R$ 150,00");
    // Sem número ainda: diz que aguarda; sem cliente: consumidor não identificado.
    expect(within(table).getAllByText("Aguardando número")).toHaveLength(2);
    expect(within(table).getByText("Consumidor não identificado")).toBeInTheDocument();
  });

  it("selo de simulação em toda nota de simulação (e de homologação); produção não tem selo", async () => {
    server.documents = [
      makeDoc({ number: "1", environment: "simulacao", legallyValid: false }),
      makeDoc({ number: "2", environment: "simulacao", legallyValid: false, status: "processando" }),
      makeDoc({ number: "3", environment: "homologacao", legallyValid: false }),
      makeDoc({ number: "4", environment: "producao" }),
    ];
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-4" });
    const table = screen.getByTestId("fiscal-desktop-table");
    const rowOf = (name: string) => within(table).getByRole("link", { name }).closest("tr") as HTMLElement;
    expect(within(rowOf("Abrir a nota 1-1")).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
    expect(within(rowOf("Abrir a nota 1-2")).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
    expect(within(rowOf("Abrir a nota 1-3")).getByText("Homologação — sem valor fiscal")).toBeInTheDocument();
    expect(within(rowOf("Abrir a nota 1-4")).queryByText(/sem valor fiscal/u)).toBeNull();
    expect(within(table).getAllByText("Simulação — sem valor fiscal")).toHaveLength(2);
  });

  it("rejeitada mostra motivo e Corrigir e reenviar", async () => {
    renderList();
    await screen.findByText("Maria Souza");
    const table = screen.getByTestId("fiscal-desktop-table");
    const row = within(table).getByText("Maria Souza").closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("Rejeitada — veja o motivo");
    expect(row).toHaveTextContent("informado NCM inexistente");
    const link = within(row).getByRole("link", { name: /Corrigir e reenviar/u });
    expect(link).toHaveAttribute("href", `/dashboard/fiscal/${REJEITADA.id}`);
    // Só a nota rejeitada oferece a correção.
    expect(within(table).getAllByRole("link", { name: /Corrigir e reenviar/u })).toHaveLength(1);
  });

  it("quem não pode emitir vê o motivo da rejeição, mas não o Corrigir e reenviar", async () => {
    renderList({}, { denyActions: [["fiscal", "create"]] });
    await screen.findByText("Maria Souza");
    const row = within(screen.getByTestId("fiscal-desktop-table")).getByText("Maria Souza").closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("informado NCM inexistente");
    expect(within(row).queryByRole("link", { name: /Corrigir e reenviar/u })).toBeNull();
  });

  it("filtros mandam período, situação, estabelecimento, cliente e busca ao servidor", async () => {
    const user = userEvent.setup();
    server.establishments = [
      { id: ESTAB_MATRIZ, name: "Matriz", isHeadOffice: true, active: true, missingFiscalData: [] },
      { id: ESTAB_FILIAL, name: "Filial Norte", isHeadOffice: false, active: true, missingFiscalData: [] },
    ];
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(listCalls()[0]!.query).toMatchObject({ limit: 50, offset: 0 });

    await user.type(screen.getByLabelText("Emissão de"), "2026-12-01");
    await user.type(screen.getByLabelText("Emissão até"), "2026-12-31");
    await user.selectOptions(screen.getByLabelText("Situação"), "rejeitada");
    await user.type(screen.getByLabelText("Buscar"), "101");
    await user.click(screen.getByRole("button", { name: "Mais filtros" }));
    await user.selectOptions(await screen.findByLabelText("Estabelecimento"), ESTAB_FILIAL);
    await user.type(screen.getByLabelText("Cliente"), "Maria");
    await user.click(await screen.findByRole("button", { name: /Maria Souza/u }));

    await waitFor(() => expect(listCalls().at(-1)!.query).toMatchObject({
      from: "2026-12-01", to: "2026-12-31", status: "rejeitada", search: "101", establishmentId: ESTAB_FILIAL, recipientPartyId: PESSOA_MARIA,
    }));
  });

  it("a aba manda o modelo ao servidor", async () => {
    renderList({ type: "nfce" });
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
    expect(listCalls()[0]!.query).toMatchObject({ type: "nfce" });
  });

  it("390 px vira cartões sem rolagem horizontal", async () => {
    setViewport(390);
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(screen.queryByTestId("fiscal-desktop-table")).toBeNull();
    expect(document.querySelector("table")).toBeNull();
    const mobile = screen.getByTestId("fiscal-mobile-list");
    expect(mobile.className).not.toMatch(/overflow-x/u);
    const card = within(mobile).getByRole("link", { name: "Abrir a nota 1-101" }).closest("article") as HTMLElement;
    expect(card).toHaveTextContent("Padaria Sol");
    expect(card).toHaveTextContent("NF-e");
    expect(card).toHaveTextContent("09/12/2026");
    expect(card).toHaveTextContent("R$ 150,00");
    expect(card).toHaveTextContent("Autorizada");
    const rejected = within(mobile).getByText("Maria Souza").closest("article") as HTMLElement;
    expect(rejected).toHaveTextContent("Rejeitada — veja o motivo");
    expect(within(rejected).getByRole("link", { name: /Corrigir e reenviar/u })).toBeInTheDocument();
    await user.click(within(card).getByRole("checkbox", { name: "Selecionar a nota 1-101" }));
    expect(screen.getByRole("region", { name: "Ações em lote" })).toHaveTextContent("1 nota selecionada");
  });

  it("estado de carregando enquanto o servidor não responde", async () => {
    let release: (value: unknown) => void = () => undefined;
    server.overrides.set("GET /api/fiscal/v2/documents", () => new Promise((resolve) => { release = resolve; }));
    renderList();
    expect(await screen.findByText("Carregando as notas fiscais…")).toBeInTheDocument();
    release({ success: true, data: { items: [], total: 0, counters: { pendentes: 0, autorizadas: 0, canceladas: 0, rejeitadas: 0 } } });
    await screen.findByText("Nenhuma nota fiscal emitida ainda");
  });

  it("vazio: 'Emita a primeira nota a partir de uma venda' e o que falta configurar", async () => {
    server.documents = [];
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "desligado", simulated: false } });
    server.certificates.set(ESTAB_MATRIZ, { establishmentId: ESTAB_MATRIZ, certificate: null, expired: false });
    server.regimeVersions.set(ESTAB_MATRIZ, 0);
    server.establishments = [{ id: ESTAB_MATRIZ, name: "Matriz", isHeadOffice: true, active: true, missingFiscalData: ["stateRegistration"] }];
    renderList();
    expect(await screen.findByText("Nenhuma nota fiscal emitida ainda")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Emita a primeira nota a partir de uma venda" })).toHaveAttribute("href", "/dashboard/vendas");
    expect(await screen.findByRole("region", { name: "Falta configurar a emissão" })).toBeInTheDocument();
    for (const text of ["O emissor de notas está desligado neste sistema. Fale com o suporte do DZ23.", "Complete os dados fiscais de Matriz.", "Envie o certificado digital A1 de Matriz.", "Informe o regime tributário de Matriz."]) {
      expect(await screen.findByText(text)).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: "Configure a emissão" })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal");
    // Cada pendência leva à seção certa das Configurações fiscais, já no estabelecimento certo.
    expect(screen.getByRole("link", { name: "O emissor de notas está desligado neste sistema. Fale com o suporte do DZ23." })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal#emissor");
    expect(screen.getByRole("link", { name: "Complete os dados fiscais de Matriz." })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#estabelecimentos`);
    expect(screen.getByRole("link", { name: "Envie o certificado digital A1 de Matriz." })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#certificado`);
    expect(screen.getByRole("link", { name: "Informe o regime tributário de Matriz." })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#regime`);
  });

  it("quem não vê a configuração fiscal lê a pendência sem link (não cairia numa tela sem permissão)", async () => {
    server.documents = [];
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "desligado", simulated: false } });
    renderList({}, { denyActions: [["fiscal_setup", "view"]] });
    expect(await screen.findByText("O emissor de notas está desligado neste sistema. Fale com o suporte do DZ23.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "O emissor de notas está desligado neste sistema. Fale com o suporte do DZ23." })).toBeNull();
  });

  it("empresa que emite só pela Focus NFe não lê pendência do emissor do DZ23", async () => {
    server.documents = [];
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "desligado", simulated: false } });
    server.overrides.set(`GET /api/fiscal/profile/${ESTAB_MATRIZ}/regime`, () => ({ success: true,
      // Como no servidor: o perfil só vem quando a tela diz o dia.
      data: { profile: (server.calls.at(-1)?.query as { on?: string } | undefined)?.on ? { fiscalProviderOverride: "focus_nfe", fiscalProviderModels: null } : null, versions: [{}] } }));
    renderList();
    expect(await screen.findByText("Nenhuma nota fiscal emitida ainda")).toBeInTheDocument();
    await waitFor(() => expect(server.calls.some((call) => call.path.startsWith("/api/fiscal/profile/"))).toBe(true));
    await waitFor(() => expect(screen.queryByText(/O emissor de notas está desligado/u)).toBeNull());
    expect(screen.queryByText("Falta configurar a emissão")).toBeNull();
  });

  it("vazio com tudo configurado não inventa pendência", async () => {
    server.documents = [];
    renderList();
    expect(await screen.findByText("Nenhuma nota fiscal emitida ainda")).toBeInTheDocument();
    await waitFor(() => expect(server.calls.some((call) => call.path.startsWith("/api/fiscal/profile/"))).toBe(true));
    expect(screen.queryByText("Falta configurar a emissão")).toBeNull();
  });

  it("vazio sem permissão de emitir não oferece Emitir", async () => {
    server.documents = [];
    renderList({}, { denyActions: [["fiscal", "create"]] });
    expect(await screen.findByText("Nenhuma nota fiscal emitida ainda")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /emita a primeira nota/iu })).toBeNull();
    expect(screen.queryByRole("link", { name: /emitir/iu })).toBeNull();
  });

  it("com filtros e sem resultado: 'Limpar filtros'", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await user.type(screen.getByLabelText("Buscar"), "nao-existe");
    expect(await screen.findByText("Nenhuma nota com estes filtros")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Limpar filtros" }));
    expect(await screen.findByRole("link", { name: "Abrir a nota 1-101" })).toBeInTheDocument();
  });

  it("erro do servidor: mensagem e 'Tentar de novo' que pede de novo", async () => {
    const user = userEvent.setup();
    let fail = true;
    server.overrides.set("GET /api/fiscal/v2/documents", () => {
      if (fail) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [], total: 0, counters: { pendentes: 0, autorizadas: 0, canceladas: 0, rejeitadas: 0 } } };
    });
    renderList();
    expect(await screen.findByText("Não foi possível carregar as notas fiscais")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Nenhuma nota fiscal emitida ainda")).toBeInTheDocument();
  });

  it("sem permissão (403): aviso de acesso, sem lista", async () => {
    server.overrides.set("GET /api/fiscal/v2/documents", () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    renderList();
    expect(await screen.findByText(/peça acesso a quem administra a empresa/iu)).toBeInTheDocument();
    expect(screen.queryByTestId("fiscal-desktop-table")).toBeNull();
  });

  it("quem não vê clientes não pede a lista de clientes nem busca por cliente (F1-FIX9)", async () => {
    renderList({}, { deny: ["customers"] });
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(server.calls.some((call) => call.path === "/api/parties")).toBe(false);
    expect(screen.getAllByText("Cliente cadastrado").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Mais filtros" })).toBeNull();
  });

  it("quem não vê a configuração fiscal não pede estabelecimentos", async () => {
    renderList({}, { deny: ["fiscal_setup"] });
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(server.calls.some((call) => call.path === "/api/establishments")).toBe(false);
  });

  it("baixar a seleção pede UM arquivo .zip ao servidor com os ids escolhidos e abre o link curto", async () => {
    const user = userEvent.setup();
    server.selection = { url: "https://api.dz23.test/api/public/fiscal/selection?t=assinado", expiresInSeconds: 300, documents: 3, files: 3, missing: [PROCESSANDO.id] };
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const table = screen.getByTestId("fiscal-desktop-table");
    await user.click(within(table).getByRole("checkbox", { name: "Selecionar a nota 1-101" }));
    await user.click(within(table).getByRole("checkbox", { name: "Selecionar a nota 1-99" }));
    await user.click(within(within(table).getByText("Consumidor não identificado").closest("tr") as HTMLElement).getByRole("checkbox"));
    const bulk = screen.getByRole("region", { name: "Ações em lote" });
    expect(bulk).toHaveTextContent("3 notas selecionadas");
    await user.click(within(bulk).getByRole("button", { name: "Baixar XML e PDF (.zip)" }));
    await waitFor(() => expect(triggerDownload).toHaveBeenCalledWith("https://api.dz23.test/api/public/fiscal/selection?t=assinado", "notas-fiscais-selecao.zip"));
    expect(server.posts).toEqual([{ path: "/api/fiscal/v2/documents/download-selection", body: { documentIds: [AUTORIZADA.id, CANCELADA.id, PROCESSANDO.id] } }]);
    expect(await screen.findByText(/Arquivo \.zip com 3 arquivos de 3 notas enviado para download\. 1 nota ainda sem arquivo guardado\./u)).toBeInTheDocument();
    // Nada de pedir arquivo nota a nota.
    expect(server.calls.some((call) => call.path.endsWith("/files"))).toBe(false);
  });

  it("a página inteira (50 notas) cabe num arquivo só: o botão fica ligado e não há aviso de limite", async () => {
    const user = userEvent.setup();
    server.documents = Array.from({ length: 51 }, (_, index) => makeDoc({ number: String(index + 1) }));
    server.counters = null;
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-1" });
    await user.click(screen.getByRole("checkbox", { name: "Selecionar todas as notas desta página" }));
    expect(screen.getByRole("button", { name: "Baixar XML e PDF (.zip)" })).toBeEnabled();
    expect(screen.queryByText(/Escolha até 50 notas por vez/u)).toBeNull();
  });

  it("recusa do servidor ao montar o arquivo aparece com a mensagem dele e nada é baixado", async () => {
    const user = userEvent.setup();
    server.overrides.set("POST /api/fiscal/v2/documents/download-selection", () => { throw apiError(409, "FISCAL_SELECTION_EMPTY", "Nenhuma nota da seleção tem XML ou PDF guardado ainda."); });
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await user.click(within(screen.getByTestId("fiscal-desktop-table")).getByRole("checkbox", { name: "Selecionar a nota 1-101" }));
    await user.click(screen.getByRole("button", { name: "Baixar XML e PDF (.zip)" }));
    expect(await screen.findByText("Nenhuma nota da seleção tem XML ou PDF guardado ainda.")).toBeInTheDocument();
    expect(triggerDownload).not.toHaveBeenCalled();
  });
  it("selecionar todas e limpar a seleção", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await user.click(screen.getByRole("checkbox", { name: "Selecionar todas as notas desta página" }));
    expect(screen.getByRole("region", { name: "Ações em lote" })).toHaveTextContent("4 notas selecionadas");
    await user.click(screen.getByRole("button", { name: "Limpar seleção" }));
    expect(screen.queryByRole("region", { name: "Ações em lote" })).toBeNull();
  });

  it("paginação: mais de 50 notas pedem a próxima página com o deslocamento", async () => {
    const user = userEvent.setup();
    server.documents = Array.from({ length: 60 }, (_, index) => makeDoc({ number: String(index + 1) }));
    renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-1" });
    expect(screen.getByText("Página 1 de 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Próxima" }));
    await waitFor(() => expect(listCalls().at(-1)!.query).toMatchObject({ offset: 50 }));
    expect(await screen.findByText("Página 2 de 2")).toBeInTheDocument();
  });

  it("?registro=<id> destaca a nota achada na busca (F1-G3)", async () => {
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    renderList({}, {}, `/dashboard/fiscal?registro=${CANCELADA.id}`);
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    const table = screen.getByTestId("fiscal-desktop-table");
    await waitFor(() => {
      const highlighted = within(table).getAllByRole("row").filter((row) => row.getAttribute("aria-current") === "true");
      expect(highlighted).toHaveLength(1);
      expect(highlighted[0]).toHaveTextContent("1-99");
    });
  });

  it("sem violações de acessibilidade (lista, cartões e estados)", async () => {
    const { container, client } = renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    // Toda consulta da tela termina antes do axe: uma que chegasse durante a análise geraria aviso de act (CI F5-O6).
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await expectNoAxeViolations(container);
  });

  it("sem violações de acessibilidade em 390 px", async () => {
    setViewport(390);
    const { container, client } = renderList();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    // Toda consulta da tela termina antes do axe: uma que chegasse durante a análise geraria aviso de act (CI F5-O6).
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await expectNoAxeViolations(container);
  });

  it("sem violações de acessibilidade no vazio e no erro", async () => {
    server.documents = [];
    const { container, client } = renderList();
    await screen.findByText("Nenhuma nota fiscal emitida ainda");
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await expectNoAxeViolations(container);
  });
});
