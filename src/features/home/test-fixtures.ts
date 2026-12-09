/**
 * F3-I8 — cenário fixo do Início financeiro (dados sintéticos, empresa A).
 *
 * Cenário da J2: conta com saldo inicial R$ 1.000,00; receita de R$ 1.200,00 em 3 × R$ 400,00 (a 1ª paga com R$ 408,27); despesa de
 * R$ 350,00 paga. Hoje da empresa: 2026-12-09. Saldo de hoje R$ 1.058,27; no mês entrou R$ 408,27 e saiu R$ 350,00 (sobra R$ 58,27).
 */
import type { CashFlowReport, CashFlowRow } from "@/features/finance-reports/api";
import type { TitleListItem, TitlesPage } from "@/features/finance/api";

export const TODAY = "2026-12-09";
export const ITAU_ID = "11111111-1111-4111-8111-111111111111";
export const CAIXA_ID = "22222222-2222-4222-8222-222222222222";

export const BALANCES = {
  accounts: [
    { bankAccountId: ITAU_ID, name: "Itaú Empresa", kind: "corrente", balanceCents: 105_827, asOf: TODAY, lastEntryAt: "2026-12-09" },
    { bankAccountId: CAIXA_ID, name: "Caixa da loja", kind: "caixa", balanceCents: 0, asOf: TODAY, lastEntryAt: null },
  ],
  totalCents: 105_827,
  partial: false,
};

export const BALANCES_EMPTY = { accounts: [], totalCents: 0, partial: false };

function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Um dia do fluxo diário (sem realizado; só o previsto interessa ao Início). */
function dayRow(period: string, plannedInCents = 0, plannedOutCents = 0): CashFlowRow {
  return {
    period, openingCents: 105_827, realizedInCents: 0, realizedOutCents: 0, plannedInCents, plannedOutCents,
    closingRealizedCents: 105_827, closingProjectedCents: 105_827 + plannedInCents - plannedOutCents,
  };
}

/**
 * Fluxo diário de hoje a hoje + `days` dias. Previsto: entra R$ 400,00 em 10/12 (dia 1) e R$ 250,00 em 20/12 (dia 11);
 * sai R$ 120,00 em 15/12 (dia 6) e R$ 80,00 em 05/01 (dia 27). Dentro de 7 dias: entra R$ 400,00 e sai R$ 120,00.
 * Dentro de 30 dias: entra R$ 650,00 e sai R$ 200,00.
 */
export function dailyFlow(overrides: Partial<CashFlowReport> = {}, days = 30): CashFlowReport {
  const planned: Record<string, [number, number]> = {
    "2026-12-10": [40_000, 0],
    "2026-12-15": [0, 12_000],
    "2026-12-20": [25_000, 0],
    "2027-01-05": [0, 8_000],
    // Fora da janela de 30 dias: nunca entra na conta.
    "2027-01-08": [99_999, 99_999],
  };
  const rows: CashFlowRow[] = [];
  for (let offset = 0; offset < days; offset += 1) {
    const period = addDays(TODAY, offset);
    const [inCents, outCents] = planned[period] ?? [0, 0];
    rows.push(dayRow(period, inCents, outCents));
  }
  return {
    granularity: "dia", from: TODAY, to: addDays(TODAY, days - 1), rows,
    overdue: { inCents: 0, outCents: 0 }, partial: false, ledgerCheck: { ledgerCashCents: 5_827, differenceCents: 0 },
    ...overrides,
  };
}

/** Mês de dezembro: realizado R$ 408,27 / R$ 350,00; nada previsto (as parcelas de R$ 400,00 caem em janeiro e fevereiro). */
export function monthlyFlow(overrides: Partial<CashFlowReport> = {}, rowOverrides: Partial<CashFlowRow> = {}): CashFlowReport {
  return {
    granularity: "mes", from: "2026-12", to: "2026-12",
    rows: [{
      period: "2026-12", openingCents: 100_000, realizedInCents: 40_827, realizedOutCents: 35_000, plannedInCents: 0, plannedOutCents: 0,
      closingRealizedCents: 105_827, closingProjectedCents: 105_827, ...rowOverrides,
    }],
    overdue: { inCents: 0, outCents: 0 }, partial: false, ledgerCheck: { ledgerCashCents: 5_827, differenceCents: 0 },
    ...overrides,
  };
}

let sequence = 0;
export function overdueTitle(overrides: Partial<TitleListItem> = {}): TitleListItem {
  sequence += 1;
  const id = `d0000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
  return {
    installmentId: `i0000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, documentId: id, direction: "receber", number: 1, installments: 1,
    partyId: null, partyName: "Maria Souza", description: "Mensalidade", documentNumber: null, competenceDate: "2026-11-01", dueDate: "2026-12-01",
    amountCents: 15_000, paidCents: 0, openCents: 15_000, status: "aberta", overdue: true, origin: "manual", originLabel: "Lançado à mão",
    documentStatus: "ativo", categoryIds: [], categoryNames: [], costCenterIds: [], costCenterNames: [], ownerId: "u1",
    expectedBankAccountId: null, paymentMethod: null, dunningPaused: false, paidOn: null, createdAt: "2026-11-01T12:00:00.000Z",
    ...overrides,
  };
}

/** Atrasados do cenário: o servidor entrega do vencimento mais antigo ao mais novo. */
export function overduePage(items: TitleListItem[] = [
  overdueTitle({ partyName: "Maria Souza", dueDate: "2026-11-24", openCents: 40_000, amountCents: 40_000 }),
  overdueTitle({ partyName: "Padaria Pão Quente", dueDate: "2026-12-01", openCents: 15_000 }),
  overdueTitle({ partyName: null, description: "Aluguel da sala 2", dueDate: "2026-12-07", openCents: 80_050, amountCents: 80_050 }),
], overrides: Partial<TitlesPage> = {}): TitlesPage {
  const overdueCents = items.reduce((sum, item) => sum + item.openCents, 0);
  return {
    items, total: items.length, page: 1, pageSize: 5,
    totals: { amountCents: overdueCents, paidCents: 0, openCents: overdueCents, overdueCents },
    partial: false,
    ...overrides,
  };
}
