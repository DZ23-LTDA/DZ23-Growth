import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { apiError, newFake, renderFiscal } from "../test-utils";
import { makeSupplier, makeSupplierTotals, reformaRoutes, withReforma, type FakeReforma } from "./reforma-test-support";
import { SupplierCredit } from "./SupplierCredit";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeReforma;

const ALFA = makeSupplier();
const BETA = makeSupplier({ issuerCnpj: "99888777000166", issuerName: "Papelaria Beta", documents: 1, totalCents: 4990, ibsCents: 3, cbsCents: 41, unreadDocuments: 1 });

const supplierCalls = () => server.calls.filter((call) => call.path === "/api/fiscal/v2/received/suppliers");

function renderCredit(access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderFiscal(<SupplierCredit />);
}

describe("SupplierCredit — IBS/CBS das recebidas por fornecedor, somado pelo servidor, informativo (F4-I6 + F4-SRV-TELAS)", () => {
  beforeEach(() => {
    server = withReforma(newFake({ documents: [] }));
    server.suppliers = makeSupplierTotals([ALFA, BETA], { documents: 3, totalCents: 254990, ibsCents: 1237, cbsCents: 5719, unreadDocuments: 1 });
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
  });

  it("mostra por fornecedor as notas, o valor, o IBS e a CBS que o servidor somou, e o total do período do servidor", async () => {
    renderCredit();
    const table = await screen.findByRole("table", { name: "IBS e CBS por fornecedor" });
    for (const column of ["Fornecedor", "Notas", "Valor das notas", "IBS", "CBS"]) expect(within(table).getByRole("columnheader", { name: column })).toBeInTheDocument();
    const alfa = within(table).getByText("Distribuidora Alfa").closest("tr") as HTMLElement;
    expect(alfa).toHaveTextContent("11.222.333/0001-81");
    expect(alfa).toHaveTextContent("R$ 2.500,00");
    expect(alfa).toHaveTextContent("R$ 12,34");
    expect(alfa).toHaveTextContent("R$ 56,78");
    const beta = within(table).getByText("Papelaria Beta").closest("tr") as HTMLElement;
    expect(beta).toHaveTextContent("1 nota com XML ainda não lido");
    // O total é o do servidor (não a soma das linhas feita na tela).
    const period = screen.getByRole("group", { name: "Total do período" });
    expect(period).toHaveTextContent("R$ 12,37");
    expect(period).toHaveTextContent("R$ 57,19");
    expect(screen.getByText("1 nota com XML ainda não foi lida para o IBS/CBS: o valor delas não está na soma.")).toBeInTheDocument();
  });

  it("FIX-CODEX-O6 D1: a soma é de UM ambiente — diz qual e avisa os que ficaram fora", async () => {
    server.suppliers = { ...makeSupplierTotals([ALFA]), environment: "homologacao", otherEnvironments: ["simulacao"] };
    renderCredit();
    await screen.findByRole("table", { name: "IBS e CBS por fornecedor" });
    const period = screen.getByRole("group", { name: "Total do período" });
    expect(period).toHaveTextContent("Totais da homologação — sem valor fiscal");
    expect(period).toHaveTextContent("Notas de simulação não entram nestes totais.");
  });

  it("pede ao servidor o período (do 1º dia do mês até hoje) e o novo período quando a pessoa muda as datas", async () => {
    const user = userEvent.setup();
    renderCredit();
    await screen.findByRole("table", { name: "IBS e CBS por fornecedor" });
    expect(supplierCalls()[0]!.query).toEqual({ from: expect.stringMatching(/^\d{4}-\d{2}-01$/u), to: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) });
    const from = screen.getByLabelText("Emissão de");
    await user.clear(from);
    await user.type(from, "2026-11-01");
    expect(supplierCalls().at(-1)!.query).toMatchObject({ from: "2026-11-01" });
  });

  it("é informativo: o selo e o motivo (norma do crédito ainda fora das fontes) estão na tela", async () => {
    renderCredit();
    await screen.findByRole("table", { name: "IBS e CBS por fornecedor" });
    expect(screen.getByText("Informativo")).toBeInTheDocument();
    const notice = screen.getByRole("note", { name: "O crédito de IBS e CBS é informativo" });
    expect(notice).toHaveTextContent("a norma do crédito de IBS e CBS ainda não está entre as fontes oficiais");
    expect(notice).toHaveTextContent("Nada daqui entra na apuração");
    expect(notice).toHaveTextContent("os dois são só destaque de teste: aparecem na soma, mas o fornecedor não cobrou por eles");
    expect(screen.queryByText("Indisponível")).toBeNull();
  });

  it("carregando, vazio (com o próximo passo) e erro com Tentar de novo", async () => {
    const user = userEvent.setup();
    server.overrides.set("GET /api/fiscal/v2/received/suppliers", () => new Promise(() => undefined));
    const loading = renderCredit();
    expect(await screen.findByText("Somando o IBS e a CBS das notas recebidas…")).toBeInTheDocument();
    loading.unmount();
    server.overrides.delete("GET /api/fiscal/v2/received/suppliers");
    server.suppliers = makeSupplierTotals([], { documents: 0, totalCents: 0, ibsCents: 0, cbsCents: 0 });
    const empty = renderCredit();
    expect(await screen.findByText("Nenhuma nota recebida com XML no período")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir as notas recebidas" })).toHaveAttribute("href", "/dashboard/fiscal");
    empty.unmount();
    server.suppliers = makeSupplierTotals([ALFA]);
    server.overrides.set("GET /api/fiscal/v2/received/suppliers", () => { throw apiError(500, "INTERNAL", "Falha interna do servidor."); });
    renderCredit();
    expect(await screen.findByText("Não foi possível somar as notas recebidas")).toBeInTheDocument();
    server.overrides.delete("GET /api/fiscal/v2/received/suppliers");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Distribuidora Alfa")).toBeInTheDocument();
  });

  it("sem acesso às notas recebidas: estado de permissão e nenhuma chamada ao servidor", async () => {
    renderCredit({ denyActions: [["fiscal_received", "view"]] });
    expect(await screen.findByText("Sem permissão para ver as notas recebidas")).toBeInTheDocument();
    expect(supplierCalls()).toHaveLength(0);
  });

  it("390 px vira cartões, sem tabela e sem rolagem horizontal", async () => {
    setViewport(390);
    const { container } = renderCredit();
    await screen.findByText("Distribuidora Alfa");
    expect(container.querySelector("table")).toBeNull();
    const list = screen.getByTestId("reforma-suppliers-mobile");
    expect(list.className).not.toMatch(/overflow-x/u);
    const card = within(list).getByText("Distribuidora Alfa").closest("article") as HTMLElement;
    expect(card).toHaveTextContent("IBS R$ 12,34 · CBS R$ 56,78");
  });

  it("sem violações de acessibilidade (largo, celular, vazio)", async () => {
    const wide = renderCredit();
    await screen.findByText("Distribuidora Alfa");
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = renderCredit();
    await screen.findByText("Distribuidora Alfa");
    await expectNoAxeViolations(narrow.container);
    narrow.unmount();
    server.suppliers = makeSupplierTotals([], { documents: 0 });
    const empty = renderCredit();
    await screen.findByText("Nenhuma nota recebida com XML no período");
    await expectNoAxeViolations(empty.container);
  });
});

describe("SupplierCredit — o dia de hoje é o de Brasília (F4-H2 TELAS)", () => {
  const originalTz = process.env.TZ;
  beforeEach(() => {
    server = withReforma(newFake({ documents: [] }));
    server.suppliers = makeSupplierTotals([ALFA]);
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
    // Navegador em UTC; em Brasília são 22h30 de 10/12/2026 (em UTC já é dia 11).
    process.env.TZ = "UTC";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T01:30:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("às 22h30 de Brasília o período vai de 01/12 a 10/12, não a 11/12", async () => {
    renderCredit();
    await screen.findByRole("table", { name: "IBS e CBS por fornecedor" });
    expect(supplierCalls()[0]?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-10" });
  });

  it("às 22h30 de 31/12 em Brasília o mês do período ainda é dezembro (UTC já virou o ano)", async () => {
    vi.setSystemTime(new Date("2027-01-01T01:30:00.000Z"));
    renderCredit();
    await screen.findByRole("table", { name: "IBS e CBS por fornecedor" });
    expect(supplierCalls()[0]?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-31" });
  });
});