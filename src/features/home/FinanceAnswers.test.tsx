import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import { FinanceAnswers } from "./FinanceAnswers";
import { BALANCES, BALANCES_EMPTY, TODAY, dailyFlow, monthlyFlow, overduePage, overdueTitle } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const tenantState = vi.hoisted(() => ({ id: "empresa-a" }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: tenantState.id } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

const mocked = apiMock(api);

interface Call { path: string; query: Record<string, unknown> }
let calls: Call[] = [];
const callsTo = (path: string) => calls.filter((call) => call.path === path);

interface Scenario {
  balances?: unknown;
  daily?: unknown;
  monthly?: unknown;
  titles?: unknown;
  errors?: Record<string, unknown>;
  /** Respostas que nunca chegam (empresa B carregando). */
  hang?: readonly string[];
}

function serve(scenario: Scenario = {}) {
  calls = [];
  routeApi(mocked, {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query ?? {};
      calls.push({ path, query });
      if (scenario.hang?.includes(path)) return new Promise(() => undefined);
      if (scenario.errors?.[path]) throw scenario.errors[path];
      if (path === "/api/finance/balances") return ok(scenario.balances ?? BALANCES);
      if (path === "/api/finance/cash-flow") return ok(query.granularity === "dia" ? (scenario.daily ?? dailyFlow()) : (scenario.monthly ?? monthlyFlow()));
      if (path === "/api/finance/titles") return ok(scenario.titles ?? overduePage());
      throw new Error(`GET inesperado ${path}`);
    },
  });
}

function providers(client: QueryClient, children: React.ReactNode) {
  return <QueryClientProvider client={client}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>;
}

function mount(ui: React.ReactElement = <FinanceAnswers phase="F3" />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(providers(client, ui));
  return { ...view, rerenderSame: () => view.rerender(providers(client, ui)) };
}

const card = (name: RegExp | string) => screen.findByRole("article", { name });

