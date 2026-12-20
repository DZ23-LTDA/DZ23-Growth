/**
 * F5-F1 — apoio dos testes de Compras: dados SINTETICO e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `installFake` neles (mesmo padrão da F2/F3/F4).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import type { Mock } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { ReceivedNote } from "@/features/fiscal/received/api";
import { ApiError, codeFromStatus } from "@/lib/http/ApiError";
import type { Tenant } from "@/types/tenant";

import type {
  ApprovalRule,
  OrderEvent,
  OrderLine,
  OrderPreview,
  OrderStatus,
  PurchaseOrder,
  PurchaseReturn,
  Quotation,
  QuotationComparison,
  Receipt,
  ReceiptConfirmResult,
  ReceiptPreview,
  ReturnConfirmResult,
  ReturnPreview,
  XmlEntryConfirmResult,
  XmlEntryPreview,
  XmlEntryStatus,
} from "./api";

export const FORNECEDOR_A = "aaaaaaaa-0000-4000-8000-00000000000a";
export const FORNECEDOR_B = "aaaaaaaa-0000-4000-8000-00000000000b";
export const PRODUTO_FARINHA = "bbbbbbbb-0000-4000-8000-000000000001";
export const PRODUTO_ACUCAR = "bbbbbbbb-0000-4000-8000-000000000002";
export const DEPOSITO = "cccccccc-0000-4000-8000-000000000001";

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A e roteador de memória. */
export function renderPurchases(ui: ReactElement, url = "/dashboard/compras") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>
        <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { client, ...view };
}

export function apiError(status: number, serverCode: string, message: string, details: Record<string, unknown> = {}) {
  return new ApiError({ code: codeFromStatus(status), httpStatus: status, message, details: { ...details, serverCode } });
}

/* ---------------------------------------------------------------------------------------------
 * Construtores de dados
 * ------------------------------------------------------------------------------------------- */

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;

export function makeLine(overrides: Partial<OrderLine> = {}): OrderLine {
  return {
    id: nextId("11111111"),
    lineNo: 1,
    productId: PRODUTO_FARINHA,
    description: "Farinha de trigo",
    qtyMilli: 2000,
    purchaseUnit: "CX",
    conversionFactor4: 120000,
    unitPriceCents: 5000,
    discountCents: 0,
    ipiCents: 0,
    icmsStCents: 0,
    lineTotalCents: 10000,
    receivedQtyMilli: 0,
    ...overrides,
  };
}

export function makeOrder(overrides: Partial<PurchaseOrder> = {}): PurchaseOrder {
  const id = overrides.id ?? nextId("22222222");
  return {
    id,
    number: `PC-${String(sequence).padStart(6, "0")}`,
    supplierPartyId: FORNECEDOR_A,
    businessUnitId: null,
    locationId: DEPOSITO,
    status: "rascunho",
    expectedOn: "2026-12-30",
    paymentTerms: { installments: [{ days: 30, percentPpm: 1_000_000 }] },
    goodsCents: 10000,
    freightCents: 0,
    insuranceCents: 0,
    otherCents: 0,
    discountCents: 0,
    totalCents: 10000,
    lines: [makeLine()],
    quotationId: null,
    notes: null,
    version: 1,
    createdBy: "usuario-1",
    createdAt: "2026-12-10T12:00:00.000Z",
    updatedAt: "2026-12-10T12:00:00.000Z",
    submittedBy: null,
    submittedAt: null,
    approvedBy: null,
    approvedAt: null,
    cancelledBy: null,
    cancelledAt: null,
    cancelReason: null,
    ...overrides,
  };
}

export function makeReceipt(overrides: Partial<Receipt> = {}): Receipt {
  return {
    id: overrides.id ?? nextId("33333333"),
    purchaseOrderId: null,
    supplierPartyId: FORNECEDOR_A,
    locationId: DEPOSITO,
    status: "em_conferencia",
    source: "manual",
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    goodsCents: 0,
    totalCostCents: 0,
    lines: [],
    divergences: [],
    receivedFiscalDocumentId: null,
    payableDocumentId: null,
    version: 1,
    createdBy: "usuario-1",
    createdAt: "2026-12-11T12:00:00.000Z",
    confirmedAt: null,
    cancelReason: null,
    ...overrides,
  };
}

