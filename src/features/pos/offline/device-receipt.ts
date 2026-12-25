import type { PosReceipt, ReceiptHeader, ReceiptPaper } from "../api";
import { readShiftContext } from "./device";
import { estimateOfflineTotal } from "./estimativa-offline";
import { scopeKeyOf, type PosDb } from "./idb";
import { OfflineBlockedError, type DevicePrint, type QueuedSale } from "./offline-queue";

/**
 * FIX-F6-FINAL (R-F6-45): comprovante da venda feita sem internet, montado só com o que está no aparelho.
 *   - o cabeçalho (empresa, documento, endereço e fuso) é guardado enquanto há internet, por terminal; sem ele a tela avisa, não inventa;
 *   - o nome do cliente e as observações ficam de fora: o aparelho não guarda o nome, e a observação pode ter CPF;
 *   - as vias são contadas no aparelho e registradas na trilha quando a venda é aceita, com a hora em que saíram.
 */
type Scope = { tenantId: string; companyId: string };

/** `pendingSend`: a venda ainda não chegou ao servidor. */
export type DeviceReceipt = PosReceipt & { pendingSend: boolean };

const headerKey = (scope: Scope, terminalId: string) => `${scopeKeyOf(scope)}:cabecalho:${terminalId.toLowerCase()}`;
const saleKey = (scope: Scope, clientSaleId: string) => `${scopeKeyOf(scope)}:${clientSaleId}`;

export async function saveReceiptHeader(db: PosDb, scope: Scope, terminalId: string, header: ReceiptHeader): Promise<void> {
  await db.put("estado", { key: headerKey(scope, terminalId), value: header });
}

export async function readDeviceReceipt(db: PosDb, scope: Scope, clientSaleId: string): Promise<DeviceReceipt | null> {
  const sale = await db.get<QueuedSale>("fila", saleKey(scope, clientSaleId));
  if (!sale) return null;
  const header = (await db.get<{ key: string; value: ReceiptHeader }>("estado", headerKey(scope, sale.terminalId)))?.value;
  if (!header) {
    throw new OfflineBlockedError("POS_RECEIPT_HEADER_UNKNOWN", "Os dados da empresa não estão guardados neste aparelho. O comprovante aparece quando a internet voltar.");
  }
  const shift = await readShiftContext(db, scope);
  const totalCents = estimateOfflineTotal(sale.items);
  return {
    ...header, saleId: sale.saleId ?? sale.clientSaleId, status: "concluida", soldAt: sale.soldAt, offline: true, pendingSend: sale.state !== "aceita" && sale.state !== "pendencia_estoque",
    operator: shift?.shiftId === sale.shiftId ? shift.operatorName : null, vendor: sale.vendor ?? null, client: null, clientHidden: false,
    items: sale.items.map((item) => ({ name: item.name, qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, discountCents: 0, totalCents: estimateOfflineTotal([item]) })),
    subtotalCents: totalCents, discountCents: 0, totalCents, payments: sale.payments.map((payment) => ({ ...payment, installments: null })), changeCents: sale.changeCents,
    observations: null, canceled: null, prints: sale.receiptPrints?.length ?? 0,
  };
}

/** Conta a via neste aparelho; o mesmo `printId` devolve a mesma via. */
export async function recordDevicePrint(db: PosDb, scope: Scope, clientSaleId: string, printId: string, paper: ReceiptPaper, at: Date = new Date()): Promise<number> {
  const sale = await db.get<QueuedSale>("fila", saleKey(scope, clientSaleId));
  if (!sale) throw new OfflineBlockedError("POS_RECEIPT_SALE_UNKNOWN", "Esta venda não está mais guardada neste aparelho: abra o comprovante pela lista de vendas.");
  const prints = sale.receiptPrints ?? [];
  const same = prints.findIndex((entry) => entry.printId === printId);
  if (same >= 0) return same + 1;
  await db.put("fila", { ...sale, receiptPrints: [...prints, { printId, paper, at: at.toISOString(), sent: false }] });
  return prints.length + 1;
}

/** Manda para a trilha as vias das vendas já aceitas, na ordem em que saíram. Falhou: para e tenta na próxima rodada. */
export async function sendDevicePrints(db: PosDb, sales: readonly QueuedSale[], send: (saleId: string, print: DevicePrint) => Promise<unknown>): Promise<void> {
  for (const sale of sales) {
    for (const print of sale.saleId ? sale.receiptPrints ?? [] : []) {
      if (print.sent) continue;
      try {
        await send(sale.saleId!, print);
      } catch {
        return;
      }
      const current = await db.get<QueuedSale>("fila", sale.id);
      if (current) await db.put("fila", { ...current, receiptPrints: (current.receiptPrints ?? []).map((entry) => (entry.printId === print.printId ? { ...entry, sent: true } : entry)) });
    }
  }
}
