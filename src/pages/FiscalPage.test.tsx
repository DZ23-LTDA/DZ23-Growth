import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";
import type { EffectiveAccess } from "@/features/access/useAccess";
import { PESSOA_MARIA, apiError, fiscalRoutes, makeDoc, makeModels, newFake, renderFiscal, type FakeFiscal } from "@/features/fiscal/test-utils";
import { makeLegacyDocument } from "@/features/fiscal/legacy/legacy-test-support";
import { reformaRoutes, withReforma } from "@/features/fiscal/reforma/reforma-test-support";

import { FiscalPage } from "./FiscalPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions, effective: null as unknown } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => ({ ...fakeAccess(mocks.access.options), access: mocks.access.effective }) };
});

const mockedApi = apiMock(api);
let server: FakeFiscal;

const listCalls = () => server.calls.filter((call) => call.path === "/api/fiscal/v2/documents");
const lastQuery = () => listCalls().at(-1)!.query!;
/** Rótulos das abas de nota; "Recebidas" (I4) e "Reforma Tributária" (I6) têm teste próprio mais abaixo. */
const modelTabLabels = () => screen.getAllByRole("tab").map((tab) => tab.textContent).filter((label) => label !== "Reforma Tributária" && label !== "Recebidas");

function renderPage(access: FakeAccessOptions = {}, url = "/dashboard/fiscal", effective: unknown = null) {
  mocks.access.options = access;
  mocks.access.effective = effective;
  return renderFiscal(<FiscalPage />, url);
}