export function makeReceivedNote(overrides: Partial<ReceivedNote> = {}): ReceivedNote {
  return {
    id: overrides.id ?? nextId("44444444"),
    establishmentId: "estab-1",
    providerId: "open_notas_br",
    environment: "producao",
    model: "nfe",
    accessKey: "35261212345678000195550010000001011000001015",
    nsu: null,
    issuerCnpj: "12345678000195",
    issuerName: "Moinho Sul SINTETICO",
    recipientCnpj: null,
    totalCents: 150000,
    issuedAt: "2026-12-09T15:00:00.000Z",
    providerStatus: "autorizada",
    payloadKind: "completo",
    manifestationStatus: "sem_manifestacao",
    manifestationDeadline: null,
    xmlDownloaded: true,
    payableDocumentId: null,
    productImportId: null,
    firstSeenAt: "2026-12-09T15:00:00.000Z",
    lastSeenAt: "2026-12-09T15:00:00.000Z",
    ...overrides,
  };
}

export function makeReturn(overrides: Partial<PurchaseReturn> = {}): PurchaseReturn {
  return {
    id: overrides.id ?? nextId("66666666"),
    receiptId: "33333333-0000-4000-8000-000000000999",
    supplierPartyId: FORNECEDOR_A,
    status: "confirmada",
    reason: "Embalagem avariada SINTETICO",
    valueCents: 4500,
    costDifferenceCents: 0,
    payableDocumentId: null,
    financeOutcome: "abatimento",
    abatedCents: 4500,
    supplierCreditCents: 0,
    lines: [{ id: nextId("77777777"), lineNo: 1, receiptLineId: "dddddddd-0000-4000-8000-000000000001", productId: PRODUTO_FARINHA, qtyMilli: 3000, valueCents: 4500 }],
    createdAt: "2026-12-12T13:00:00.000Z",
    confirmedAt: "2026-12-12T13:00:00.000Z",
    ...overrides,
  };
}

export function makeQuotation(overrides: Partial<Quotation> = {}): Quotation {
  return {
    id: overrides.id ?? nextId("55555555"),
    status: "aberta",
    dueOn: "2026-12-20",
    notes: null,
    items: [
      { lineNo: 1, productId: PRODUTO_FARINHA, qtyMilli: 10000 },
      { lineNo: 2, productId: PRODUTO_ACUCAR, qtyMilli: 5000 },
    ],
    suppliers: [
      { supplierPartyId: FORNECEDOR_A, terms: null, respondedAt: "2026-12-12T10:00:00.000Z" },
      { supplierPartyId: FORNECEDOR_B, terms: null, respondedAt: "2026-12-12T11:00:00.000Z" },
    ],
    proposals: [
      { supplierPartyId: FORNECEDOR_A, productId: PRODUTO_FARINHA, unitPriceCents: 450, leadTimeDays: 5 },
      { supplierPartyId: FORNECEDOR_B, productId: PRODUTO_FARINHA, unitPriceCents: 400, leadTimeDays: 7 },
      { supplierPartyId: FORNECEDOR_A, productId: PRODUTO_ACUCAR, unitPriceCents: 300, leadTimeDays: 5 },
      { supplierPartyId: FORNECEDOR_B, productId: PRODUTO_ACUCAR, unitPriceCents: 350, leadTimeDays: 7 },
    ],
    version: 3,
    createdBy: "usuario-1",
    createdAt: "2026-12-11T09:00:00.000Z",
    closedAt: null,
    cancelReason: null,
    ...overrides,
  };
}

