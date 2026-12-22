import { describe, expect, it } from "vitest";

import { BRANCH_PROFILES } from "@/app/modules/branch-profiles";
import type { DashboardSummaryDto } from "@/services/dashboard.service";
import { fakeAccess } from "@/test/access";

import { FINANCE_ANSWERS, FINANCE_ANSWER_IDS, HOME_CARDS, homeCardState, visibleFinanceAnswers, visibleHomeCards } from "./homeCards";

function summary(): DashboardSummaryDto {
  return {
    contractVersion: "2026-08-15",
    availability: "available",
    period: { from: "2026-07-16T12:00:00.000Z", to: "2026-08-15T12:00:00.000Z", timezone: "America/Sao_Paulo" },
    definitions: {},
    datasets: [],
    metrics: [
      { key: "receivables_open", value: 1200, unit: "BRL", status: "available", source: "finance" },
    ],
    revenue: [],
    attention: { items: [], total: 0 },
    commercialJourney: [
      { key: "sales", count: 3, value: 900, conversionFromPrevious: null, basis: "period", status: "available", source: "sales", href: "/dashboard/vendas" },
    ],
    financeOverview: {
      status: "available", received: 500, receivableForecast: 0, receivableOverdue: 0,
      payablesOpen: 300, expensesPaid: 200, netCashFlow: 300, projectedNetFlow: 0,
    },
    serviceOverview: {
      status: "available", awaitingTeamResponse: 2, inProgress: 1, unassigned: 0, aboveSla: 0,
      firstResponseAverageMinutes: 5, volumeByChannel: [], priorities: [],
    },
    operationOverview: { tasks: { status: "available", dueToday: 4, overdue: 0, open: 9 }, enabledOptionalModules: [] },
    recentActivity: { items: [], total: 0, page: 1, pageSize: 10, hasNextPage: false },
    generatedAt: "2026-08-15T12:00:00.000Z",
  };
}

const ok = (data: DashboardSummaryDto) => ({ isError: false, isLoading: false, data });

describe("cartões do Início (F1-F4)", () => {
  it("segue a ordem do ramo: serviços mostra agenda_hoje antes de caixa_hoje", () => {
    // Na F3 o cartão "Caixa" sai (o Saldo de hoje o substitui, F3-I8): a ordem do ramo é conferida na F2 e a agenda
    // continua na frente dos cartões de dinheiro na F3.
    const f2 = visibleHomeCards(BRANCH_PROFILES.servicos.homeCards, fakeAccess().can, new Set(), "F2").map((card) => card.id);
    expect(f2.indexOf("agenda_hoje")).toBeGreaterThanOrEqual(0);
    expect(f2.indexOf("agenda_hoje")).toBeLessThan(f2.indexOf("caixa_hoje"));
    const f3 = visibleHomeCards(BRANCH_PROFILES.servicos.homeCards, fakeAccess().can, new Set()).map((card) => card.id);
    expect(f3).not.toContain("caixa_hoje");
    expect(f3.indexOf("agenda_hoje")).toBeGreaterThanOrEqual(0);
    expect(f3.indexOf("agenda_hoje")).toBeLessThan(f3.indexOf("a_receber"));
  });

  it("sem view no recurso o cartão não aparece (vendedor sem finance_*)", () => {
    const can = fakeAccess({ allow: ["sales", "customers", "tasks", "calendar", "inbox"] }).can;
    const ids = visibleHomeCards(BRANCH_PROFILES.comercio.homeCards, can, new Set()).map((card) => card.id);
    expect(ids).not.toContain("a_receber");
    expect(ids).not.toContain("a_pagar");
    expect(ids).not.toContain("caixa_hoje");
    expect(ids).toContain("vendas_mes");
  });

  it("caixa exige receber e pagar: só um dos dois daria um saldo pela metade", () => {
    const can = fakeAccess({ allow: ["finance_receivables"] }).can;
    const ids = visibleHomeCards(BRANCH_PROFILES.comercio.homeCards, can, new Set()).map((card) => card.id);
    expect(ids).toEqual(["a_receber"]);
  });

  it("o servidor negou o dataset: o cartão some mesmo que o navegador ache que pode", () => {
    const ids = visibleHomeCards(BRANCH_PROFILES.comercio.homeCards, fakeAccess().can, new Set(["finance"])).map((card) => card.id);
    expect(ids).toEqual(["vendas_mes"]);
  });

  it("cartão sem fonte nesta fase não é anunciado (estoque baixo)", () => {
    const ids = visibleHomeCards(BRANCH_PROFILES.industria.homeCards, fakeAccess().can, new Set()).map((card) => card.id);
    expect(ids).not.toContain("estoque_baixo");
  });

  it("F5-H3: a partir da F5 o cartão 'Estoque' (servidor do estoque) substitui o 'Estoque baixo' do resumo — nunca dois do mesmo assunto", () => {
    expect(HOME_CARDS.estoque_baixo).toMatchObject({ availableFrom: "F5", supersededFrom: "F5" });
    for (const key of ["industria", "comercio", "misto"] as const) {
      const ids = visibleHomeCards(BRANCH_PROFILES[key].homeCards, fakeAccess().can, new Set(), "F5").map((card) => card.id);
      expect(ids, key).not.toContain("estoque_baixo");
    }
    // Os outros cartões do ramo seguem iguais na F5.
    expect(visibleHomeCards(BRANCH_PROFILES.industria.homeCards, fakeAccess().can, new Set(), "F5").map((card) => card.id)).toEqual(["a_pagar", "a_receber", "vendas_mes"]);
  });

  it("todo cartão diz de onde vem o número e qual relógio usa", () => {
    for (const card of Object.values(HOME_CARDS)) {
      expect(card.source.length).toBeGreaterThan(10);
      expect(["period", "current"]).toContain(card.basis);
    }
  });

  it("lê o valor do agregado atual", () => {
    const data = summary();
    expect(homeCardState(HOME_CARDS.a_receber, ok(data))).toEqual({ status: "ok", value: 1200 });
    expect(homeCardState(HOME_CARDS.a_pagar, ok(data))).toEqual({ status: "ok", value: 300 });
    expect(homeCardState(HOME_CARDS.caixa_hoje, ok(data))).toEqual({ status: "ok", value: 300 });
    expect(homeCardState(HOME_CARDS.vendas_mes, ok(data))).toEqual({ status: "ok", value: 900 });
    expect(homeCardState(HOME_CARDS.agenda_hoje, ok(data))).toEqual({ status: "ok", value: 4 });
    expect(homeCardState(HOME_CARDS.atendimentos_abertos, ok(data))).toEqual({ status: "ok", value: 3 });
  });

  it("falha do agregado vira indisponível, nunca zero", () => {
    expect(homeCardState(HOME_CARDS.a_receber, { isError: true, isLoading: false, data: undefined })).toEqual({ status: "indisponivel" });
    const unavailable = { ...summary(), availability: "unavailable" as const };
    expect(homeCardState(HOME_CARDS.a_receber, ok(unavailable))).toEqual({ status: "indisponivel" });
    const noFinance = summary();
    noFinance.financeOverview = { ...noFinance.financeOverview, status: "unavailable", payablesOpen: null, netCashFlow: null };
    noFinance.metrics = [{ key: "receivables_open", value: null, unit: "BRL", status: "unavailable", source: "finance" }];
    expect(homeCardState(HOME_CARDS.a_pagar, ok(noFinance))).toEqual({ status: "indisponivel" });
    expect(homeCardState(HOME_CARDS.caixa_hoje, ok(noFinance))).toEqual({ status: "indisponivel" });
    expect(homeCardState(HOME_CARDS.a_receber, ok(noFinance))).toEqual({ status: "indisponivel" });
    const noMetric = { ...summary(), metrics: [] };
    expect(homeCardState(HOME_CARDS.a_receber, ok(noMetric))).toEqual({ status: "indisponivel" });
  });

  it("zero de verdade aparece como zero", () => {
    const data = summary();
    data.financeOverview = { ...data.financeOverview, payablesOpen: 0 };
    expect(homeCardState(HOME_CARDS.a_pagar, ok(data))).toEqual({ status: "zero", value: 0 });
  });

  it("carregando não é zero nem indisponível", () => {
    expect(homeCardState(HOME_CARDS.a_pagar, { isError: false, isLoading: true, data: undefined })).toEqual({ status: "carregando" });
  });
});