describe("Notas fiscais — página (F4-I1)", () => {
  beforeEach(() => {
    server = newFake({ documents: [makeDoc({ number: "101", recipientPartyId: PESSOA_MARIA })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, fiscalRoutes(server));
    mocks.access.options = {};
    mocks.access.effective = null;
    setViewport(1280);
  });

  it("quem vê as configurações fiscais tem o atalho Configurações fiscais no topo; quem não vê, não", async () => {
    const first = renderPage();
    expect(await screen.findByRole("link", { name: "Configurações fiscais" })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal");
    first.unmount();
    renderPage({ denyActions: [["fiscal_setup", "view"]] });
    await screen.findByRole("heading", { level: 1, name: "Notas fiscais" });
    expect(screen.queryByRole("link", { name: "Configurações fiscais" })).toBeNull();
  });

  it("a aba Recebidas (F4-I4) aparece para quem vê as notas recebidas e o link ?aba=recebidas abre nela", async () => {
    renderPage({}, "/dashboard/fiscal?aba=recebidas");
    expect(await screen.findByRole("tab", { name: "Recebidas" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" })).toBeInTheDocument();
  });

  it("o atendente (sem ver as notas recebidas) não vê a aba Recebidas, nem com o link", async () => {
    renderPage({ deny: ["fiscal_received"] }, "/dashboard/fiscal?aba=recebidas");
    expect(await screen.findByRole("tab", { name: "Produto (NF-e)" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "Recebidas" })).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/received")).toBe(false);
  });

  it("comércio abre em Produto (NF-e) e pede só as NF-e ao servidor", async () => {
    renderPage();
    expect(await screen.findByRole("tab", { name: "Produto (NF-e)" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
    expect(listCalls()[0]!.query).toMatchObject({ type: "nfe" });
    expect(modelTabLabels()).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Todas"]);
  });

  it("serviços abrem na aba NFS-e, uma só, que pede ao servidor a NFS-e municipal e a Nacional", async () => {
    server.models = makeModels("servicos");
    server.documents = [makeDoc({ number: "501", type: "nfse" }), makeDoc({ number: "502", type: "nfse_nacional" }), makeDoc({ number: "503", type: "nfe" })];
    renderPage();
    expect(await screen.findByRole("tab", { name: "Serviço (NFS-e)" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
    expect(listCalls()[0]!.query).toMatchObject({ types: "nfse,nfse_nacional" });
    expect(listCalls()[0]!.query).not.toHaveProperty("type");
    expect(screen.getAllByRole("tab")[0]).toHaveTextContent("Serviço (NFS-e)");
    expect(screen.queryByRole("tab", { name: "Serviço (NFS-e Nacional)" })).toBeNull();
    expect(await screen.findByRole("link", { name: "Abrir a nota 1-501" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir a nota 1-502" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Abrir a nota 1-503" })).toBeNull();
  });

  it("a aba Reforma Tributária aparece depois de Todas e abre o simulador (F4-I6)", async () => {
    routeApi(mockedApi, reformaRoutes(withReforma(server)));
    const user = userEvent.setup();
    renderPage();
    const reforma = await screen.findByRole("tab", { name: "Reforma Tributária" });
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Todas", "Recebidas", "Reforma Tributária"]);
    await user.click(reforma);
    expect(await screen.findByRole("heading", { name: "Simulador por item" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Conferência da apuração nota a nota" })).toBeInTheDocument();
  });

  it("sem acesso às notas fiscais, a aba Reforma Tributária não aparece", async () => {
    renderPage({ denyActions: [["fiscal", "view"]] });
    // F4-J2: sem ver as emitidas, a página fica só com as recebidas (nem "Todas").
    await screen.findByRole("tab", { name: "Recebidas" });
    expect(screen.queryByRole("tab", { name: "Reforma Tributária" })).toBeNull();
  });

  it("outra aba refaz a consulta com o modelo dela; 'Todas' não manda modelo", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await user.click(screen.getByRole("tab", { name: "Consumidor (NFC-e)" }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ type: "nfce" }));
    await user.click(screen.getByRole("tab", { name: "Todas" }));
    await waitFor(() => expect(lastQuery()).not.toHaveProperty("type"));
  });

  it("as notas do sistema anterior aparecem só em 'Todas', fechadas, e some a seção quando não há nenhuma", async () => {
    const user = userEvent.setup();
    server.legacyDocuments = [makeLegacyDocument()];
    renderPage();
    await screen.findByRole("tab", { name: "Produto (NF-e)" });
    expect(screen.queryByText(/^Notas do sistema anterior \(/u)).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Todas" }));
    const summary = await screen.findByText("Notas do sistema anterior (1)");
    expect(summary).toBeInTheDocument();
    // FIX-O10 (d): "fechadas" de verdade — o conteúdo (<details>) só abre quando a pessoa expande.
    const details = summary.closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(details!.open).toBe(false);
    await user.click(summary);
    expect(details!.open).toBe(true);
    await user.click(summary);
    expect(details!.open).toBe(false);
    await user.click(screen.getByRole("tab", { name: "Produto (NF-e)" }));
    expect(screen.queryByText(/^Notas do sistema anterior \(/u)).toBeNull();
  });

  it("sem nota do sistema anterior, a aba 'Todas' fica como sempre", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("tab", { name: "Todas" }));
    await waitFor(() => expect(server.calls.some((call) => call.path === "/api/fiscal/documents")).toBe(true));
    expect(screen.queryByText(/sistema anterior/u)).toBeNull();
  });
  it("'Mais tipos' abre os demais modelos com emissor (CT-e, MDF-e, NFCom…) e nunca os sem motor", async () => {
    const user = userEvent.setup();
    renderPage();
    const select = await screen.findByLabelText("Mais tipos");
    const options = within(select).getAllByRole("option").map((option) => option.textContent);
    expect(options).toEqual(expect.arrayContaining(["NFS-e municipal", "CT-e", "MDF-e", "NFCom", "DC-e", "NFGas"]));
    for (const forbidden of ["NF3e", "NFAg", "BP-e", "GTV-e"]) expect(options).not.toContain(forbidden);
    await user.selectOptions(select, "cte");
    await waitFor(() => expect(lastQuery()).toMatchObject({ type: "cte" }));
    expect(screen.getByLabelText("Mais tipos")).toHaveValue("cte");
    for (const tab of screen.getAllByRole("tab")) expect(tab).toHaveAttribute("aria-selected", "false");
  });

  it("transporte de carga destaca CT-e e MDF-e nas abas", async () => {
    server.models = makeModels("servicos", "transporte_carga");
    renderPage();
    // F4-M8a: as abas de transporte ganham o nome do plano (a prestação e o manifesto ficam acima das notas emitidas).
    await screen.findByRole("tab", { name: "Transporte (CT-e)" });
    expect(modelTabLabels()).toEqual(["Transporte (CT-e)", "Manifestos (MDF-e)", "Todas"]);
    await waitFor(() => expect(listCalls()[0]!.query).toMatchObject({ type: "cte" }));
  });

  it("vendedor vê só as próprias e não vê Emitir", async () => {
    const effective: EffectiveAccess = {
      profileId: "p-vendedor", profileName: "Vendedor", isOwner: false,
      grants: [{ resource: "fiscal", actions: ["view"], ownOnly: true }, { resource: "customers", actions: ["view"], ownOnly: false }],
      scopes: { bankAccountIds: "all", costCenterIds: "all" },
    };
    renderPage({ denyActions: [["fiscal", "create"]] }, "/dashboard/fiscal", effective);
    expect(await screen.findByText("Você vê só as notas das suas próprias operações.")).toBeInTheDocument();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(screen.queryByRole("link", { name: /emitir/iu })).toBeNull();
    expect(screen.queryByRole("button", { name: /emitir/iu })).toBeNull();
  });

  it("quem pode emitir vê o atalho para as vendas e nenhum aviso de 'só as suas'", async () => {
    const effective: EffectiveAccess = {
      profileId: "p-dono", profileName: "Dono", isOwner: true, grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" },
    };
    renderPage({}, "/dashboard/fiscal", effective);
    expect(await screen.findByRole("link", { name: "Emitir a partir de uma venda" })).toHaveAttribute("href", "/dashboard/vendas");
    expect(screen.queryByText(/só as notas das suas/iu)).toBeNull();
  });

  it("emissor em simulação: selo fixo no topo da página", async () => {
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "simulador", simulated: true } });
    renderPage();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(screen.getAllByText("Simulação — sem valor fiscal").length).toBeGreaterThan(0);
  });

  it("F4-J1: o selo de simulação do topo usa a cor do texto (âmbar sobre o fundo tingido dava contraste 4,19:1 no tema claro, abaixo do AA)", async () => {
    server.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "simulador", simulated: true } });
    renderPage();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    for (const seal of screen.getAllByText("Simulação — sem valor fiscal")) {
      expect(seal).toHaveClass("text-foreground");
      expect(seal).not.toHaveClass("text-warning");
    }
  });

  it("sem a resposta dos modelos: abas comuns, aviso e a lista continua funcionando", async () => {
    server.overrides.set("GET /api/fiscal/v2/models", () => { throw apiError(500, "INTERNAL", "falhou"); });
    renderPage();
    expect(await screen.findByText(/não foi possível ler os tipos de nota da empresa/iu)).toBeInTheDocument();
    expect(modelTabLabels()).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Serviço (NFS-e)", "Todas"]);
    expect(await screen.findByRole("link", { name: "Abrir a nota 1-101" })).toBeInTheDocument();
    // "Tentar de novo" lê os tipos da empresa outra vez (serviços passam a abrir na NFS-e).
    server.overrides.delete("GET /api/fiscal/v2/models");
    server.models = makeModels("servicos");
    await userEvent.setup().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("tab", { name: "Serviço (NFS-e)" })).toBeInTheDocument();
    expect(screen.queryByText(/não foi possível ler os tipos de nota da empresa/iu)).toBeNull();
  });

  it("?registro=<id> começa em Todas e destaca a nota achada na busca (F1-G3)", async () => {
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    const found = makeDoc({ number: "77", type: "nfce", recipientPartyId: null });
    server.documents = [makeDoc({ number: "101" }), found];
    renderPage({}, `/dashboard/fiscal?registro=${found.id}`);
    expect(await screen.findByRole("tab", { name: "Todas" })).toHaveAttribute("aria-selected", "true");
    const table = await screen.findByTestId("fiscal-desktop-table");
    await waitFor(() => {
      const highlighted = within(table).getAllByRole("row").filter((row) => row.getAttribute("aria-current") === "true");
      expect(highlighted).toHaveLength(1);
      expect(highlighted[0]).toHaveTextContent("1-77");
    });
    expect(listCalls()[0]!.query).not.toHaveProperty("type");
  });

  it("sem permissão para ver notas (403): a tela mostra o aviso e nada mais", async () => {
    server.overrides.set("GET /api/fiscal/v2/documents", () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    renderPage();
    expect(await screen.findByText(/peça acesso a quem administra a empresa/iu)).toBeInTheDocument();
  });

  it("390 px: abas que quebram linha, cartões e nenhuma tabela larga", async () => {
    setViewport(390);
    renderPage();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    expect(screen.queryByTestId("fiscal-desktop-table")).toBeNull();
    expect(screen.getByTestId("fiscal-mobile-list")).toBeInTheDocument();
    expect(screen.getAllByRole("tablist")[0]).toHaveClass("flex-wrap");
  });

  it("sem violações de acessibilidade (largo e 390 px)", async () => {
    const { container, unmount } = renderPage();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await expectNoAxeViolations(container);
    unmount();
    setViewport(390);
    const small = renderPage();
    await screen.findByRole("link", { name: "Abrir a nota 1-101" });
    await expectNoAxeViolations(small.container);
  });
});

describe("Notas fiscais — comprador (F4-J2)", () => {
  beforeEach(() => {
    server = newFake({ documents: [makeDoc({ number: "101", recipientPartyId: PESSOA_MARIA })] });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, fiscalRoutes(server));
    setViewport(1280);
  });

  it("sem ver as notas emitidas, abre direto em Recebidas, sem pedir a lista de emitidas nem os modelos, e sem aviso de erro", async () => {
    renderPage({ deny: ["fiscal", "fiscal_setup"] });
    expect(await screen.findByRole("tab", { name: "Recebidas" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" })).toBeInTheDocument();
    expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/documents" || call[0] === "/api/fiscal/v2/models")).toBe(false);
    expect(screen.queryByText(/Não foi possível ler os tipos de nota/u)).toBeNull();
  });

  it("FIX-O13 (11): o cabeçalho fala das notas recebidas, não das emitidas", async () => {
    renderPage({ deny: ["fiscal", "fiscal_setup"] });
    await screen.findByRole("tab", { name: "Recebidas" });
    expect(screen.queryByText("As notas emitidas, com o estado de cada uma e os totais do período.")).toBeNull();
    expect(screen.getByText("As notas recebidas dos fornecedores, com o prazo de manifestação de cada uma.")).toBeInTheDocument();
  });

  it("FIX-O13 (16): com permissão SÓ de notas recebidas — entra, vê só a aba Recebidas e nenhum controle de emissão ou cancelamento", async () => {
    const effective: EffectiveAccess = {
      profileId: "fixo13:so-recebidas", profileName: "Só notas recebidas", isOwner: false,
      grants: [{ resource: "fiscal_received", actions: ["view", "create", "edit"], ownOnly: false }],
      scopes: { bankAccountIds: "all", costCenterIds: "all" },
    };
    renderPage({ deny: ["fiscal", "fiscal_setup"] }, "/dashboard/fiscal", effective);
    expect(await screen.findByRole("tab", { name: "Recebidas" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Recebidas"]);
    await screen.findByRole("heading", { name: "Nenhuma nota recebida ainda" });
    for (const name of [/Emitir/u, /Cancelar nota/u, /Inutilizar/u, /Configurações fiscais/u]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
      expect(screen.queryByRole("link", { name })).toBeNull();
    }
    expect(screen.queryByText("Você vê só as notas das suas próprias operações.")).toBeNull();
    expect(mockedApi.get.mock.calls.some((call) => call[0] === "/api/fiscal/v2/documents")).toBe(false);
  });

  it("FIX-O13 (16): com permissão SÓ de notas emitidas — vê as emitidas (lista e abas de modelo) e não a aba Recebidas", async () => {
    renderPage({ deny: ["fiscal_received"] });
    expect(await screen.findByRole("tab", { name: "Produto (NF-e)" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "Recebidas" })).toBeNull();
    expect(screen.getByText("As notas emitidas, com o estado de cada uma e os totais do período.")).toBeInTheDocument();
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
    expect(mockedApi.get.mock.calls.some((call) => String(call[0]).startsWith("/api/fiscal/v2/received"))).toBe(false);
  });
});
