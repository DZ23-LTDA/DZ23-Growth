import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient, restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError } from "@/test/parties";

import { CashFlowView } from "./CashFlowView";
import { CAIXA_ID, ITAU_ID, cashFlow } from "./test-fixtures";
import { serve, type Call } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

let calls: Call[] = [];
const cashFlowCalls = () => calls.filter((call) => call.path === "/api/finance/cash-flow");

beforeEach(() => {
  accessState.options = {};
});
afterEach(() => {
  restoreViewport();
  vi.restoreAllMocks();
});

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

const table = () => screen.findByRole("table", { name: /fluxo de caixa/i });

describe("Fluxo de caixa — o que o dono vê", () => {
  it("pede 6 meses em volta do 'hoje' da empresa (que vem do servidor) e mostra saldo, entradas, saídas e previsto", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    const grid = await table();

    expect(cashFlowCalls()[0]!.query).toEqual({ from: "2026-10", to: "2027-03", granularity: "mes" });

    const dezembro = within(grid).getByRole("row", { name: /dez\/2026/ });
    const cells = within(dezembro).getAllByRole("cell").map((cell) => cell.textContent);
    // saldo inicial, entradas, saídas, previstas (entrada/saída), saldo realizado, saldo projetado
    expect(cells).toEqual(["R$ 1.000,00", "R$ 408,27", "R$ 350,00", "R$ 0,00", "R$ 0,00", "R$ 1.058,27", "R$ 1.058,27"]);
    const janeiro = within(grid).getByRole("row", { name: /jan\/2027/ });
    expect(within(janeiro).getAllByRole("cell").map((cell) => cell.textContent)[3]).toBe("R$ 400,00");
  });

  it("resumo: saldo realizado e projetado no fim, com o selo 'Confere com os lançamentos'", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    const resumo = await screen.findByRole("region", { name: "Resumo do fluxo de caixa" });
    expect(within(resumo).getByText("R$ 1.058,27")).toBeInTheDocument();
    expect(within(resumo).getByText("R$ 1.858,27")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: /confere/i })).toHaveTextContent("Confere com os lançamentos");
  });

  it("diferença do razão aparece com o valor e o pedido de avisar o suporte", async () => {
    calls = serve(api, { cashFlow: cashFlow({ ledgerCheck: { ledgerCashCents: 5_827, differenceCents: 1_000 } }) });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByRole("alert", { name: /diferença/i })).toHaveTextContent("Diferença de R$ 10,00 — avise o suporte");
    expect(screen.queryByText("Confere com os lançamentos")).toBeNull();
  });

  it("atrasados ficam num bloco separado, com link para as contas vencidas", async () => {
    calls = serve(api, { cashFlow: cashFlow({ overdue: { inCents: 15_000, outCents: 3_000 } }) });
    renderWithClient(<CashFlowView />);
    const bloco = await screen.findByRole("region", { name: "Atrasados" });
    expect(within(bloco).getByText("R$ 150,00")).toBeInTheDocument();
    expect(within(bloco).getByText("R$ 30,00")).toBeInTheDocument();
    expect(within(bloco).getByRole("link", { name: /ver contas a receber atrasadas/i })).toHaveAttribute("href", "/dashboard/financeiro?aba=receber&situacao=vencida");
    expect(within(bloco).getByRole("link", { name: /ver contas a pagar atrasadas/i })).toHaveAttribute("href", "/dashboard/financeiro?aba=pagar&situacao=vencida");
    // atrasado não entra nas linhas de meses passados
    expect((await table()).textContent).not.toContain("R$ 150,00");
  });

  it("sem atrasados o bloco diz isso (não some)", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    expect(await screen.findByText("Nada atrasado.")).toBeInTheDocument();
  });

  it("perfil que vê só parte: aviso 'Você vê só parte da empresa'", async () => {
    calls = serve(api, { cashFlow: cashFlow({ partial: true }) });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByText("Você vê só parte da empresa")).toBeInTheDocument();
  });

  const ZERADO = { rows: [{ period: "2026-12", openingCents: 0, realizedInCents: 0, realizedOutCents: 0, plannedInCents: 0, plannedOutCents: 0, closingRealizedCents: 0, closingProjectedCents: 0 }], overdue: { inCents: 0, outCents: 0 } };

  it("FIX-TELAS2 item 11: período zerado mas parcial mantém o aviso 'Você vê só parte da empresa' (não vira 'Nada lançado')", async () => {
    calls = serve(api, { cashFlow: cashFlow({ ...ZERADO, partial: true }) });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByText("Você vê só parte da empresa")).toBeInTheDocument();
    expect(screen.queryByText("Nada lançado neste período")).toBeNull();
  });

  it("FIX-TELAS2 item 11: período zerado mas com diferença do razão mostra a diferença", async () => {
    calls = serve(api, { cashFlow: cashFlow({ ...ZERADO, ledgerCheck: { ledgerCashCents: 1_000, differenceCents: 1_000 } }) });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByRole("alert", { name: /diferença/i })).toHaveTextContent("Diferença de R$ 10,00 — avise o suporte");
    expect(screen.queryByText("Nada lançado neste período")).toBeNull();
  });

  it("a tabela do gráfico tem os mesmos números do gráfico (e o gráfico aponta para ela)", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    const grid = await table();
    const image = screen.getByRole("img", { name: /fluxo de caixa/i });
    expect(image).toHaveAttribute("aria-describedby", grid.id);
    const total = within(grid).getByRole("row", { name: /^total/i });
    expect(within(total).getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["R$ 1.000,00", "R$ 408,27", "R$ 350,00", "R$ 800,00", "R$ 0,00", "R$ 1.058,27", "R$ 1.858,27"]);
  });
});

