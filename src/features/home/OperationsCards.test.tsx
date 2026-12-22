import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { hojeLocal } from "@/lib/date-br";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { OperationsCards } from "./OperationsCards";
import { failWith, newOperations, operationsRoutes, renderOperations, type FakeOperations } from "./operations-test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);
let fake: FakeOperations;

function serve(partial: Partial<FakeOperations> = {}) {
  fake = newOperations(partial);
  routeApi(mocked, operationsRoutes(fake));
}

type Branch = "comercio" | "servicos" | "industria" | "misto" | "nao_definido";
function mount(branch: Branch = "misto", phase: "F4" | "F5" = "F5") {
  return renderOperations(<OperationsCards branch={branch} phase={phase} />);
}

const paths = () => fake.calls.map((call) => call.path);
const cardOf = (name: string) => screen.findByRole("article", { name: new RegExp(`^${name}`, "u") });

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
});

describe("Início — cartões de estoque, compras, caixa e OS (F5-H3)", () => {
  it("mostra só o que o servidor contou, em cada cartão, com a fonte escrita e o destino", async () => {
    serve({
      belowMinimum: 7,
      expiry: { count: 3, alerts: [] },
      orders: { rascunho: 9, aguardando_aprovacao: 5, aprovado: 11, parcialmente_recebido: 2, recebido: 40, cancelado: 1 },
      notes: 4,
      pos: { ...newOperations().pos, openShifts: { count: 2, longOpen: { thresholdHours: 14, count: 1, items: [] } }, offlinePending: { count: 6 } },
      osToday: 8,
      osCounts: { aberta: 1, agendada: 2, em_execucao: 3, aguardando_aceite: 13, concluida: 4, faturada: 5, cancelada: 6 },
    });
    mount();
    const estoque = await cardOf("Estoque");
    expect(await within(estoque).findByText("7")).toBeInTheDocument();
    expect(within(estoque).getByRole("group", { name: "Abaixo do mínimo" })).toHaveTextContent("7");
    expect(within(estoque).getByRole("group", { name: "Lotes vencendo" })).toHaveTextContent("3");
    expect(within(estoque).getByRole("link", { name: "Abrir Estoque" })).toHaveAttribute("href", "/dashboard/estoque");
    expect(within(estoque).getByText(/De onde veio: /u)).toBeInTheDocument();

    const compras = await cardOf("Compras");
    expect(await within(compras).findByText("5")).toBeInTheDocument();
    expect(within(compras).getByRole("group", { name: "A aprovar" })).toHaveTextContent("5");
    // 11 aprovados e 2 recebidos em parte: o navegador não soma (13 não aparece).
    expect(within(compras).getByRole("group", { name: "Aprovados, a receber" })).toHaveTextContent("11");
    expect(within(compras).getByRole("group", { name: "Recebidos em parte" })).toHaveTextContent("2");
    expect(within(compras).queryByText("13")).toBeNull();
    expect(within(compras).getByRole("group", { name: "Notas para dar entrada" })).toHaveTextContent("4");
    expect(within(compras).getByRole("link", { name: "Abrir Compras" })).toHaveAttribute("href", "/dashboard/compras");

    const caixa = await cardOf("Caixa");
    expect(await within(caixa).findByText("2")).toBeInTheDocument();
    expect(within(caixa).getByRole("group", { name: "Turnos abertos" })).toHaveTextContent("2");
    expect(within(caixa).getByRole("group", { name: "Abertos há mais de 14 h" })).toHaveTextContent("1");
    expect(within(caixa).getByRole("group", { name: "Vendas offline pendentes" })).toHaveTextContent("6");

    const os = await cardOf("Ordens de serviço");
    expect(await within(os).findByText("8")).toBeInTheDocument();
    expect(within(os).getByRole("group", { name: "Abertas hoje" })).toHaveTextContent("8");
    expect(within(os).getByRole("group", { name: "Aguardando aceite" })).toHaveTextContent("13");
    expect(within(os).getByRole("link", { name: "Abrir Ordens de serviço" })).toHaveAttribute("href", "/dashboard/ordens-de-servico");
  });

  it("F5-J1 (achado do e2e de acessibilidade, WCAG 2.5.3): o nome acessível de cada link de linha contém o texto que se vê", async () => {
    serve({ belowMinimum: 1, expiry: { count: 1, alerts: [] }, notes: 1, osToday: 1 });
    mount();
    await cardOf("Ordens de serviço");
    await screen.findAllByRole("group", { name: "Abertas hoje" });
    const norm = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim().toLowerCase();
    const rows = screen.getAllByRole("group");
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) {
      const link = within(row).queryByRole("link");
      if (!link?.getAttribute("aria-label")) continue;
      expect(norm(link.getAttribute("aria-label") ?? ""), `${link.textContent} → ${link.getAttribute("aria-label")}`).toContain(norm(link.textContent ?? ""));
    }
  });

  it("o navegador só pede contadores: uma linha por pedido, o filtro de estoque e o dia de hoje para as OS", async () => {
    serve({ osToday: 2 });
    mount();
    await cardOf("Ordens de serviço");
    await screen.findAllByRole("group", { name: "Abertas hoje" });
    const replenishment = fake.calls.find((call) => call.path === "/api/inventory/v2/analytics/replenishment");
    expect(replenishment?.query).toEqual({ onlySuggested: "true", page: 1, pageSize: 1 });
    expect(fake.calls.find((call) => call.path === "/api/purchases/orders")?.query).toMatchObject({ limit: 1, offset: 0 });
    const orderCalls = fake.calls.filter((call) => call.path === "/api/service-orders");
    const today = orderCalls.find((call) => call.query.from !== undefined)!;
    expect(today.query).toMatchObject({ from: hojeLocal(), to: hojeLocal(), limit: 1 });
    // Entrada de compra: sem filtro de data (o aviso de 3 dias é do sino).
    const notes = fake.calls.filter((call) => call.path === "/api/fiscal/v2/received");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.query).toMatchObject({ model: "nfe", providerStatus: "autorizada", entered: "nao", limit: 1 });
  });

  it("zero que o servidor contou aparece como 0 (não some nem vira 'indisponível')", async () => {
    serve();
    mount("industria");
    const estoque = await cardOf("Estoque");
    expect(await within(estoque).findByRole("group", { name: "Abaixo do mínimo" })).toHaveTextContent("0");
    expect(within(estoque).queryByText(/Não foi possível/u)).toBeNull();
  });

  it("cada cartão só no ramo certo: comércio sem OS, serviços só OS, indústria sem caixa nem OS; e não pede a fonte de quem não aparece", async () => {
    serve();
    mount("servicos");
    await cardOf("Ordens de serviço");
    expect(screen.queryByRole("article", { name: /^Estoque/u })).toBeNull();
    expect(screen.queryByRole("article", { name: /^Compras/u })).toBeNull();
    expect(screen.queryByRole("article", { name: /^Caixa/u })).toBeNull();
    expect(new Set(paths())).toEqual(new Set(["/api/service-orders"]));
  });

  it.each([
    ["comercio", ["Caixa", "Estoque", "Compras"], ["Ordens de serviço"]],
    ["industria", ["Estoque", "Compras"], ["Caixa", "Ordens de serviço"]],
    ["misto", ["Caixa", "Ordens de serviço", "Estoque", "Compras"], []],
    ["nao_definido", ["Estoque", "Compras", "Caixa", "Ordens de serviço"], []],
  ] as const)("ramo %s: mostra %j na ordem do ramo e esconde %j", async (branch, shown, hidden) => {
    serve();
    mount(branch);
    await cardOf(shown[0]);
    expect(screen.getAllByRole("article").map((card) => within(card).getByRole("heading").textContent?.split(" · ")[0])).toEqual([...shown]);
    for (const title of hidden) expect(screen.queryByRole("article", { name: new RegExp(`^${title}`, "u") })).toBeNull();
  });

  it("nada anunciado sem funcionar: na fase atual (F4) nada aparece e nada é pedido ao servidor", () => {
    serve();
    const { container } = mount("misto", "F4");
    expect(container).toBeEmptyDOMElement();
    expect(fake.calls).toHaveLength(0);
  });

  it("só com permissão: sem estoque, o cartão e as leituras dele não existem; sem notas recebidas, a linha 'Notas para dar entrada' some", async () => {
    accessState.options = { deny: ["inventory", "fiscal_received"] };
    serve();
    mount("misto");
    const compras = await cardOf("Compras");
    expect(screen.queryByRole("article", { name: /^Estoque/u })).toBeNull();
    expect(within(compras).queryByRole("group", { name: "Notas para dar entrada" })).toBeNull();
    await within(compras).findByRole("group", { name: "A aprovar" });
    expect(paths()).not.toContain("/api/inventory/v2/analytics/replenishment");
    expect(paths()).not.toContain("/api/inventory/v2/lots/expiry-alerts");
    expect(paths()).not.toContain("/api/fiscal/v2/received");
  });

  it("sem nenhuma das telas, nenhum cartão e nenhum pedido", () => {
    accessState.options = { allow: ["customers"] };
    serve();
    const { container } = mount("misto");
    expect(container).toBeEmptyDOMElement();
    expect(fake.calls).toHaveLength(0);
  });

  it("falha numa linha: mostra o erro e 'Tentar de novo' só nela, sem virar zero; a linha ao lado continua", async () => {
    const user = userEvent.setup();
    serve({ belowMinimum: 7, expiry: { count: 3, alerts: [] } });
    failWith(fake, "/api/inventory/v2/analytics/replenishment", 500);
    mount("industria");
    const estoque = await cardOf("Estoque");
    expect(await within(estoque).findByRole("alert")).toHaveTextContent("Falhou.");
    expect(within(estoque).getByRole("group", { name: "Lotes vencendo" })).toHaveTextContent("3");
    expect(within(estoque).getByRole("group", { name: "Abaixo do mínimo" })).not.toHaveTextContent("0");
    fake.failures.clear();
    await user.click(within(estoque).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(estoque).findByRole("group", { name: "Abaixo do mínimo" })).toHaveTextContent("7");
    expect(within(estoque).queryByRole("alert")).toBeNull();
  });

  it("notas para dar entrada com o total fora do formato: erro e 'Tentar de novo' na linha, nunca zero (junção FIX-O9)", async () => {
    const user = userEvent.setup();
    fake = newOperations({ notes: 4 });
    const routes = operationsRoutes(fake);
    let broken = true;
    routeApi(mocked, {
      get: (path, arg) => {
        const query = (arg as { query?: Record<string, unknown> } | undefined)?.query ?? {};
        if (broken && path === "/api/fiscal/v2/received" && query.entered === "nao" && query.to === undefined) {
          fake.calls.push({ path, query });
          return ok({ items: [], total: "4" });
        }
        return routes.get!(path, arg);
      },
    });
    mount("industria");
    const compras = await cardOf("Compras");
    const notas = await within(compras).findByRole("group", { name: "Notas para dar entrada" });
    expect(await within(compras).findByRole("alert")).toHaveTextContent(/Não foi possível carregar agora/u);
    expect(within(compras).getByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
    expect(notas).not.toHaveTextContent("0");
    expect(within(compras).getByRole("group", { name: "A aprovar" })).toHaveTextContent("0");
    broken = false;
    await user.click(within(compras).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(compras).findByRole("group", { name: "Notas para dar entrada" })).toHaveTextContent("4");
    await vi.waitFor(() => expect(within(compras).queryByRole("alert")).toBeNull());
  });

  it("403 do servidor: só a explicação, sem botão de tentar de novo", async () => {
    serve();
    failWith(fake, "/api/pos/v2/overview", 403);
    mount("comercio");
    const caixa = await cardOf("Caixa");
    // As três linhas do caixa leem a mesma visão: cada uma explica, nenhuma mostra zero.
    expect(await within(caixa).findAllByText(/Você não tem acesso a este número/u)).toHaveLength(3);
    expect(within(caixa).queryByText("0")).toBeNull();
    expect(within(caixa).queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("turno aberto há mais de 14 h e venda offline pendente ficam em destaque quando passam de zero", async () => {
    serve({ pos: { ...newOperations().pos, openShifts: { count: 1, longOpen: { thresholdHours: 14, count: 1, items: [{ id: "t1", terminalId: null, terminalName: "Caixa 1 SINTETICO", operator: "Ana SINTETICO", openedAt: "2026-12-19T04:30:00.000Z", hoursOpen: 15 }] } }, offlinePending: { count: 2 } } });
    mount("comercio");
    const caixa = await cardOf("Caixa");
    const longRow = await within(caixa).findByRole("group", { name: "Abertos há mais de 14 h" });
    expect(longRow).toHaveTextContent("1");
    expect(within(longRow).getByText("1").className).toContain("text-destructive");
    expect(within(caixa).getByText("O mais antigo: Caixa 1 SINTETICO, de Ana SINTETICO, aberto há 15 h")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade, com 390 px de largura e o texto 'De onde veio' em cada cartão", async () => {
    setViewport(390);
    serve({ belowMinimum: 1, osToday: 1 });
    mount("misto");
    await cardOf("Estoque");
    await screen.findAllByRole("group", { name: "Aguardando aceite" });
    expect(screen.getAllByText(/De onde veio: /u)).toHaveLength(4);
    await expectNoAxeViolations(document.body);
  });
});
