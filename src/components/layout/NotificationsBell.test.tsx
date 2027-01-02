import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { countersOf, fiscalRoutes, makeBuyers, makeDoc, makeYearEnd, makeYearEndSale, newFake, renderFiscal, ESTAB_MATRIZ, ESTAB_FILIAL, type FakeFiscal } from "@/features/fiscal/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, routeApi, setViewport } from "@/test/parties";

import { NotificationsBell, NOTIFICATIONS_ROUTE } from "./NotificationsBell";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);
let fake: FakeFiscal;

function serve(partial: Partial<FakeFiscal> = {}) {
  fake = newFake(partial);
  routeApi(mocked, fiscalRoutes(fake));
}

const EXPIRING = { thresholdDays: 7, notAfter: "2026-12-17T12:00:00.000Z", createdAt: "2026-12-10T08:00:00.000Z" };

function mount(phase: "F3" | "F4" = "F4") {
  return renderFiscal(<NotificationsBell phase={phase} />, "/dashboard");
}

const trigger = () => screen.findByRole("button", { name: /^Notificações/u });

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
});

describe("sino — antes da F4 (F4-I7)", () => {
  it("é o link de sempre para as preferências de notificação, sem pedir nada ao servidor e sem precisar de consultas", () => {
    serve();
    render(<MemoryRouter><NotificationsBell phase="F3" /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Notificações" })).toHaveAttribute("href", NOTIFICATIONS_ROUTE);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("sino — avisos fiscais (F4-I7)", () => {
  it("lista cada aviso uma vez, com o que fazer: certificado, nota rejeitada e NF-e a manifestar", async () => {
    const user = userEvent.setup();
    serve({
      documents: [makeDoc({ status: "rejeitada" }), makeDoc({ status: "rejeitada" })],
      receivedCounters: { toManifest: 3, dueIn7Days: 1 },
      certificates: new Map([[ESTAB_MATRIZ, { establishmentId: ESTAB_MATRIZ, certificate: { id: "c1" }, expired: false, daysToExpire: 6, expiryAlerts: [EXPIRING] }]]),
    });
    mount();
    const bell = await screen.findByRole("button", { name: "Notificações, 3 avisos" });
    await user.click(bell);
    const menu = await screen.findByRole("menu", { name: /Notificações/u });
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("O certificado digital de Matriz vence em 6 dias"),
      expect.stringContaining("2 notas rejeitadas"),
      expect.stringContaining("3 NF-e recebidas para manifestar"),
      "Preferências de notificação",
    ]);
    expect(within(menu).getByRole("menuitem", { name: /certificado digital de Matriz/u })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#certificado`);
    expect(within(menu).getByRole("menuitem", { name: /2 notas rejeitadas/u })).toHaveAttribute("href", "/dashboard/fiscal");
    expect(within(menu).getByRole("menuitem", { name: /3 NF-e recebidas para manifestar/u })).toHaveAttribute("href", "/dashboard/fiscal?aba=recebidas&filtro=a_manifestar");
    expect(within(menu).getByRole("menuitem", { name: "Preferências de notificação" })).toHaveAttribute("href", NOTIFICATIONS_ROUTE);
  });

  it("o aviso das recebidas usa o total de avisos de prazo (count) que o servidor devolve", async () => {
    const user = userEvent.setup();
    serve({ receivedCounters: { toManifest: 3, dueIn7Days: 1 }, receivedAlertsCount: 2 });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    await waitFor(() => expect(within(menu).getByRole("menuitem", { name: /3 NF-e recebidas para manifestar/u })).toHaveTextContent("2 com aviso de prazo ativo"));
    const call = fake.calls.find((item) => item.path === "/api/fiscal/v2/received/alerts");
    expect(call?.query).toEqual({ limit: 1 });
  });
  it("reabrir o sino não repete os avisos", async () => {
    const user = userEvent.setup();
    serve({ documents: [makeDoc({ status: "rejeitada" })] });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem")).toHaveLength(2);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem")).toHaveLength(2);
  });

  it("um aviso por certificado, mesmo com vários limiares já gravados; só os estabelecimentos com vencimento perto", async () => {
    const user = userEvent.setup();
    serve({
      establishments: [
        { id: ESTAB_MATRIZ, name: "Matriz", isHeadOffice: true, active: true, missingFiscalData: [] },
        { id: ESTAB_FILIAL, name: "Filial", isHeadOffice: false, active: true, missingFiscalData: [] },
      ],
      certificates: new Map([
        [ESTAB_MATRIZ, { establishmentId: ESTAB_MATRIZ, certificate: { id: "c1" }, expired: false, daysToExpire: 12, expiryAlerts: [{ ...EXPIRING, thresholdDays: 30 }, { ...EXPIRING, thresholdDays: 15 }] }],
        [ESTAB_FILIAL, { establishmentId: ESTAB_FILIAL, certificate: { id: "c2" }, expired: false, daysToExpire: 300, expiryAlerts: [] }],
      ]),
    });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem", { name: /certificado digital/u })).toHaveLength(1);
    expect(within(menu).queryByText(/Filial/u)).toBeNull();
  });

  it("sem aviso: diz 'Nenhum aviso agora' e mantém as preferências", async () => {
    const user = userEvent.setup();
    serve({ documents: [makeDoc()] });
    mount();
    const bell = await trigger();
    await waitFor(() => expect(bell).toHaveAccessibleName("Notificações"));
    await user.click(bell);
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Preferências de notificação" })).toBeInTheDocument();
  });

  it("quem não vê notas fiscais, recebidas nem configuração não gera pedido nenhum", async () => {
    const user = userEvent.setup();
    accessState.options = { deny: ["fiscal", "fiscal_received", "fiscal_setup"] };
    serve();
    mount();
    await user.click(await trigger());
    expect(await within(await screen.findByRole("menu")).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    expect(fake.calls).toHaveLength(0);
  });

  it("sem acesso às recebidas, o aviso de manifestação não aparece e as recebidas não são pedidas", async () => {
    const user = userEvent.setup();
    accessState.options = { deny: ["fiscal_received"] };
    serve({ receivedCounters: { toManifest: 8, dueIn7Days: 8 } });
    mount();
    await user.click(await trigger());
    const menu = await screen.findByRole("menu");
    await within(menu).findByText("Nenhum aviso agora.");
    expect(within(menu).queryByText(/manifestar/u)).toBeNull();
    expect(fake.calls.filter((call) => call.path === "/api/fiscal/v2/received")).toHaveLength(0);
  });

  it("emissão automática com pendência (F4-H2): um aviso que leva às pendências; pede só se existe alguma, numa chamada", async () => {
    const user = userEvent.setup();
    serve({ autoIssuePendings: { items: [{ id: "p1", establishmentId: ESTAB_MATRIZ }], restricted: false } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitem", { name: /1 pendência na emissão automática/u });
    expect(item).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#emissao-automatica`);
    const calls = fake.calls.filter((call) => call.path === "/api/fiscal/v2/auto-issue/pendings");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toEqual({ status: "aberta", limit: 200 });
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem", { name: /pendência na emissão automática/u })).toHaveLength(1);
  });

  it("emissão automática: a quantidade é a de pendências que o servidor devolveu (uma chamada com limit 200)", async () => {
    const user = userEvent.setup();
    serve({ autoIssuePendings: { items: [{ id: "p1", establishmentId: ESTAB_MATRIZ }, { id: "p2", establishmentId: ESTAB_MATRIZ }, { id: "p3", establishmentId: ESTAB_MATRIZ }], restricted: false } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /3 pendências na emissão automática/u })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#emissao-automatica`);
    expect(fake.calls.filter((call) => call.path === "/api/fiscal/v2/auto-issue/pendings")).toHaveLength(1);
  });

  it("FIX-O9 (c): emissão automática — o total é o count do servidor (230), não o tamanho da página", async () => {
    const user = userEvent.setup();
    const items = Array.from({ length: 230 }, (_, index) => ({ id: `p${index}`, establishmentId: ESTAB_MATRIZ }));
    serve({ autoIssuePendings: { items, restricted: false } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /230 pendências na emissão automática/u })).toBeInTheDocument();
  });

  it("emissão automática: pendências de mais de um estabelecimento levam à seção sem escolher um", async () => {
    const user = userEvent.setup();
    serve({ autoIssuePendings: { items: [{ id: "p1", establishmentId: ESTAB_MATRIZ }, { id: "p2", establishmentId: ESTAB_FILIAL }], restricted: false } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /2 pendências na emissão automática/u })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal#emissao-automatica");
  });

  it("vendas confirmadas sem nota (F4-PEND-SRV): um aviso com o total do servidor e o link para as vendas; pede só as 5 primeiras, uma vez", async () => {
    const user = userEvent.setup();
    const sale = (number: string, partyName: string | null) => ({ saleId: `s${number}`, number, issueDate: "2026-12-10", totalCents: 15000, partyName, ownerId: "u1" });
    serve({ salesWithoutDocument: { count: 12, items: [sale("130", "Maria Souza"), sale("129", null), sale("128", "Padaria Sol"), sale("127", null), sale("126", null), sale("125", null)] } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitem", { name: /12 vendas confirmadas sem nota/u });
    expect(item).toHaveAttribute("href", "/dashboard/vendas");
    expect(item).toHaveTextContent("A mais recente: venda 130 de Maria Souza, de 10/12/2026.");
    expect(item).toHaveTextContent("Ver as vendas");
    const calls = fake.calls.filter((call) => call.path === "/api/fiscal/v2/alerts/sales-without-document");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.query).toEqual({ limit: 5 });
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem", { name: /vendas confirmadas sem nota/u })).toHaveLength(1);
  });

  it("F4-102: nota com valor diferente na prefeitura avisa com o total e leva à nota mais recente", async () => {
    const user = userEvent.setup();
    serve({ authorityDivergences: { count: 2, items: [{ documentId: "nota-1", type: "nfse", number: "77", environment: "homologacao", detectedAt: "2026-12-10T15:00:00.000Z" }] } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: /2 notas com valor diferente na prefeitura/u });
    expect(item).toHaveAttribute("href", "/dashboard/fiscal/nota-1");
    expect(item).toHaveTextContent("A mais recente: nota 77. Homologação — sem valor fiscal.");
  });

  it("sem vendas sem nota: nenhum aviso (e a rota foi consultada uma vez)", async () => {
    const user = userEvent.setup();
    serve();
    mount();
    const bell = await trigger();
    await waitFor(() => expect(bell).toHaveAccessibleName("Notificações"));
    await user.click(bell);
    expect(await within(await screen.findByRole("menu")).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    expect(fake.calls.filter((call) => call.path === "/api/fiscal/v2/alerts/sales-without-document")).toHaveLength(1);
  });

  it("falha ao ler as vendas sem nota: avisa que não conseguiu, nunca \"nenhum aviso\"", async () => {
    const user = userEvent.setup();
    serve();
    fake.overrides.set("GET /api/fiscal/v2/alerts/sales-without-document", () => { throw apiError(500, "INTERNAL", "Falhou."); });
    mount();
    await user.click(await trigger());
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Não foi possível ler os avisos de vendas sem nota. Tente de novo.")).toBeInTheDocument();
    expect(within(menu).queryByText("Nenhum aviso agora.")).toBeNull();
  });

  it("vendas sem nota sem permissão: quem não vê as notas fiscais não pede nem vê o aviso", async () => {
    const user = userEvent.setup();
    accessState.options = { deny: ["fiscal"] };
    serve({ salesWithoutDocument: { count: 4, items: [{ saleId: "s1", number: "1", issueDate: "2026-12-10", totalCents: 100, partyName: null, ownerId: "u1" }] } });
    mount();
    await user.click(await trigger());
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
    expect(within(menu).queryByText(/sem nota/u)).toBeNull();
    expect(fake.calls.filter((call) => call.path === "/api/fiscal/v2/alerts/sales-without-document")).toHaveLength(0);
  });
  it("R27-AVISO: vendas de antes da virada sem nota viram um aviso só, com o link da lista filtrada, e o aviso geral não é nem pedido", async () => {
    const user = userEvent.setup();
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(1), makeYearEndSale(2)] }), salesWithoutDocument: { count: 9, items: [] } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: /2 vendas de 2026 ainda sem nota/u });
    expect(item).toHaveAttribute("href", "/dashboard/fiscal?pendencia=vendas-sem-nota");
    expect(fake.calls.filter((call) => call.path === "/api/fiscal/v2/alerts/year-end-pending").map((call) => call.query)).toEqual([{ situation: "pendentes", limit: 1, offset: 0 }]);
    expect(fake.calls.filter((call) => call.path === "/api/fiscal/v2/alerts/sales-without-document")).toHaveLength(0);
  });

  it("R27: clientes sem tipo de comprador viram um aviso com o link da lista; falha ao ler é dita", async () => {
    const user = userEvent.setup();
    const buyer = { partyId: "66666666-0000-4000-8000-000000000001", name: "Hospital SINTETICO", situation: "sem_resposta", contracts: 1, quotes: 0, serviceOrders: 0, waitingCharges: [] } as const;
    serve({ buyers: makeBuyers([buyer]) });
    const first = mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    expect(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /1 cliente com CNPJ sem tipo de comprador/u })).toHaveAttribute("href", "/dashboard/fiscal?pendencia=tipo-de-comprador");
    first.unmount();
    serve();
    fake.overrides.set("GET /api/fiscal/v2/alerts/buyers-to-identify", () => { throw apiError(500, "INTERNAL", "Falhou."); });
    mount();
    await user.click(await trigger());
    expect(await within(await screen.findByRole("menu")).findByText("Não foi possível ler os avisos de clientes sem tipo de comprador. Tente de novo.")).toBeInTheDocument();
  });

  it("R27-AVISO: depois da virada o aviso geral conta só as vendas a partir dela", async () => {
    const user = userEvent.setup();
    serve({ yearEnd: makeYearEnd({ sales: [makeYearEndSale(1)], phase: "travada", today: "2027-01-05" }), salesWithoutDocument: { count: 3, items: [] } });
    mount();
    await user.click(await screen.findByRole("button", { name: "Notificações, 2 avisos" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /1 venda de 2026 ficou sem nota.*travada/u })).toBeInTheDocument();
    expect(fake.calls.find((call) => call.path === "/api/fiscal/v2/alerts/sales-without-document")?.query).toEqual({ limit: 5, from: "2027-01-01" });
  });

  it("perfil restrito às próprias notas (restricted): não gera aviso e não é falha", async () => {
    const user = userEvent.setup();
    serve({ autoIssuePendings: { items: [], restricted: true } });
    mount();
    const bell = await trigger();
    await waitFor(() => expect(bell).toHaveAccessibleName("Notificações"));
    await user.click(bell);
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Nenhum aviso agora.")).toBeInTheDocument();
  });

  it("falha ao ler as pendências da emissão automática: avisa que não conseguiu, nunca \"nenhum aviso\"", async () => {
    const user = userEvent.setup();
    serve();
    fake.overrides.set("GET /api/fiscal/v2/auto-issue/pendings", () => { throw apiError(500, "INTERNAL", "Falhou."); });
    mount();
    await user.click(await trigger());
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Não foi possível ler os avisos de emissão automática. Tente de novo.")).toBeInTheDocument();
    expect(within(menu).queryByText("Nenhum aviso agora.")).toBeNull();
  });

  it("falha ao ler: avisa que não conseguiu (nunca 'nenhum aviso') e oferece tentar de novo", async () => {
    const user = userEvent.setup();
    serve();
    let failing = true;
    fake.overrides.set("GET /api/fiscal/v2/documents", () => {
      if (failing) throw apiError(500, "INTERNAL", "Falhou.");
      return { success: true, data: { items: [], total: 0, counters: countersOf([makeDoc({ status: "rejeitada" })]) } };
    });
    mount();
    await user.click(await trigger());
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Não foi possível ler os avisos de notas. Tente de novo.")).toBeInTheDocument();
    expect(within(menu).queryByText("Nenhum aviso agora.")).toBeNull();
    failing = false;
    await user.click(within(menu).getByRole("menuitem", { name: "Tentar de novo" }));
    expect(await within(menu).findByRole("menuitem", { name: /1 nota rejeitada/u })).toBeInTheDocument();
    expect(within(menu).queryByText(/Não foi possível ler/u)).toBeNull();
  });

  it("carregando: o menu diz que está buscando os avisos", async () => {
    const user = userEvent.setup();
    serve();
    routeApi(mocked, { get: () => new Promise(() => undefined) });
    mount();
    await user.click(await trigger());
    expect(await within(await screen.findByRole("menu")).findByText("Buscando os avisos…")).toBeInTheDocument();
  });

  it("teclado: Enter abre, setas percorrem os avisos e Esc devolve o foco ao sino", async () => {
    const user = userEvent.setup();
    serve({ documents: [makeDoc({ status: "rejeitada" })] });
    mount();
    const bell = await screen.findByRole("button", { name: "Notificações, 1 aviso" });
    bell.focus();
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    // Aberto pelo teclado, o foco já cai no primeiro aviso.
    await waitFor(() => expect(within(menu).getByRole("menuitem", { name: /1 nota rejeitada/u })).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: "Preferências de notificação" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(bell).toHaveFocus());
  });

  it("sem violações de acessibilidade (sino fechado, aberto com avisos e em 390 px)", async () => {
    const user = userEvent.setup();
    setViewport(390);
    serve({ documents: [makeDoc({ status: "rejeitada" })], receivedCounters: { toManifest: 1, dueIn7Days: 0 } });
    mount();
    const bell = await screen.findByRole("button", { name: "Notificações, 2 avisos" });
    await expectNoAxeViolations(document.body);
    await user.click(bell);
    await screen.findByRole("menu");
    await expectNoAxeViolations(document.body);
  });
});