describe("Fluxo de caixa — filtros", () => {
  it("Dia pede o fluxo diário do mês de hoje (de 01 a 31)", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    await table();
    await userEvent.click(screen.getByRole("button", { name: "Dia" }));
    await waitFor(() => expect(cashFlowCalls().at(-1)!.query).toEqual({ from: "2026-12-01", to: "2026-12-31", granularity: "dia" }));
    expect(screen.getByRole("button", { name: "Dia" })).toHaveAttribute("aria-pressed", "true");
  });

  it("trocar o período pede de novo; filtrar contas manda só as marcadas", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    await table();
    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2026-12" } });
    await waitFor(() => expect(cashFlowCalls().at(-1)!.query).toMatchObject({ from: "2026-12", to: "2027-03" }));

    await userEvent.click(screen.getByText(/^Contas/));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Caixa da loja" }));
    await waitFor(() => expect(cashFlowCalls().at(-1)!.query).toMatchObject({ bankAccountIds: ITAU_ID }));
    // a última conta marcada não se desmarca (o fluxo precisa de ao menos uma)
    expect(screen.getByRole("checkbox", { name: "Itaú Empresa" })).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox", { name: "Caixa da loja" }));
    await waitFor(() => expect(cashFlowCalls().at(-1)!.query).not.toHaveProperty("bankAccountIds"));
    expect(CAIXA_ID).toBeTruthy();
  });

  it("período grande demais: mostra a mensagem do servidor, sem esconder os filtros", async () => {
    calls = serve(api, { errors: { "GET /api/finance/cash-flow": apiError(422, "CASH_FLOW_RANGE_TOO_LARGE", "O fluxo mensal mostra até 36 meses. Escolha um período menor.") } });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByText("O fluxo mensal mostra até 36 meses. Escolha um período menor.")).toBeInTheDocument();
    expect(screen.getByLabelText("De")).toBeInTheDocument();
  });
});