describe("as quatro respostas do financeiro (F3-I8)", () => {
  it("são quatro, na ordem das perguntas do dono, cada uma com a fonte escrita", () => {
    expect(FINANCE_ANSWER_IDS).toEqual(["saldo_hoje", "entra_e_sai", "atrasados", "mes_no_azul"]);
    expect(FINANCE_ANSWER_IDS.map((id) => FINANCE_ANSWERS[id].title)).toEqual([
      "Saldo de hoje", "Entra e sai em 7 e 30 dias", "Quem está atrasado", "O mês fecha no azul?",
    ]);
    for (const id of FINANCE_ANSWER_IDS) expect(FINANCE_ANSWERS[id].source.length, id).toBeGreaterThan(20);
  });

  it("valem a partir da F3: antes da virada ninguém as vê, depois quem pode ver o financeiro vê", () => {
    const all = fakeAccess().can;
    expect(visibleFinanceAnswers(all, "F2")).toEqual([]);
    expect(visibleFinanceAnswers(all, "F3").map((answer) => answer.id)).toEqual(FINANCE_ANSWER_IDS);
  });

  it("cada resposta pede o recurso que o servidor exige (saldo e fluxo: contas bancárias; atrasados: contas a receber)", () => {
    expect(FINANCE_ANSWERS.saldo_hoje.access).toEqual(["bank_accounts"]);
    expect(FINANCE_ANSWERS.entra_e_sai.access).toEqual(["bank_accounts"]);
    expect(FINANCE_ANSWERS.mes_no_azul.access).toEqual(["bank_accounts"]);
    expect(FINANCE_ANSWERS.atrasados.access).toEqual(["finance_receivables"]);
  });

  it("vendedor (só vendas e clientes) não vê nenhuma; financeiro de contas a receber vê só os atrasados", () => {
    expect(visibleFinanceAnswers(fakeAccess({ allow: ["sales", "customers"] }).can, "F3")).toEqual([]);
    expect(visibleFinanceAnswers(fakeAccess({ allow: ["finance_receivables"] }).can, "F3").map((answer) => answer.id)).toEqual(["atrasados"]);
  });

  it("o cartão 'Caixa' do período sai na F3: o Saldo de hoje (conferido com o razão) responde melhor", () => {
    const cards = (phase: "F2" | "F3") => visibleHomeCards(BRANCH_PROFILES.comercio.homeCards, fakeAccess().can, new Set(), phase).map((card) => card.id);
    expect(cards("F2")).toContain("caixa_hoje");
    expect(cards("F3")).not.toContain("caixa_hoje");
    expect(cards("F3")).toEqual(expect.arrayContaining(["a_receber", "a_pagar", "vendas_mes"]));
  });
});