/** Comparativo como o servidor devolve: farinha mais barata no fornecedor B; açúcar mais barato no A. */
export function makeComparison(quotationId: string): QuotationComparison {
  return {
    quotationId,
    items: [
      {
        productId: PRODUTO_FARINHA, qtyMilli: 10000, bestSupplierPartyId: FORNECEDOR_B,
        offers: [
          { supplierPartyId: FORNECEDOR_A, unitPriceCents: 450, totalCents: 4500, leadTimeDays: 5 },
          { supplierPartyId: FORNECEDOR_B, unitPriceCents: 400, totalCents: 4000, leadTimeDays: 7 },
        ],
      },
      {
        productId: PRODUTO_ACUCAR, qtyMilli: 5000, bestSupplierPartyId: FORNECEDOR_A,
        offers: [
          { supplierPartyId: FORNECEDOR_A, unitPriceCents: 300, totalCents: 1500, leadTimeDays: 5 },
          { supplierPartyId: FORNECEDOR_B, unitPriceCents: 350, totalCents: 1750, leadTimeDays: 7 },
        ],
      },
    ],
    suppliers: [
      { supplierPartyId: FORNECEDOR_A, quotedItems: 2, totalCents: 6000, maxLeadTimeDays: 5, terms: null },
      { supplierPartyId: FORNECEDOR_B, quotedItems: 2, totalCents: 5750, maxLeadTimeDays: 7, terms: null },
    ],
  };
}

/* ---------------------------------------------------------------------------------------------
 * Servidor falso
 * ------------------------------------------------------------------------------------------- */

export interface FakeCall { method: string; path: string; arg: unknown }
interface Failure { method: string; pattern: RegExp; error: unknown; once: boolean }

export interface FakePurchases {
  calls: FakeCall[];
  failures: Failure[];
  /** Contadores que o servidor devolve; ausente = contados das ordens (prova de que a tela não conta sozinha). */
  countersOverride: Record<OrderStatus, number> | null;
  /** Notas recebidas que já deram entrada (o servidor as tira com `entered=nao`). */
  enteredNoteIds: string[];
  rule: ApprovalRule | null;
  orders: PurchaseOrder[];
  quotations: Quotation[];
  receipts: Receipt[];
  returns: PurchaseReturn[];
  received: ReceivedNote[];
  events: OrderEvent[];
  orderPreview: (order: PurchaseOrder) => OrderPreview;
  receiptPreview: ReceiptPreview | null;
  receiptConfirm: ReceiptConfirmResult | null;
  xmlStatus: XmlEntryStatus | null;
  xmlPreview: XmlEntryPreview | null;
  xmlConfirm: XmlEntryConfirmResult | null;
  returnPreview: ReturnPreview | null;
  returnConfirm: ReturnConfirmResult | null;
  failNext: (method: string, pattern: RegExp, error: unknown) => void;
  failAlways: (method: string, pattern: RegExp, error: unknown) => void;
  count: (method: string, pattern: RegExp) => number;
  last: (method: string, pattern: RegExp) => FakeCall | undefined;
}

export function counters(orders: PurchaseOrder[]): Record<OrderStatus, number> {
  const base: Record<OrderStatus, number> = { rascunho: 0, aguardando_aprovacao: 0, aprovado: 0, parcialmente_recebido: 0, recebido: 0, cancelado: 0 };
  for (const order of orders) base[order.status] += 1;
  return base;
}

export function newFake(initial: Partial<Pick<FakePurchases, "orders" | "quotations" | "receipts" | "returns" | "received">> = {}): FakePurchases {
  const fake: FakePurchases = {
    calls: [],
    failures: [],
    countersOverride: null,
    enteredNoteIds: [],
    rule: null,
    orders: initial.orders ?? [],
    quotations: initial.quotations ?? [],
    receipts: initial.receipts ?? [],
    returns: initial.returns ?? [],
    received: initial.received ?? [],
    events: [],
    orderPreview: (order) => ({ order, previewHash: "a".repeat(64), approvalRule: null, differentApproverRequired: false, canApprove: true }),
    receiptPreview: null,
    receiptConfirm: null,
    xmlStatus: null,
    xmlPreview: null,
    xmlConfirm: null,
    returnPreview: null,
    returnConfirm: null,
    failNext: (method, pattern, error) => { fake.failures.push({ method, pattern, error, once: true }); },
    failAlways: (method, pattern, error) => { fake.failures.push({ method, pattern, error, once: false }); },
    count: (method, pattern) => fake.calls.filter((call) => call.method === method && pattern.test(call.path)).length,
    last: (method, pattern) => [...fake.calls].reverse().find((call) => call.method === method && pattern.test(call.path)),
  };
  return fake;
}

