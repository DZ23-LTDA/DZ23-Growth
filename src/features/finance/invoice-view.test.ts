import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";

import type { TitleListItem, TitlesPage } from "./api";

const listTitles = vi.hoisted(() => vi.fn());
vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), listTitles }));

import { invoiceStatusOf, listInvoices, titleToInvoice } from "./invoice-view";

function item(patch: Partial<TitleListItem> = {}): TitleListItem {
  return {
    installmentId: "i-1", documentId: "d-1", direction: "receber", number: 1, installments: 1, partyId: "p-1", partyName: "Padaria Sol",
    description: "Mensalidade", documentNumber: null, competenceDate: "2026-12-01", dueDate: "2026-12-10", amountCents: 15_050, paidCents: 0,
    openCents: 15_050, status: "aberta", overdue: false, origin: "manual", originLabel: "Manual", documentStatus: "ativo",
    categoryIds: ["c-1"], categoryNames: ["Serviços"], costCenterIds: ["cc-1"], costCenterNames: ["Loja"], ownerId: "u-1",
    expectedBankAccountId: null, paymentMethod: null, dunningPaused: false, ...patch,
  };
}

const page = (items: TitleListItem[], total = items.length): TitlesPage => ({
  items, total, page: 1, pageSize: 200, totals: { amountCents: 0, paidCents: 0, openCents: 0, overdueCents: 0 }, partial: false,
});

beforeEach(() => { listTitles.mockReset(); });

describe("F3-C6: visão resumida das parcelas", () => {
  it("converte centavos em reais e traz pessoa, categoria e centro de custo", () => {
    expect(titleToInvoice(item())).toMatchObject({
      id: "i-1", customer: "Padaria Sol", amount: 150.5, openAmount: 150.5, status: "aberta", dueAt: "2026-12-10",
      direction: "receber", clientId: "p-1", category: "Serviços", costCenter: "Loja", costCenterId: "cc-1", origin: "manual",
    });
  });

  it("o atraso é do servidor: aberta e parcial atrasadas viram vencida; paga fica paga com a data do vencimento", () => {
    expect(invoiceStatusOf({ status: "aberta", overdue: true })).toBe("vencida");
    expect(invoiceStatusOf({ status: "parcial", overdue: true })).toBe("vencida");
    expect(invoiceStatusOf({ status: "parcial", overdue: false })).toBe("aberta");
    expect(invoiceStatusOf({ status: "cancelada", overdue: false })).toBe("cancelada");
    expect(invoiceStatusOf({ status: "renegociada", overdue: false })).toBe("cancelada");
    expect(titleToInvoice(item({ status: "paga", paidCents: 15_050, openCents: 0 }))).toMatchObject({ status: "paga", paidAt: "2026-12-10" });
  });

  it("parcela sem pessoa nem categoria não inventa campos", () => {
    const view = titleToInvoice(item({ partyId: null, partyName: null, categoryNames: [], costCenterNames: [], costCenterIds: [], origin: "venda" }));
    expect(view.customer).toBe("");
    expect(view).not.toHaveProperty("clientId");
    expect(view).not.toHaveProperty("category");
    expect(view.origin).toBe("ordem");
  });

  it("junta receber e pagar pelas rotas novas e segue as páginas até o total", async () => {
    listTitles.mockImplementation(async (params: { direction: string; page: number }) => {
      if (params.direction === "pagar") return page([item({ installmentId: "pg-1", direction: "pagar" })]);
      return params.page === 1 ? page([item({ installmentId: "r-1" })], 2) : page([item({ installmentId: "r-2" })], 2);
    });
    const rows = await listInvoices();
    expect(rows.map((row) => row.id)).toEqual(["r-1", "r-2", "pg-1"]);
    expect(listTitles).toHaveBeenCalledWith(expect.objectContaining({ direction: "receber", page: 2, pageSize: 200 }));
  });

  it("uma direção negada não derruba a outra; as duas negadas propagam o erro", async () => {
    const forbidden = new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão" });
    listTitles.mockImplementation(async (params: { direction: string }) => {
      if (params.direction === "pagar") throw forbidden;
      return page([item()]);
    });
    await expect(listInvoices()).resolves.toHaveLength(1);
    listTitles.mockRejectedValue(forbidden);
    await expect(listInvoices()).rejects.toBe(forbidden);
  });
});
