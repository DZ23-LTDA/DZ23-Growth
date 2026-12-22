import type { Appointment } from "../../src/features/appointments/api";
import type { AbcReport, BalancesPage, LocationRow, MovementsPage, ReplenishmentReport, TurnoverReport } from "../../src/features/inventory/api";
import type { PurchaseOrder } from "../../src/features/purchases/api";
import type { PosTerminal, Shift } from "../../src/features/pos/api";
import type { ServiceOrder, ServiceOrderDetail } from "../../src/features/service-orders/api";
import {
  F5_SEED_LOCATION_ID,
  F5_SEED_PRODUCT_ID,
  F5_SEED_PURCHASE_ORDER_ID,
  F5_SEED_SERVICE_ORDER_ID,
  F5_SEED_SHIFT_ID,
} from "./f5-seed";

/**
 * F5-J1: dados fictícios da F5 na API simulada dos e2e (o "seed" das telas novas): um depósito, um produto com saldo e custo, um pedido de
 * compra, uma ordem de serviço e um turno de caixa já fechado. Tudo é dado SINTETICO de teste: nenhum valor é calculado aqui além do que
 * o servidor devolveria pronto (total, saldo, custo médio) e nada vai a um serviço de verdade. Dinheiro em centavos, quantidade em
 * milésimos. As ENTIDADES (depósito, saldo, pedido, terminal, turno, OS, agendamento) são tipadas com os tipos da própria camada de API
 * da tela, então mudar o formato delas quebra a compilação aqui; os envelopes (`{ items }`, `{ order }`, `{ orders, total, counts }`,
 * `{ appointments }`, `{ shift, closing }`) são literais e só as chaves principais são conferidas por `src/test/e2e-main-routes.test.ts`.
 */

export const F5_TERMINAL_ID = "11111111-0000-4000-8000-0000000000f5";
export const F5_CUSTOMER_PARTY_ID = "22222222-0000-4000-8000-0000000000f5";
export const F5_SUPPLIER_PARTY_ID = "33333333-0000-4000-8000-0000000000f5";
export const F5_TECHNICIAN_ID = "44444444-0000-4000-8000-0000000000f5";
const STAMP = "2026-12-10T12:00:00.000Z";

const LOCATION: LocationRow = {
  id: F5_SEED_LOCATION_ID, businessUnitId: null, name: "Depósito principal SINTETICO", code: "DEP1", isDefaultForSales: true, active: true,
};

const BALANCES: BalancesPage = {
  items: [{
    locationId: F5_SEED_LOCATION_ID, locationCode: "DEP1", businessUnitId: null, productId: F5_SEED_PRODUCT_ID, productName: "Produto P1 SINTETICO",
    unit: "UN", lotId: null, lotCode: null, expiresOn: null, onHandMilli: 10000, reservedMilli: 0, blockedMilli: 0, availableMilli: 10000,
    companyQtyMilli: 10000, belowMinimum: false, stockValueCents: 100000, averageUnitCost: "100.0000",
  }],
  page: 1, pageSize: 50, total: 1, costVisible: true,
};

const MOVEMENTS: MovementsPage = {
  items: [{
    id: "55555555-0000-4000-8000-0000000000f5", createdAt: STAMP, kind: "entry", origin: { kind: "saldo_inicial", id: "saldo-inicial-sintetico", lineId: null },
    productId: F5_SEED_PRODUCT_ID, locationId: F5_SEED_LOCATION_ID, lotId: null, inQtyMilli: 10000, outQtyMilli: 0, resultingCompanyQtyMilli: 10000,
    reversesMovementId: null, returnedMovementId: null, reason: "Saldo inicial SINTETICO", valueCents: 100000, resultingValueCents: 100000, averageUnitCost: "100.0000",
  }],
  nextCursor: null, costVisible: true,
};

const REPORT_HEADER = {
  generatedAt: STAMP, source: "razao", period: { from: "2026-11-11", to: "2026-12-10", days: 30, timeZone: "America/Sao_Paulo" },
  scope: { locationIds: [] as string[], wholeCompany: true }, costVisible: true, page: 1, pageSize: 50, total: 0,
};

const ABC: AbcReport = {
  ...REPORT_HEADER, basis: "valor", cuts: { aPpm: 800000, bPpm: 950000 }, summary: { A: { products: 0 }, B: { products: 0 }, C: { products: 0 }, totalConsumedValueCents: 0 }, items: [],
};
const TURNOVER: TurnoverReport = { ...REPORT_HEADER, valueBasis: "empresa", totals: null, items: [] };
const REPLENISHMENT: ReplenishmentReport = { ...REPORT_HEADER, limitsScope: "empresa", items: [] };