const ok = <T,>(data: T) => ({ success: true, data });
/** Página como o servidor: `limit`/`offset` da consulta (padrão 50) e o `total` de tudo. */
function slice<T>(items: T[], arg: unknown): T[] {
  const query = queryOf(arg);
  const limit = typeof query.limit === "number" ? query.limit : 50;
  const offset = typeof query.offset === "number" ? query.offset : 0;
  return items.slice(offset, offset + limit);
}
const pageOf = <T,>(items: T[], arg?: unknown) => ok({ items: slice(items, arg), total: items.length, partial: false });

export type FakeApi = Record<"get" | "post" | "put" | "patch" | "delete", Mock<(path: string, arg?: unknown, options?: unknown) => Promise<unknown>>>;
export const fakeApi = (api: unknown) => api as FakeApi;

function bodyOf(arg: unknown): Record<string, unknown> {
  return (arg && typeof arg === "object" ? arg : {}) as Record<string, unknown>;
}

function queryOf(arg: unknown): Record<string, unknown> {
  const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
  return query ?? {};
}

function route(fake: FakePurchases, method: string, path: string, arg: unknown): unknown {
  fake.calls.push({ method, path, arg });
  const index = fake.failures.findIndex((failure) => failure.method === method && failure.pattern.test(path));
  if (index >= 0) {
    const failure = fake.failures[index]!;
    if (failure.once) fake.failures.splice(index, 1);
    throw failure.error;
  }
  const find = <T extends { id: string }>(list: T[], id: string, code: string): T => {
    const found = list.find((item) => item.id === id);
    if (!found) throw apiError(404, code, "Não encontrado.");
    return found;
  };
  const m = (pattern: RegExp) => pattern.exec(path);

  if (method === "GET") {
    if (path === "/api/parties") return ok({ items: [{ id: FORNECEDOR_A, name: "Moinho Sul" }, { id: FORNECEDOR_B, name: "Granja Leste" }], total: 2, page: 1, pageSize: 100 });
    if (path === "/api/catalog/items") {
      const item = (id: string, name: string, sku: string) => ({ id, type: "produto", format: "simples", name, sku, unit: "UN", salePriceCents: 0, fiscal: {}, variants: [], kit: null, active: true, ownerId: "u" });
      return ok({ items: [item(PRODUTO_FARINHA, "Farinha de trigo", "FAR"), item(PRODUTO_ACUCAR, "Açúcar refinado", "ACU")], total: 2, page: 1, pageSize: 200 });
    }
    if (path === "/api/inventory/v2/locations") return ok({ items: [{ id: DEPOSITO, name: "Depósito Central", code: "CEN", active: true, businessUnitId: null, isDefaultForSales: true }] });
    if (path === "/api/purchases/locations") return ok({ items: [{ id: DEPOSITO, code: "CEN", name: "Depósito Central", businessUnitId: null }] });
    if (path === "/api/fiscal/v2/received") {
      const query = queryOf(arg);
      const items = fake.received.filter((note) => (
        (query.model === undefined || note.model === query.model)
        && (query.providerStatus === undefined || note.providerStatus === query.providerStatus)
        && (query.entered !== "nao" || !fake.enteredNoteIds.includes(note.id))
      ));
      return ok({ items: slice(items, arg), total: items.length, counters: { toManifest: 0, dueIn7Days: 0 } });
    }
    if (path === "/api/purchases/orders") {
      const status = queryOf(arg).status;
      const items = status ? fake.orders.filter((order) => order.status === status) : fake.orders;
      return ok({ items: slice(items, arg), total: items.length, counters: fake.countersOverride ?? counters(fake.orders), partial: false });
    }
    let found = m(/^\/api\/purchases\/orders\/([^/]+)\/preview$/u);
    if (found) return ok(fake.orderPreview(find(fake.orders, found[1]!, "PURCHASE_ORDER_NOT_FOUND")));
    found = m(/^\/api\/purchases\/orders\/([^/]+)\/timeline$/u);
    if (found) return ok({ events: fake.events });
    found = m(/^\/api\/purchases\/orders\/([^/]+)$/u);
    if (found) return ok({ order: find(fake.orders, found[1]!, "PURCHASE_ORDER_NOT_FOUND") });
    if (path === "/api/purchases/approval-rule") return ok({ rule: fake.rule });
    if (path === "/api/purchases/quotations") {
      const status = queryOf(arg).status;
      return pageOf(status ? fake.quotations.filter((quotation) => quotation.status === status) : fake.quotations, arg);
    }
    found = m(/^\/api\/purchases\/quotations\/([^/]+)\/comparison$/u);
    if (found) return ok({ comparison: makeComparison(found[1]!) });
    found = m(/^\/api\/purchases\/quotations\/([^/]+)$/u);
    if (found) return ok({ quotation: find(fake.quotations, found[1]!, "PURCHASE_QUOTATION_NOT_FOUND") });
    if (path === "/api/purchases/receipts") {
      const status = queryOf(arg).status;
      return pageOf(status ? fake.receipts.filter((receipt) => receipt.status === status) : fake.receipts, arg);
    }
    found = m(/^\/api\/purchases\/receipts\/([^/]+)\/preview$/u);
    if (found) {
      if (!fake.receiptPreview) throw new Error("prévia do recebimento não definida no servidor falso");
      return ok(fake.receiptPreview);
    }
    found = m(/^\/api\/purchases\/receipts\/([^/]+)$/u);
    if (found) return ok({ receipt: find(fake.receipts, found[1]!, "PURCHASE_RECEIPT_NOT_FOUND") });
    found = m(/^\/api\/purchases\/xml-entries\/([^/]+)$/u);
    if (found) return ok({ status: fake.xmlStatus ?? { receivedDocumentId: found[1]!, accessKey: "k", entered: false, enteredBy: null, receiptId: null, enterable: { ok: true } } });
    if (path === "/api/purchases/returns") return pageOf(fake.returns, arg);
    found = m(/^\/api\/purchases\/returns\/([^/]+)$/u);
    if (found) return ok({ purchaseReturn: find(fake.returns, found[1]!, "PURCHASE_RETURN_NOT_FOUND") });
  }

  if (method === "POST") {
    const body = bodyOf(arg);
    if (path === "/api/purchases/orders") {
      const created = makeOrder({ supplierPartyId: String(body.supplierPartyId), locationId: String(body.locationId) });
      fake.orders.push(created);
      return ok({ order: created, replayed: false });
    }
    let found = m(/^\/api\/purchases\/orders\/([^/]+)\/(submit|approve|reject|cancel)$/u);
    if (found) {
      const order = find(fake.orders, found[1]!, "PURCHASE_ORDER_NOT_FOUND");
      const next: Record<string, OrderStatus> = { submit: "aguardando_aprovacao", approve: "aprovado", reject: "rascunho", cancel: "cancelado" };
      Object.assign(order, { status: next[found[2]!], version: order.version + 1 });
      return ok(found[2] === "submit" ? { order, approvalRequired: true, differentApproverRequired: false } : { order, replayed: false });
    }
    if (path === "/api/purchases/quotations") {
      const created = makeQuotation({ proposals: [], suppliers: [] });
      fake.quotations.push(created);
      return ok({ quotation: created, replayed: false });
    }
    found = m(/^\/api\/purchases\/quotations\/([^/]+)\/choose$/u);
    if (found) return ok({ orders: [makeOrder({ status: "rascunho" })], replayed: false });
    found = m(/^\/api\/purchases\/quotations\/([^/]+)\/(proposals|cancel)$/u);
    if (found) return ok({ quotation: find(fake.quotations, found[1]!, "PURCHASE_QUOTATION_NOT_FOUND") });
    if (path === "/api/purchases/receipts") {
      const created = makeReceipt({ purchaseOrderId: (body.purchaseOrderId as string | null) ?? null, status: "rascunho" });
      fake.receipts.push(created);
      return ok({ receipt: created, replayed: false });
    }
    found = m(/^\/api\/purchases\/receipts\/([^/]+)\/confirm$/u);
    if (found) {
      if (!fake.receiptConfirm) throw new Error("confirmação do recebimento não definida no servidor falso");
      return ok(fake.receiptConfirm);
    }
    found = m(/^\/api\/purchases\/receipts\/([^/]+)\/cancel$/u);
    if (found) return ok({ receipt: find(fake.receipts, found[1]!, "PURCHASE_RECEIPT_NOT_FOUND") });
    if (path === "/api/purchases/xml-entries/preview") {
      if (!fake.xmlPreview) throw new Error("prévia da entrada por XML não definida no servidor falso");
      return ok({ preview: fake.xmlPreview });
    }
    if (path === "/api/purchases/xml-entries") {
      if (!fake.xmlConfirm) throw new Error("confirmação da entrada por XML não definida no servidor falso");
      return ok(fake.xmlConfirm);
    }
    // FIX-O10B: ligar a nota ao recebimento manual e "é outra compra".
    if (path === "/api/purchases/receipt-note-links") return ok({ receivedDocumentId: body.receivedDocumentId, payableDocumentId: null, replayed: false });
    if (path === "/api/purchases/receipt-note-dismissals") {
      return ok({ receivedDocumentId: body.receivedDocumentId, dismissedReceiptIds: body.receiptIds, remainingOpenReceiptIds: [] });
    }
    if (path === "/api/purchases/returns/preview") {
      if (!fake.returnPreview) throw new Error("prévia da devolução não definida no servidor falso");
      return ok(fake.returnPreview);
    }
    if (path === "/api/purchases/returns") {
      if (!fake.returnConfirm) throw new Error("confirmação da devolução não definida no servidor falso");
      return ok(fake.returnConfirm);
    }
  }

  if (method === "PUT") {
    if (path === "/api/purchases/approval-rule") {
      const body = bodyOf(arg) as { minTotalCents: number; requireDifferentApprover: boolean; active: boolean; expectedVersion: number };
      if (body.expectedVersion !== (fake.rule?.version ?? 0)) throw apiError(409, "PURCHASE_APPROVAL_RULE_CONCURRENT_UPDATE", "A alçada mudou: recarregue e tente de novo.");
      fake.rule = { id: fake.rule?.id ?? "99999999-0000-4000-8000-0000000000aa", minTotalCents: body.minTotalCents, requireDifferentApprover: body.requireDifferentApprover, active: body.active, version: body.expectedVersion + 1 };
      return ok({ rule: fake.rule });
    }
    const found = m(/^\/api\/purchases\/receipts\/([^/]+)\/lines$/u);
    if (found) {
      const receipt = find(fake.receipts, found[1]!, "PURCHASE_RECEIPT_NOT_FOUND");
      Object.assign(receipt, { version: receipt.version + 1, status: "em_conferencia" });
      return ok({ receipt });
    }
  }

  if (method === "PATCH") {
    const found = m(/^\/api\/purchases\/orders\/([^/]+)$/u);
    if (found) {
      const order = find(fake.orders, found[1]!, "PURCHASE_ORDER_NOT_FOUND");
      order.version += 1;
      return ok({ order });
    }
  }

  throw new Error(`chamada inesperada: ${method} ${path}`);
}

/** Liga os `vi.fn()` do `api` falso ao servidor falso. */
export function installFake(api: FakeApi, fake: FakePurchases): void {
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    api[method].mockImplementation(async (path: string, arg?: unknown) => route(fake, method.toUpperCase(), path, arg));
  }
}
