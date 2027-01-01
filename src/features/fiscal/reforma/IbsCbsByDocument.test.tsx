import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { hojeLocal } from "@/lib/date-br";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { dateBr } from "../format";
import { apiError, makeDoc, newFake, renderFiscal } from "../test-utils";
import { IbsCbsByDocument } from "./IbsCbsByDocument";
import { reformaRoutes, withReforma, type FakeReforma } from "./reforma-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeReforma;

/** Datas do fato no mês corrente, para as notas caírem no período padrão (o mês até hoje). */
const monthStart = () => `${hojeLocal().slice(0, 7)}-01`;

const AUTORIZADA = makeDoc({ number: "201", series: "1", factDate: monthStart(), totals: { documentCents: 150000, withheldCents: 0, expectedNetCents: 150000 },
  reformTaxes: { ibsCents: 150, cbsCents: 1350 } });
const SIMULADA = makeDoc({ number: "202", series: "1", factDate: monthStart(), environment: "simulacao", legallyValid: false, totals: { documentCents: 8000, withheldCents: 0, expectedNetCents: 8000 },
  reformTaxes: null });
const REJEITADA = makeDoc({ number: "203", factDate: monthStart(), status: "rejeitada" });

const listCalls = () => server.calls.filter((call) => call.path === "/api/fiscal/v2/documents");

function renderBoard(access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderFiscal(<IbsCbsByDocument />);
}