const PURCHASE_ORDER: PurchaseOrder = {
  id: F5_SEED_PURCHASE_ORDER_ID, number: "PC-0001", supplierPartyId: F5_SUPPLIER_PARTY_ID, businessUnitId: null, locationId: F5_SEED_LOCATION_ID, status: "aprovado",
  expectedOn: "2026-12-20", paymentTerms: { installments: [{ days: 30, percentPpm: 1_000_000 }] }, goodsCents: 100000, freightCents: 2000, insuranceCents: 0,
  otherCents: 0, discountCents: 0, totalCents: 102000,
  lines: [{
    id: "66666666-0000-4000-8000-0000000000f5", lineNo: 1, productId: F5_SEED_PRODUCT_ID, description: "Produto P1 SINTETICO", qtyMilli: 10000, purchaseUnit: "UN",
    conversionFactor4: 10000, unitPriceCents: 10000, discountCents: 0, ipiCents: 0, icmsStCents: 0, lineTotalCents: 100000, receivedQtyMilli: 0,
  }],
  quotationId: null, notes: null, version: 2, createdBy: "comprador-a", createdByName: "Comprador A", createdAt: STAMP, updatedAt: STAMP,
  submittedBy: "comprador-a", submittedAt: STAMP, approvedBy: "dono-a", approvedAt: STAMP, cancelledBy: null, cancelledAt: null, cancelReason: null,
};

const ORDER_STATUSES = ["rascunho", "aguardando_aprovacao", "aprovado", "parcialmente_recebido", "recebido", "cancelado"] as const;
const PURCHASE_COUNTERS = Object.fromEntries(ORDER_STATUSES.map((status) => [status, status === "aprovado" ? 1 : 0]));

const TERMINAL: PosTerminal = {
  id: F5_TERMINAL_ID, companyId: "empresa-a", businessUnitId: null, establishmentId: null, name: "Caixa 1 SINTETICO", code: "CX1", defaultLocationId: F5_SEED_LOCATION_ID,
  active: true, isLegacyDefault: false, createdAt: STAMP, updatedAt: STAMP,
};

const CLOSED_SHIFT: Shift = {
  id: F5_SEED_SHIFT_ID, terminalId: F5_TERMINAL_ID, businessUnitId: null, operator: "Operador A", ownerId: "caixa-a", status: "fechado", initialAmountCents: 10000,
  expectedAmountCents: 25000, informedAmountCents: 25000, differenceCents: 0, version: 4, openedAt: "2026-12-09T11:00:00.000Z", closedAt: "2026-12-09T21:00:00.000Z",
  closingSeq: 1, summary: { salesCount: 2, canceledCount: 0, totalSoldCents: 15000, averageTicketCents: 7500 },
};

const SERVICE_ORDER: ServiceOrder = {
  id: F5_SEED_SERVICE_ORDER_ID, number: "OS-0001", customerPartyId: F5_CUSTOMER_PARTY_ID, technicianMemberId: F5_TECHNICIAN_ID, vendorMemberId: null, businessUnitId: null,
  status: "aberta", equipment: { description: "Aparelho SINTETICO", serial: "SN-SINTETICO-1" }, reportedIssue: "Não liga (relato SINTETICO)", diagnosis: null,
  items: [
    { id: "77777777-0000-4000-8000-0000000000f5", kind: "peca", productId: F5_SEED_PRODUCT_ID, description: "Produto P1 SINTETICO", qtyMilli: 1000, unitPriceCents: 15000, discountCents: 0, totalCents: 15000, locationId: F5_SEED_LOCATION_ID },
    { id: "88888888-0000-4000-8000-0000000000f5", kind: "servico", productId: null, description: "Revisão SINTETICA", qtyMilli: 1000, unitPriceCents: 8000, discountCents: 0, totalCents: 8000, locationId: null },
  ],
  totalCents: 23000, version: 1, acceptanceRequired: false, acceptance: null, cancelReason: null, createdAt: STAMP, updatedAt: STAMP, createdBy: "dono-a",
};

const SERVICE_ORDER_DETAIL: ServiceOrderDetail = { ...SERVICE_ORDER, technicianName: "Lucas SINTETICO", checklist: [], photos: [] };

const SERVICE_ORDER_STATUS_KEYS = ["aberta", "agendada", "em_execucao", "aguardando_aceite", "concluida", "faturada", "cancelada"] as const;
const SERVICE_ORDER_COUNTS = Object.fromEntries(SERVICE_ORDER_STATUS_KEYS.map((status) => [status, status === "aberta" ? 1 : 0]));

