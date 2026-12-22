import type { Page, Route } from "@playwright/test";

import { divideRoundHalfEven } from "../../backend/shared/src/rounding";
import type { PosSale, SalePreview, Shift } from "../../src/features/pos/api";
import { F5_TERMINAL_ID } from "./f5-fixtures";

/**
 * FIX-O10D — o turno e a venda do Caixa da F5 (`/api/pos/v2/*`) na API simulada dos e2e antigos (F2), que nasceram antes de o Caixa
 * exigir turno aberto. A simulação padrão (`owner-session` + `f5-fixtures`) só responde leituras: terminal "Caixa 1 SINTETICO" e
 * nenhum turno aberto. Aqui o "servidor" simulado passa a abrir o turno (`POST /api/pos/v2/shifts`), devolvê-lo como o atual, dar a
 * prévia da venda e gravá-la (`POST /api/pos/v2/sales`), para o spec abrir o turno PELA TELA (helper `openShift`) como o caixa faz.
 * Só dado SINTETICO; nada sai da máquina. Os totais são os que este "servidor" devolve (o navegador continua sem fazer conta).
 *
 * Registre DEPOIS do `page.route` do próprio spec: o Playwright atende primeiro a rota registrada por último, e o que não for do
 * turno/venda volta (`fallback`) para a simulação do spec e, depois, para a do contexto.
 */
export interface PosSimCall { method: string; path: string; body: Record<string, unknown> | null }

export interface PosSim {
  /** Turno aberto pelo spec (`null` até abrir). */
  shift: Shift | null;
  sales: PosSale[];
}

const SHIFT_ID = "b2b2b2b2-0000-4000-8000-0000000000d1";
const STAMP = "2026-12-02T12:00:00.000Z";

type Body = Record<string, unknown>;

function intOf(body: Body, key: string): number {
  const value = body[key];
  return typeof value === "number" && Number.isInteger(value) ? value : 0;
}

function textOf(body: Body, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function itemsOf(body: Body): Array<{ productId: string; name: string; qtyMilli: number; unitPriceCents: number }> {
  const items = Array.isArray(body.items) ? body.items : [];
  return items.filter((item): item is Body => typeof item === "object" && item !== null).map((item) => ({
    productId: textOf(item, "productId") ?? "",
    name: textOf(item, "name") ?? "Produto SINTETICO",
    qtyMilli: intOf(item, "qtyMilli"),
    unitPriceCents: intOf(item, "unitPriceCents"),
  }));
}

/** Prévia do "servidor" simulado: preço × quantidade em centavos (meio-par, NBR 5891 — JUNCAO-O11, triagem O10 T10-7), menos o desconto. */
function previewOf(body: Body): SalePreview {
  const lines = itemsOf(body).map((item) => ({ productId: item.productId, totalCents: Number(divideRoundHalfEven(BigInt(item.unitPriceCents) * BigInt(item.qtyMilli), 1000n)), available: true }));
  const subtotalCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  const discountCents = intOf(body, "discountCents");
  return { subtotalCents, discountCents, totalCents: subtotalCents - discountCents, lines };
}

async function fulfill(route: Route, data: unknown) {
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "access-control-allow-origin": route.request().headers().origin ?? "*", "access-control-allow-credentials": "true" },
    body: JSON.stringify({ success: true, data }),
  });
}

/** Liga o turno e a venda simulados do Caixa na página; `log` recebe cada chamada atendida aqui (na ordem em que chegaram). */
export async function mockPosShiftAndSale(page: Page, apiUrl: string, log: PosSimCall[] = []): Promise<PosSim> {
  const sim: PosSim = { shift: null, sales: [] };
  await page.route(`${apiUrl}/api/pos/v2/**`, async (route) => {
    const request = route.request();
    const method = request.method();
    if (method === "OPTIONS") return route.fallback();
    const path = new URL(request.url()).pathname;
    const body = (() => { try { return (request.postDataJSON() as Body | null) ?? null; } catch { return null; } })();
    const record = () => log.push({ method, path, body });

    if (method === "GET" && path === "/api/pos/v2/shifts/current") {
      record();
      return fulfill(route, { shift: sim.shift });
    }
    if (method === "GET" && sim.shift && path === `/api/pos/v2/shifts/${sim.shift.id}`) {
      record();
      return fulfill(route, { shift: sim.shift, closing: null, divergenceAccepted: false, reopenPreviewHash: null, acceptDivergencePreviewHash: null });
    }
    if (method === "GET" && path === "/api/pos/v2/sales") {
      record();
      return fulfill(route, { items: sim.sales, nextCursor: null });
    }
    if (method === "POST" && path === "/api/pos/v2/shifts") {
      record();
      const input = body ?? {};
      sim.shift = {
        id: SHIFT_ID, terminalId: textOf(input, "terminalId") ?? F5_TERMINAL_ID, businessUnitId: null, operator: textOf(input, "operator") ?? "Operador SINTETICO",
        ownerId: "dono-a", status: "aberto", initialAmountCents: intOf(input, "initialAmountCents"), expectedAmountCents: null, informedAmountCents: null,
        differenceCents: null, version: 1, openedAt: STAMP, closedAt: null, closingSeq: 0,
      };
      return fulfill(route, { shift: sim.shift, replayed: false });
    }
    if (method === "POST" && path === "/api/pos/v2/sales/preview") {
      record();
      return fulfill(route, { preview: previewOf(body ?? {}) });
    }
    if (method === "POST" && path === "/api/pos/v2/sales") {
      record();
      const input = body ?? {};
      const preview = previewOf(input);
      const sale: PosSale = {
        id: `5a1e0000-0000-4000-8000-${String(sim.sales.length + 1).padStart(12, "0")}`, terminalId: textOf(input, "terminalId"), shiftId: textOf(input, "shiftId") ?? SHIFT_ID,
        businessUnitId: null, ownerId: "dono-a", clientId: textOf(input, "clientId"), vendor: textOf(input, "vendor"), observations: textOf(input, "observations"),
        items: itemsOf(input).map((item, index) => ({ ...item, discountCents: 0, totalCents: preview.lines[index]?.totalCents ?? 0, lotId: null, priceDivergenceCents: null, stockPending: false })),
        subtotalCents: preview.subtotalCents, discountCents: preview.discountCents, totalCents: preview.totalCents, changeCents: intOf(input, "changeCents"),
        payments: (Array.isArray(input.payments) ? input.payments : []).filter((entry): entry is Body => typeof entry === "object" && entry !== null)
          .map((entry) => ({ method: (textOf(entry, "method") ?? "dinheiro") as PosSale["payments"][number]["method"], amountCents: intOf(entry, "amountCents"), installments: null })),
        status: "concluida", createdAt: STAMP, createdBy: "dono-a", cancelReason: null, canceledAt: null, canceledBy: null, fiscal: { canIssue: false, reason: "Simulação SINTETICA" },
      };
      sim.sales.push(sale);
      return fulfill(route, { sale, replayed: false });
    }
    return route.fallback();
  });
  return sim;
}