describe("IbsCbsByDocument — IBS/CBS destacados por nota emitida (F4-I6)", () => {
  beforeEach(() => {
    server = withReforma(newFake({ documents: [AUTORIZADA, SIMULADA, REJEITADA] }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
  });

  it("lista só as notas autorizadas do período, pedindo ao servidor o período e a situação", async () => {
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    const query = listCalls()[0]!.query!;
    expect(query).toMatchObject({ status: "autorizada", from: monthStart(), limit: 50, offset: 0 });
    expect(String(query.to)).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    const table = screen.getByRole("table", { name: "IBS e CBS por nota emitida" });
    expect(within(table).getByRole("link", { name: "Abrir a nota 1-201" })).toBeInTheDocument();
    expect(within(table).queryByRole("link", { name: "Abrir a nota 1-203" })).toBeNull();
    for (const column of ["Série-Nº", "Emissão", "Tipo", "Valor da nota", "IBS destacado", "CBS destacada"]) {
      expect(within(table).getByRole("columnheader", { name: column })).toBeInTheDocument();
    }
    const row = within(table).getByRole("link", { name: "Abrir a nota 1-201" }).closest("tr") as HTMLElement;
    expect(row).toHaveTextContent(dateBr(monthStart()));
    expect(row).toHaveTextContent("NF-e");
    expect(row).toHaveTextContent("R$ 1.500,00");
  });

  it("o período muda a consulta ao servidor", async () => {
    const user = userEvent.setup();
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    await user.clear(screen.getByLabelText("Emissão de"));
    await user.type(screen.getByLabelText("Emissão de"), "2026-11-01");
    await user.clear(screen.getByLabelText("Emissão até"));
    await user.type(screen.getByLabelText("Emissão até"), "2026-11-30");
    await waitFor(() => expect(listCalls().at(-1)!.query).toMatchObject({ from: "2026-11-01", to: "2026-11-30" }));
  });

  it("cada nota mostra o IBS e a CBS que o servidor leu do snapshot; sem destaque diz isso; o total do período é o do servidor", async () => {
    server.counters = { pendentes: 0, autorizadas: 2, canceladas: 0, rejeitadas: 0, amountsCents: null, reformTaxesCents: { ibsCents: 999, cbsCents: 8888 } };
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    const table = screen.getByRole("table", { name: "IBS e CBS por nota emitida" });
    const row = within(table).getByRole("link", { name: "Abrir a nota 1-201" }).closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("R$ 1,50");
    expect(row).toHaveTextContent("R$ 13,50");
    const simulated = within(table).getByRole("link", { name: "Abrir a nota 1-202" }).closest("tr") as HTMLElement;
    expect(within(simulated).getAllByText("Sem destaque")).toHaveLength(2);
    // O total vem do servidor (999 e 8.888 centavos), não da soma das linhas da página.
    const period = screen.getByRole("group", { name: "IBS e CBS do período" });
    expect(period).toHaveTextContent("R$ 9,99");
    expect(period).toHaveTextContent("R$ 88,88");
    expect(screen.queryByText("Indisponível")).toBeNull();
    expect(screen.queryByRole("note", { name: "IBS e CBS por nota ainda não chegam do servidor" })).toBeNull();
  });

  it("FIX-CODEX-O6 D2: o IBS/CBS do período é de UM ambiente — diz qual e avisa os que ficaram fora", async () => {
    server.counters = {
      pendentes: 0, autorizadas: 2, canceladas: 0, rejeitadas: 0, amountsCents: null, reformTaxesCents: { ibsCents: 999, cbsCents: 8888 },
      environment: "producao", otherEnvironments: ["simulacao"],
    };
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    const period = screen.getByRole("group", { name: "IBS e CBS do período" });
    expect(period).toHaveTextContent("Totais de produção");
    expect(period).toHaveTextContent("Notas de simulação não entram nestes totais.");
  });

  it("servidor sem o total do período: a tela não soma nada", async () => {
    server.counters = { pendentes: 0, autorizadas: 2, canceladas: 0, rejeitadas: 0, amountsCents: null, reformTaxesCents: null };
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    expect(screen.queryByRole("group", { name: "IBS e CBS do período" })).toBeNull();
    expect(screen.queryByText("R$ 15,00")).toBeNull();
  });

  it("a quantidade de notas é a do servidor, não a das linhas mostradas", async () => {
    server.documents = Array.from({ length: 120 }, (_, index) => makeDoc({ number: String(300 + index), factDate: monthStart() }));
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-300" });
    expect(screen.getByText("120 notas autorizadas no período")).toBeInTheDocument();
    expect(screen.getByText("Página 1 de 3")).toBeInTheDocument();
  });

  it("nota de simulação leva o selo 'Simulação — sem valor fiscal'", async () => {
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-202" });
    const row = screen.getByRole("link", { name: "Abrir a nota 1-202" }).closest("tr") as HTMLElement;
    expect(within(row).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
    const other = screen.getByRole("link", { name: "Abrir a nota 1-201" }).closest("tr") as HTMLElement;
    expect(within(other).queryByText(/sem valor fiscal/u)).toBeNull();
  });

  it("carregando mostra o estado de carregamento", async () => {
    server.overrides.set("GET /api/fiscal/v2/documents", () => new Promise(() => undefined));
    renderBoard();
    expect(await screen.findByText("Carregando as notas do período…")).toBeInTheDocument();
  });

  it("vazio: explica e leva a emitir a primeira nota", async () => {
    server.documents = [];
    renderBoard();
    expect(await screen.findByText("Nenhuma nota autorizada no período")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Emita uma nota a partir de uma venda" })).toHaveAttribute("href", "/dashboard/vendas");
  });

  it("vazio para quem não emite: sem o botão de emitir", async () => {
    server.documents = [];
    renderBoard({ denyActions: [["fiscal", "create"]] });
    expect(await screen.findByText("Nenhuma nota autorizada no período")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Emita uma nota a partir de uma venda" })).toBeNull();
  });

  it("erro: mostra a causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    server.overrides.set("GET /api/fiscal/v2/documents", () => { throw apiError(500, "INTERNAL", "Falha interna do servidor."); });
    renderBoard();
    expect(await screen.findByText("Não foi possível carregar as notas do período")).toBeInTheDocument();
    expect(screen.getByText("Falha interna do servidor.")).toBeInTheDocument();
    server.overrides.delete("GET /api/fiscal/v2/documents");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("link", { name: "Abrir a nota 1-201" })).toBeInTheDocument();
  });

  it("sem permissão (403 do servidor): estado de acesso", async () => {
    server.overrides.set("GET /api/fiscal/v2/documents", () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    renderBoard();
    expect(await screen.findByText("Sem permissão para ver esta tela")).toBeInTheDocument();
    expect(screen.getByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
  });

  it("390 px vira cartões, sem tabela e sem rolagem horizontal", async () => {
    setViewport(390);
    const { container } = renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    expect(container.querySelector("table")).toBeNull();
    const list = screen.getByTestId("reforma-notes-mobile");
    expect(list.className).not.toMatch(/overflow-x/u);
    const card = within(list).getByRole("link", { name: "Abrir a nota 1-201" }).closest("article") as HTMLElement;
    expect(card).toHaveTextContent("R$ 1.500,00");
    expect(card).toHaveTextContent("IBS R$ 1,50 · CBS R$ 13,50");
  });

  it("sem violações de acessibilidade (largo, celular, vazio)", async () => {
    const wide = renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    await expectNoAxeViolations(wide.container);
    wide.unmount();
    setViewport(390);
    const narrow = renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    await expectNoAxeViolations(narrow.container);
    narrow.unmount();
    server.documents = [];
    const empty = renderBoard();
    await screen.findByText("Nenhuma nota autorizada no período");
    await expectNoAxeViolations(empty.container);
  });
});

describe("IbsCbsByDocument — o dia de hoje é o de Brasília (F4-H2 TELAS)", () => {
  const originalTz = process.env.TZ;
  beforeEach(() => {
    // A nota é do mês simulado abaixo, não do mês em que o teste roda.
    server = withReforma(newFake({ documents: [{ ...AUTORIZADA, factDate: "2026-12-01" }] }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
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
    renderBoard();
    await screen.findByRole("link", { name: "Abrir a nota 1-201" });
    expect(listCalls()[0]?.query).toMatchObject({ from: "2026-12-01", to: "2026-12-10" });
  });
});