/**
 * Agendamento SINTETICO que cai ao meio-dia (horário de Brasília) do dia de `from`: a agenda manda `from` = início do dia em Brasília
 * (03:00Z), e 03:00Z + 12 h = 15:00Z = 12:00 BRT, dentro do expediente; dura 1 h.
 */
function appointmentFor(from: string | null): Appointment {
  const start = from ? new Date(from) : new Date(STAMP);
  const startsAt = new Date(start.getTime() + 12 * 3_600_000).toISOString();
  const endsAt = new Date(start.getTime() + 13 * 3_600_000).toISOString();
  return {
    id: "99999999-0000-4000-8000-0000000000f5", professionalMemberId: F5_TECHNICIAN_ID, customerPartyId: F5_CUSTOMER_PARTY_ID, serviceOrderId: F5_SEED_SERVICE_ORDER_ID,
    businessUnitId: null, startsAt, endsAt, durationMin: 60, status: "agendado", type: "servico", title: "Visita SINTETICA", notes: null, opportunityId: null,
    outsideWorkingHours: false, version: 1, createdAt: STAMP, updatedAt: STAMP,
  };
}

/**
 * Resposta (o `data` do envelope) para as leituras da F5, ou `undefined` quando o caminho não é da F5 (a API simulada segue para as outras
 * respostas). Só GET. Empresa recém-criada, mais o que a F5 acrescenta: um depósito com saldo e custo, um pedido, uma OS e um turno fechado.
 */
export function f5FixtureFor(pathname: string, search: URLSearchParams): unknown {
  switch (pathname) {
    case "/api/inventory/v2/locations": return { items: [LOCATION] };
    case "/api/purchases/locations": return { items: [LOCATION] };
    case "/api/inventory/v2/balances": return BALANCES;
    case "/api/inventory/v2/movements": return MOVEMENTS;
    case "/api/inventory/v2/settings": return { settings: { reserveOnSalesOrder: false, expiryAlertDays: 30, version: 1 } };
    case "/api/inventory/v2/analytics/abc": return ABC;
    case "/api/inventory/v2/analytics/turnover": return TURNOVER;
    case "/api/inventory/v2/analytics/replenishment": return REPLENISHMENT;
    case "/api/purchases/orders": return { items: [PURCHASE_ORDER], total: 1, counters: PURCHASE_COUNTERS, partial: false };
    case `/api/purchases/orders/${F5_SEED_PURCHASE_ORDER_ID}`: return { order: PURCHASE_ORDER };
    case "/api/pos/v2/terminals": return { items: [TERMINAL] };
    case "/api/pos/v2/shifts/current": return { shift: null };
    case `/api/pos/v2/shifts/${F5_SEED_SHIFT_ID}`:
      return { shift: CLOSED_SHIFT, closing: { closingSeq: 1, lines: [{ method: "dinheiro", expectedCents: 25000, informedCents: 25000, differenceCents: 0, justification: null }] }, divergenceAccepted: false, reopenPreviewHash: null, acceptDivergencePreviewHash: null };
    case `/api/pos/v2/shifts/${F5_SEED_SHIFT_ID}/history`:
      return { shift: CLOSED_SHIFT, events: [], closings: [{ closingSeq: 1, lines: [{ method: "dinheiro", expectedCents: 25000, informedCents: 25000, differenceCents: 0, justification: null }] }] };
    case "/api/pos/v2/settings": return { settings: { offlineSalesEnabled: false, blindClosing: true, scaleLabelFormat: null, updatedAt: null } };
    case "/api/pos/v2/tef/connection": return { connection: { provider: "simulador", connected: true, simulator: true, message: "Simulador local (SINTETICO), sem cobrança de verdade." } };
    case "/api/service-orders":
      return { orders: [SERVICE_ORDER], total: 1, counts: SERVICE_ORDER_COUNTS };
    case `/api/service-orders/${F5_SEED_SERVICE_ORDER_ID}`: return { order: SERVICE_ORDER_DETAIL };
    case `/api/service-orders/${F5_SEED_SERVICE_ORDER_ID}/events`:
      return { events: [{ seq: 1, kind: "aberta", fromStatus: null, toStatus: "aberta", reason: null, actorId: "dono-a", occurredAt: STAMP }] };
    case "/api/service-orders/technicians": return { items: [{ id: F5_TECHNICIAN_ID, name: "Lucas SINTETICO" }] };
    case "/api/appointments/professionals": return { items: [{ id: F5_TECHNICIAN_ID, name: "Lucas SINTETICO" }] };
    case "/api/appointments": return { appointments: [appointmentFor(search.get("from"))] };
    default: return undefined;
  }
}
