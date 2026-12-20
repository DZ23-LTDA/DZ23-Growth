import { describe, expect, it } from "vitest";

import { apiError } from "@/test/parties";

import { purchaseErrorInfo } from "./api";

/*
 * JUNCAO-O11 (triagem O10, T11): o filtro dos recebimentos manuais em aberto do 409 (`details.openReceipts`) só aceita total como
 * centavos inteiros — `null` ou texto vindo do servidor não chega a `formatCents` (o recebimento continua na lista, sem total).
 */
describe("purchaseErrorInfo — recebimentos manuais em aberto (JUNCAO-O11, T11)", () => {
  it("total que não é centavos inteiros sai do item (o item fica); total inteiro fica", () => {
    const info = purchaseErrorInfo(apiError(409, "PURCHASE_XML_OPEN_MANUAL_RECEIPT", "Recebimento em aberto SINTETICO.", {
      openReceipts: [
        { id: "r1", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: 12_345 },
        { id: "r2", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: null },
        { id: "r3", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: "100" },
        { id: "r4", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null, totalCostCents: 1.5 },
        { id: "r5", confirmedAt: "2026-12-10T12:00:00.000Z", purchaseOrderId: null },
      ],
    }));
    expect(info.openReceipts.map((item) => item.id)).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    expect(info.openReceipts.map((item) => ("totalCostCents" in item ? item.totalCostCents : "sem total"))).toEqual([12_345, "sem total", "sem total", "sem total", "sem total"]);
  });
});