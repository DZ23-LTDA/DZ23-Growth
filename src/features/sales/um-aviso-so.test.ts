import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateCatalogItem } from "@/features/catalog/api";
import { putApprovalPolicies, putDunningPolicy } from "@/features/finance-settings/api";
import { replacePriceListItems, updatePriceList } from "@/features/pricing/api";
import { onGlobalApiError } from "@/lib/http/errorEvents";

import { activateContract, cancelSalesDocument, convertSalesDocument, editContractAdjustment, invoiceSalesOrder, rejectContractAdjustment, setQuoteStatus, updateSalesDocument } from "./api";

/**
 * J2-D12: quando o servidor recusa porque o registro mudou (409), a própria tela explica o que aconteceu. O aviso geral do canto, com
 * código e "Atualize a tela", não pode aparecer por cima. Aqui o cliente HTTP é o de verdade; só a rede é falsa.
 */
const heard = vi.fn();
let stop: () => void;

beforeEach(() => {
  heard.mockReset();
  stop = onGlobalApiError(heard);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: false, error: { code: "MUDOU_CHANGED", message: "Mudou depois que você abriu." } }), { status: 409, headers: { "content-type": "application/json" } })));
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
});

const V = "2026-12-23T10:00:00.000001Z";
const CALLS: Array<[string, () => Promise<unknown>]> = [
  ["editar o reajuste do contrato", () => editContractAdjustment("c", "a", 500, { version: V, adjustmentVersion: V })],
  ["recusar o reajuste do contrato", () => rejectContractAdjustment("c", "a", { version: V, adjustmentVersion: V })],
  ["ativar o contrato", () => activateContract("c", V)],
  ["salvar o orçamento", () => updateSalesDocument("d", { version: V })],
  ["converter o orçamento", () => convertSalesDocument("d", { to: "venda", idempotencyKey: "chave_12345", version: V })],
  ["faturar o pedido", () => invoiceSalesOrder("d", { idempotencyKey: "chave_12345", version: V })],
  ["marcar como enviado", () => setQuoteStatus("d", "enviado", V)],
  ["salvar o item", () => updateCatalogItem("i", { version: V })],
  ["salvar a tabela de preço", () => updatePriceList("l", { version: V })],
  ["trocar os preços da tabela", () => replacePriceListItems("l", [], V)],
  ["salvar a régua", () => putDunningPolicy({ version: V, active: true, quietStart: "08:00", quietEnd: "20:00", allowSunday: false, whatsappTemplateName: null, whatsappTemplateLanguage: "pt_BR", steps: [] })],
  ["salvar as alçadas", () => putApprovalPolicies([], V)],
];

describe("registro que mudou no meio: um aviso só, na própria tela", () => {
  it.each(CALLS)("%s", async (_name, call) => {
    await expect(call()).rejects.toMatchObject({ httpStatus: 409, message: "Mudou depois que você abriu." });
    expect(heard).not.toHaveBeenCalled();
  });

  it("controle: o aviso geral continua valendo para quem não explica na tela", async () => {
    await expect(cancelSalesDocument("d", "SINTETICO")).rejects.toMatchObject({ httpStatus: 409 });
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
