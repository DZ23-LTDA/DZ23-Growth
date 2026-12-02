import { describe, expect, it } from "vitest";

import { BRANCH_PROFILES } from "@/app/modules/branch-profiles";
import type { DashboardSummaryDto } from "@/services/dashboard.service";
import { fakeAccess } from "@/test/access";

import { HOME_CARDS, homeCardState, visibleHomeCards } from "./homeCards";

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
    const ids = visibleHomeCards(BRANCH_PROFILES.servicos.homeCards, fakeAccess().can, new Set()).map((card) => card.id);
    expect(ids.indexOf("agenda_hoje")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("agenda_hoje")).toBeLessThan(ids.indexOf("caixa_hoje"));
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