beforeEach(() => {
  accessState.options = {};
  tenantState.id = "empresa-a";
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-09T15:00:00.000Z") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Início financeiro — as quatro respostas", () => {
  it("com o cenário fixo: saldo de hoje R$ 1.058,27, vindo do saldo por conta do servidor", async () => {
    serve();
    mount();
    const saldo = await card("Saldo de hoje");
    expect(await within(saldo).findByText("R$ 1.058,27")).toBeInTheDocument();
    expect(within(saldo).getByRole("link", { name: "Ver contas bancárias" })).toHaveAttribute("href", "/dashboard/bancos");
    expect(callsTo("/api/finance/balances")).toHaveLength(1);
  });

  it("'O mês fecha no azul?' responde Sim com o número e o link de onde veio", async () => {
    serve();
    mount();
    const mes = await card("O mês fecha no azul?");
    expect(await within(mes).findByText("Sim")).toBeInTheDocument();
    expect(within(mes).getByText(/Sobram R\$ 58,27 no mês/)).toBeInTheDocument();
    expect(within(mes).getByText(/entra R\$ 408,27, sai R\$ 350,00/)).toBeInTheDocument();
    expect(within(mes).getByText(/Saldo previsto no fim do mês: R\$ 1\.058,27/)).toBeInTheDocument();
    expect(within(mes).getByRole("link", { name: "Ver o fluxo de caixa" })).toHaveAttribute("href", "/dashboard/fluxo-e-dre?aba=fluxo");
    expect(callsTo("/api/finance/cash-flow").find((call) => call.query.granularity === "mes")!.query).toEqual({ from: "2026-12", to: "2026-12", granularity: "mes" });
  });

  it("no vermelho: responde Não, com a falta em reais e sem depender só da cor", async () => {
    serve({ monthly: monthlyFlow({}, { plannedOutCents: 100_000, closingProjectedCents: 5_827 }) });
    mount();
    const mes = await card("O mês fecha no azul?");
    expect(await within(mes).findByText("Não")).toBeInTheDocument();
    expect(within(mes).getByText(/Faltam R\$ 941,73 no mês/)).toBeInTheDocument();
  });

  it("o atrasado fica fora da conta do mês, e a tela diz isso com os valores", async () => {
    serve({ monthly: monthlyFlow({ overdue: { inCents: 135_050, outCents: 9_000 } }) });
    mount();
    const mes = await card("O mês fecha no azul?");
    expect(await within(mes).findByText(/Fora desta conta: R\$ 1\.350,50 vencidos a receber e R\$ 90,00 vencidos a pagar/)).toBeInTheDocument();
  });

  it("'Entra e sai em 7 e 30 dias' mostra o previsto e liga ao Financeiro já filtrado", async () => {
    serve();
    mount();
    const quadro = await card("Entra e sai em 7 e 30 dias");
    const sete = await within(quadro).findByRole("listitem", { name: "Em 7 dias" });
    expect(sete).toHaveTextContent("Entra R$ 400,00");
    expect(sete).toHaveTextContent("Sai R$ 120,00");
    const trinta = within(quadro).getByRole("listitem", { name: "Em 30 dias" });
    expect(trinta).toHaveTextContent("Entra R$ 650,00");
    expect(trinta).toHaveTextContent("Sai R$ 200,00");
    expect(within(quadro).getByRole("link", { name: "Ver o que entra" })).toHaveAttribute("href", "/dashboard/financeiro?aba=receber&situacao=aberta");
    expect(within(quadro).getByRole("link", { name: "Ver o que sai" })).toHaveAttribute("href", "/dashboard/financeiro?aba=pagar&situacao=aberta");
    expect(callsTo("/api/finance/cash-flow").find((call) => call.query.granularity === "dia")!.query).toEqual({ from: TODAY, to: "2027-01-07", granularity: "dia" });
  });

  it("'Quem está atrasado' lista até 5 com valor e dias, do mais antigo, cada um levando ao título", async () => {
    serve();
    mount();
    const atrasados = await card("Quem está atrasado");
    const lista = await within(atrasados).findByRole("list", { name: "Maiores atrasos a receber" });
    const items = within(lista).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Maria Souza");
    expect(items[0]).toHaveTextContent("R$ 400,00");
    expect(items[0]).toHaveTextContent("15 dias de atraso");
    expect(items[1]).toHaveTextContent("8 dias de atraso");
    expect(items[2]).toHaveTextContent("Aluguel da sala 2");
    expect(items[2]).toHaveTextContent("R$ 800,50");
    expect(within(items[0]!).getByRole("link")).toHaveAttribute("href", expect.stringMatching(/^\/dashboard\/financeiro\?aba=receber&registro=d0000000/));
    expect(within(atrasados).getByText("Total atrasado: R$ 1.350,50")).toBeInTheDocument();
    expect(within(atrasados).getByRole("link", { name: "Ver todos os atrasados" })).toHaveAttribute("href", "/dashboard/financeiro?aba=receber&situacao=vencida");
    expect(callsTo("/api/finance/titles")[0]!.query).toMatchObject({ direction: "receber", status: "vencida", page: 1, pageSize: 5 });
  });

  it("com mais de 5 atrasados diz quantos ficaram de fora", async () => {
    const many = Array.from({ length: 5 }, (_, index) => overdueTitle({ partyName: `Cliente ${index + 1}`, openCents: 10_000 }));
    serve({ titles: overduePage(many, { total: 9, totals: { amountCents: 90_000, paidCents: 0, openCents: 90_000, overdueCents: 90_000 } }) });
    mount();
    const atrasados = await card("Quem está atrasado");
    expect(await within(atrasados).findByText("Total atrasado: R$ 900,00")).toBeInTheDocument();
    expect(within(atrasados).getByText("e mais 4 atrasados")).toBeInTheDocument();
  });

  it("ninguém atrasado é uma boa notícia, não um erro", async () => {
    serve({ titles: overduePage([]) });
    mount();
    const atrasados = await card("Quem está atrasado");
    expect(await within(atrasados).findByText("Ninguém está atrasado.")).toBeInTheDocument();
  });
});

describe("fase, permissão e ramo", () => {
  it("antes da virada para a F3 não aparece nada e o servidor nem é consultado", async () => {
    serve();
    const { container } = mount(<FinanceAnswers phase="F2" />);
    expect(container).toBeEmptyDOMElement();
    expect(calls).toHaveLength(0);
  });

  it("vendedor sem acesso ao financeiro não vê cartão nenhum e nada é pedido", async () => {
    accessState.options = { allow: ["sales", "customers"] };
    serve();
    const { container } = mount();
    expect(container).toBeEmptyDOMElement();
    expect(calls).toHaveLength(0);
  });

  it("só contas a receber: vê só 'Quem está atrasado' (saldo e fluxo pedem as contas bancárias)", async () => {
    accessState.options = { allow: ["finance_receivables"] };
    serve();
    mount();
    expect(await card("Quem está atrasado")).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Saldo de hoje" })).toBeNull();
    expect(screen.queryByRole("article", { name: "O mês fecha no azul?" })).toBeNull();
    expect(screen.queryByRole("article", { name: /Entra e sai/ })).toBeNull();
    expect(callsTo("/api/finance/balances")).toHaveLength(0);
    expect(callsTo("/api/finance/cash-flow")).toHaveLength(0);
  });

  it("só contas bancárias: números sem os links para telas que a pessoa não pode abrir", async () => {
    accessState.options = { allow: ["bank_accounts"] };
    serve();
    mount();
    const quadro = await card("Entra e sai em 7 e 30 dias");
    await within(quadro).findByRole("listitem", { name: "Em 7 dias" });
    expect(within(quadro).queryByRole("link", { name: "Ver o que entra" })).toBeNull();
    expect(within(quadro).queryByRole("link", { name: "Ver o que sai" })).toBeNull();
    const mes = await card("O mês fecha no azul?");
    expect(await within(mes).findByText("Sim")).toBeInTheDocument();
    expect(within(mes).queryByRole("link", { name: "Ver o fluxo de caixa" })).toBeNull();
    expect(screen.queryByRole("article", { name: "Quem está atrasado" })).toBeNull();
    expect(callsTo("/api/finance/titles")).toHaveLength(0);
  });

  it("perfil que vê só parte: aviso no cartão e nos números", async () => {
    serve({ balances: { ...BALANCES, partial: true } });
    mount();
    const saldo = await card("Saldo de hoje");
    expect(await within(saldo).findByText("Você vê só parte das contas")).toBeInTheDocument();
  });
});

describe("estados: carregando, vazio, erro e sem permissão", () => {
  it("carregando mostra esqueleto marcado como ocupado", async () => {
    serve({ hang: ["/api/finance/balances", "/api/finance/titles"] });
    mount();
    const saldo = await card("Saldo de hoje");
    expect(saldo).toHaveAttribute("aria-busy", "true");
    expect(within(saldo).getByLabelText("Carregando valor")).toBeInTheDocument();
  });

  it("sem nenhuma conta bancária: diz o que fazer, com o caminho", async () => {
    serve({ balances: BALANCES_EMPTY });
    mount();
    const saldo = await card("Saldo de hoje");
    expect(await within(saldo).findByText("Nenhuma conta bancária cadastrada.")).toBeInTheDocument();
    expect(within(saldo).getByRole("link", { name: "Cadastrar conta bancária" })).toHaveAttribute("href", "/dashboard/bancos?novo=conta");
  });

  it("sem permissão para cadastrar conta, o vazio não oferece o botão", async () => {
    accessState.options = { denyActions: [["bank_accounts", "create"]] };
    serve({ balances: BALANCES_EMPTY });
    mount();
    const saldo = await card("Saldo de hoje");
    expect(await within(saldo).findByText("Nenhuma conta bancária cadastrada.")).toBeInTheDocument();
    expect(within(saldo).queryByRole("link", { name: "Cadastrar conta bancária" })).toBeNull();
  });

  it("erro de um cartão mostra a mensagem do servidor e 'Tentar de novo' recarrega só ele", async () => {
    const user = userEvent.setup();
    serve({ errors: { "/api/finance/titles": apiError(500, "FINANCE_TITLES_FAILED", "Não foi possível ler os títulos agora.") } });
    mount();
    const atrasados = await card("Quem está atrasado");
    expect(await within(atrasados).findByRole("alert")).toHaveTextContent("Não foi possível ler os títulos agora.");
    const before = { balances: callsTo("/api/finance/balances").length, titles: callsTo("/api/finance/titles").length };
    await user.click(within(atrasados).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(callsTo("/api/finance/titles").length).toBe(before.titles + 1));
    expect(callsTo("/api/finance/balances").length).toBe(before.balances);
  });

  it("403 do servidor vira 'sem acesso' no cartão, sem botão de tentar de novo", async () => {
    serve({ errors: { "/api/finance/balances": apiError(403, "FORBIDDEN", "Sem permissão") } });
    mount();
    const saldo = await card("Saldo de hoje");
    expect(await within(saldo).findByText("Você não tem acesso a este número. Peça a quem administra a empresa.")).toBeInTheDocument();
    expect(within(saldo).queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  it("falha nunca vira zero: sem fluxo, o mês não responde Sim", async () => {
    serve({ errors: { "/api/finance/cash-flow": apiError(500, "CASH_FLOW_FAILED", "O fluxo não respondeu.") } });
    mount();
    const mes = await card("O mês fecha no azul?");
    expect(await within(mes).findByRole("alert")).toHaveTextContent("O fluxo não respondeu.");
    expect(within(mes).queryByText("Sim")).toBeNull();
    expect(within(mes).queryByText("Não")).toBeNull();
  });
});

describe("trocar de empresa", () => {
  it("nunca mostra o número da empresa anterior enquanto a nova carrega", async () => {
    serve();
    const view = mount();
    const saldo = await card("Saldo de hoje");
    expect(await within(saldo).findByText("R$ 1.058,27")).toBeInTheDocument();

    tenantState.id = "empresa-b";
    serve({ hang: ["/api/finance/balances", "/api/finance/titles", "/api/finance/cash-flow"] });
    view.rerenderSame();
    await waitFor(() => expect(screen.queryByText("R$ 1.058,27")).toBeNull());
    expect(screen.queryByText("Maria Souza")).toBeNull();
    expect(await card("Saldo de hoje")).toHaveAttribute("aria-busy", "true");
  });
});

describe("acessibilidade e celular", () => {
  it("axe sem violações com tudo carregado", async () => {
    serve();
    const { container } = mount();
    await screen.findByText("Total atrasado: R$ 1.350,50");
    await screen.findByText("Sim");
    await expectNoAxeViolations(container);
  });

  it("cada resposta é um cartão com título próprio dentro de uma seção nomeada, em uma coluna no celular", async () => {
    serve();
    mount();
    const section = await screen.findByRole("region", { name: "O financeiro hoje" });
    expect(within(section).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "Saldo de hoje", "Entra e sai em 7 e 30 dias", "Quem está atrasado", "O mês fecha no azul?",
    ]);
    const grid = section.querySelector("[data-answers-grid]")!;
    expect(grid.className).toContain("grid-cols-1");
    expect(grid.className).not.toMatch(/\bmin-w-/u);
  });

  it("todo link da tela é alcançável por teclado e tem nome", async () => {
    serve();
    mount();
    await screen.findByText("Total atrasado: R$ 1.350,50");
    for (const link of screen.getAllByRole("link")) {
      expect(link).toHaveAccessibleName();
      expect(link.getAttribute("tabindex")).not.toBe("-1");
    }
  });
});
