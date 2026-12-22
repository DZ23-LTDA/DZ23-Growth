import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { hojeNoFuso } from "@/lib/date-br";
import { ApiError } from "@/lib/http/ApiError";

import {
  cancelPayout,
  commissionErrorInfo,
  commissionRuleLabel,
  createPayout,
  defaultPeriod,
  getCommissionSummary,
  listCommissions,
  seesOnlyOwnCommissions,
  type CommissionEntry,
} from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const mocked = api as unknown as { get: ReturnType<typeof vi.fn>; post: ReturnType<typeof vi.fn> };

function entry(over: Partial<CommissionEntry> = {}): CommissionEntry {
  return {
    id: "e1", saleId: "s1", saleNumber: 42, saleIssueDate: "2026-12-01", saleItemId: "i1", itemId: "p1",
    salespersonId: "v1", ruleId: "r1", kind: "comissao", baseMode: "faturamento", baseCents: 100_000, percentBp: 1000,
    amountCents: 10_000, ownerId: "u-v1", reversedEntryId: null, paidCents: 0, status: "prevista",
    createdAt: "", updatedAt: "", releasedCents: 10_000, payableCents: 10_000, ...over,
  };
}

function apiError(status: number, serverCode: string, message: string) {
  return new ApiError({ code: status === 403 ? "forbidden" : status === 409 ? "conflict" : "validation", httpStatus: status, message, details: { serverCode } });
}

beforeEach(() => {
  mocked.get.mockReset();
  mocked.post.mockReset();
});

describe("API de comissões (F2-G6)", () => {
  it("lista com filtros só quando preenchidos e devolve itens e total", async () => {
    mocked.get.mockResolvedValue({ success: true, data: { items: [entry()], total: 1, page: 2, pageSize: 20 } });
    const result = await listCommissions({ from: "2026-12-01", to: "2026-12-31", salespersonId: "", page: 2, pageSize: 20 });
    expect(mocked.get).toHaveBeenCalledWith("/api/commissions", { query: { from: "2026-12-01", to: "2026-12-31", page: 2, pageSize: 20 } });
    expect(result.total).toBe(1);
    expect(result.items[0]?.saleNumber).toBe(42);
  });

  it("resumo pede o período e devolve linhas e totais", async () => {
    mocked.get.mockResolvedValue({ success: true, data: { items: [], totals: { expectedCents: 0, releasedCents: 0, paidCents: 0, payableCents: 0 } } });
    const summary = await getCommissionSummary({ from: "2026-12-01", to: "2026-12-31" });
    expect(mocked.get).toHaveBeenCalledWith("/api/commissions/summary", { query: { from: "2026-12-01", to: "2026-12-31" } });
    expect(summary.totals.payableCents).toBe(0);
  });

  it("pagamento manda idempotencyKey no corpo e no cabeçalho", async () => {
    mocked.post.mockResolvedValue({ success: true, data: { payout: { id: "pg1", totalCents: 5000, payableRecordId: "fin-1" } } });
    const payout = await createPayout({ salespersonId: "v1", from: "2026-12-01", to: "2026-12-31", dueDate: "2026-12-10" }, "comissao-pagamento_abc12345");
    expect(mocked.post).toHaveBeenCalledWith(
      "/api/commissions/payouts",
      { salespersonId: "v1", from: "2026-12-01", to: "2026-12-31", dueDate: "2026-12-10", idempotencyKey: "comissao-pagamento_abc12345" },
      { idempotencyKey: "comissao-pagamento_abc12345" },
    );
    expect(payout.payableRecordId).toBe("fin-1");
  });

  it("cancelar pagamento chama a rota do id", async () => {
    mocked.post.mockResolvedValue({ success: true, data: { payout: { id: "pg/1", status: "cancelado" } } });
    await cancelPayout("pg/1");
    expect(mocked.post).toHaveBeenCalledWith("/api/commissions/payouts/pg%2F1/cancel", {});
  });

  it("só os seus: dono e concessão livre veem todas; ownOnly ou sem acesso conhecido, só as próprias", () => {
    expect(seesOnlyOwnCommissions({ isOwner: true, grants: [] })).toBe(false);
    expect(seesOnlyOwnCommissions({ isOwner: false, grants: [{ resource: "commissions", actions: ["view", "approve"], ownOnly: false }] })).toBe(false);
    expect(seesOnlyOwnCommissions({ isOwner: false, grants: [{ resource: "commissions", actions: ["view"], ownOnly: true }] })).toBe(true);
    expect(seesOnlyOwnCommissions(null)).toBe(true);
  });

  it("descreve a regra aplicada em português", () => {
    const rules = [
      { id: "r1", scope: "item" as const },
      { id: "r2", scope: "geral" as const },
      { id: "r3", scope: "categoria" as const },
    ];
    expect(commissionRuleLabel(entry(), rules)).toBe("Regra: item, 10 %");
    expect(commissionRuleLabel(entry({ ruleId: "r2", percentBp: 500 }), rules)).toBe("Regra: geral, 5 %");
    expect(commissionRuleLabel(entry({ ruleId: "r3", percentBp: 525 }), rules)).toBe("Regra: categoria, 5,25 %");
    expect(commissionRuleLabel(entry({ ruleId: null, percentBp: 450 }), rules)).toBe("Regra: padrão do vendedor, 4,5 %");
    expect(commissionRuleLabel(entry({ ruleId: "sumiu" }), rules)).toBe("Regra: 10 %");
    expect(commissionRuleLabel(entry({ kind: "estorno", amountCents: -5000 }), rules)).toBe("Estorno de comissão já paga");
  });

  it("erros viram mensagem com próxima ação", () => {
    expect(commissionErrorInfo(apiError(422, "COMMISSION_NOTHING_TO_PAY", "Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas.")))
      .toMatchObject({ serverCode: "COMMISSION_NOTHING_TO_PAY", nothingToPay: true, message: "Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas." });
    expect(commissionErrorInfo(apiError(409, "COMMISSION_PAYOUT_PARTIALLY_PAID", "O título deste pagamento já tem valor pago no Financeiro. Estorne a baixa lá primeiro e depois cancele o pagamento.")))
      .toMatchObject({ financeAction: true });
    expect(commissionErrorInfo(apiError(403, "ACCESS_OWN_ONLY", "x")).message).toBe("Você só pode pagar as suas próprias comissões.");
    expect(commissionErrorInfo(apiError(403, "ACCESS_ACTION_DENIED", "x")).message).toBe("O seu perfil de acesso não permite pagar comissões. Peça a quem administra a empresa.");
    expect(commissionErrorInfo(new ApiError({ code: "network", message: "" })).message).toBe("Sem conexão com o servidor. Confira a internet e tente de novo.");
  });

  it("período padrão: do dia 1º do mês até hoje (Brasília)", () => {
    expect(defaultPeriod(hojeNoFuso("America/Sao_Paulo", new Date("2026-12-15T15:00:00.000Z")))).toEqual({ from: "2026-12-01", to: "2026-12-15" });
    // 23h30 de 31/12 em Brasília ainda é dezembro.
    expect(defaultPeriod(hojeNoFuso("America/Sao_Paulo", new Date("2027-01-01T02:30:00.000Z")))).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });
});