describe("Fluxo de caixa — estados", () => {
  it("JUNCAO-W7: enquanto o dia da empresa não chega, o período fica travado (antes aceitava digitar e jogava fora); depois libera", async () => {
    calls = serve(api);
    renderWithClient(<CashFlowView />);
    expect(screen.getByLabelText("De")).toBeDisabled();
    expect(screen.getByLabelText("Até")).toBeDisabled();
    await table();
    expect(screen.getByLabelText("De")).toBeEnabled();
    expect(screen.getByLabelText("Até")).toBeEnabled();
    expect(screen.getByLabelText("De")).toHaveValue("2026-10");
  });

  it("carregando mostra o esqueleto", () => {
    calls = serve(api, { replies: { "GET /api/finance/cash-flow": () => new Promise(() => undefined) } });
    renderWithClient(<CashFlowView />);
    expect(screen.getAllByRole("status").some((el) => /carregando/i.test(el.textContent ?? "") || el.getAttribute("aria-busy") === "true")).toBe(true);
  });

  it("sem movimento no período: vazio com a próxima ação", async () => {
    const zero = cashFlow({ rows: cashFlow().rows.map((row) => ({ ...row, openingCents: 0, realizedInCents: 0, realizedOutCents: 0, plannedInCents: 0, plannedOutCents: 0, closingRealizedCents: 0, closingProjectedCents: 0 })), ledgerCheck: { ledgerCashCents: 0, differenceCents: 0 } });
    calls = serve(api, { cashFlow: zero });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByText("Nada lançado neste período")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /lançar uma conta/i })).toHaveAttribute("href", "/dashboard/financeiro");
  });

  it("erro do servidor: mensagem e 'Tentar de novo' que pede outra vez", async () => {
    let fail = true;
    calls = serve(api, { replies: { "GET /api/finance/cash-flow": () => { if (fail) throw apiError(500, "INTERNAL", "Algo deu errado."); return { success: true, data: cashFlow() }; } } });
    renderWithClient(<CashFlowView />);
    const retry = await screen.findByRole("button", { name: "Tentar de novo" });
    fail = false;
    await userEvent.click(retry);
    expect(await table()).toBeInTheDocument();
  });

  it("sem permissão (403): estado de acesso, sem tabela", async () => {
    calls = serve(api, { errors: { "GET /api/finance/cash-flow": apiError(403, "ACCESS_ACTION_DENIED", "O seu perfil não permite esta ação.") } });
    renderWithClient(<CashFlowView />);
    expect(await screen.findByText(/não vê o fluxo de caixa/i)).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("Fluxo de caixa — exportar, acessibilidade e celular", () => {
  it("Exportar CSV baixa a tabela com os mesmos números", async () => {
    calls = serve(api);
    const created: Blob[] = [];
    Object.assign(URL, { createObjectURL: (blob: Blob) => { created.push(blob); return "blob:fake"; }, revokeObjectURL: () => undefined });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    renderWithClient(<CashFlowView />);
    await table();
    await userEvent.click(screen.getByRole("button", { name: "Exportar CSV" }));
    expect(created).toHaveLength(1);
    const text = await readBlob(created[0]!);
    expect(text).toContain("Período;Saldo inicial;Entradas realizadas;Saídas realizadas;Entradas previstas;Saídas previstas;Saldo realizado;Saldo projetado");
    expect(text).toContain("dez/2026;1000,00;408,27;350,00;0,00;0,00;1058,27;1058,27");
  });

  it("sem violações de acessibilidade (axe)", async () => {
    calls = serve(api);
    const { container } = renderWithClient(<CashFlowView />);
    await table();
    await expectNoAxeViolations(container);
  });

  it("390 px: só a tabela rola na horizontal, com a primeira coluna fixa", async () => {
    setViewport(390);
    calls = serve(api);
    const { container } = renderWithClient(<CashFlowView />);
    const grid = await table();
    const scroller = grid.closest("[data-scroll-x]") as HTMLElement;
    expect(scroller).not.toBeNull();
    expect(scroller.className).toMatch(/overflow-x-auto/);
    const firstHeader = within(grid).getAllByRole("columnheader")[0]!;
    expect(firstHeader.className).toMatch(/sticky/);
    expect(firstHeader.className).toMatch(/left-0/);
    expect(within(grid).getAllByRole("rowheader")[0]!.className).toMatch(/sticky/);
    // nenhum outro bloco da tela pode alargar a página
    const wide = [...container.querySelectorAll<HTMLElement>("*")].filter((el) => /\bmin-w-\[(?:[6-9]\d\d|\d{4,})px\]/.test(el.className) && !el.closest("[data-scroll-x]"));
    expect(wide).toEqual([]);
  });
});
