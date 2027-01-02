/**
 * F5-D7 — apoio dos testes do Caixa: dados SINTETICO e um "servidor" falso por caminho (mesmo padrão de Compras e Estoque).
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `installPosFake` neles. Os valores do servidor falso são escolhidos
 * DIFERENTES de "preço × quantidade" de propósito: a tela tem de mostrar o que o servidor devolveu, nunca uma conta própria.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { vi, type Mock } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { CatalogItem } from "@/features/catalog/api";
import { ApiError, codeFromStatus } from "@/lib/http/ApiError";
import type { Tenant } from "@/types/tenant";

import {
  PAYMENT_METHODS,
  type CardMethod,
  type CardTransaction,
  type ClosingLine,
  type ClosingPreview,
  type InformedLine,
  type OfflineSaleView,
  type PaymentMethod,
  type PosReceipt,
  type PosSale,
  type PosSettings,
  type PosTerminal,
  type SalePreview,
  type Shift,
  type ShiftDetail,
  type ShiftHistory,
  type TefConnection,
  type TefShiftSummary,
} from "./api";
import type { PaymentNotice } from "@/features/fiscal/PaymentNoticeStrip";
import type { DeviceReceipt } from "./offline/device-receipt";

export const TERMINAL = "a1a1a1a1-0000-4000-8000-000000000001";
export const TERMINAL_2 = "a1a1a1a1-0000-4000-8000-000000000009";
export const SHIFT = "b2b2b2b2-0000-4000-8000-000000000002";
export const PRODUTO_PAO = "c3c3c3c3-0000-4000-8000-000000000003";
export const PRODUTO_QUEIJO = "c3c3c3c3-0000-4000-8000-000000000004";
export const DEVICE = "d4d4d4d4-0000-4000-8000-000000000005";
export const TEF_1 = "e5e5e5e5-0000-4000-8000-000000000006";
export const VENDA_1 = "f6f6f6f6-0000-4000-8000-000000000007";
export const HASH = "a".repeat(64);
export const HASH_FORCAR = "f".repeat(64);
export const HASH_REABRIR = "b".repeat(64);
export const HASH_ACEITAR = "c".repeat(64);

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A SINTETICO", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A e roteador de memória. */
export function renderPos(ui: ReactElement, url = "/dashboard/caixa") {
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

/** Liga/desliga `navigator.onLine` (a detecção de queda da D6 lê isto além das falhas de envio). */
export function setNavigatorOnline(online: boolean): void {
  // Sem disparar o evento: os testes ligam isto antes de montar a tela (nada de atualização fora do act).
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
}

export function networkError() {
  return new ApiError({ code: "network", message: "Sem conexão" });
}

/* ---------------------------------------------------------------------------------------------
 * Construtores de dados (SINTETICO)
 * ------------------------------------------------------------------------------------------- */

export function makeTerminal(overrides: Partial<PosTerminal> = {}): PosTerminal {
  return {
    id: TERMINAL, companyId: "empresa-a", businessUnitId: null, establishmentId: null, name: "Caixa 1", code: "CAIXA-1",
    defaultLocationId: null, active: true, isLegacyDefault: true, createdAt: "2026-12-01T12:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z",
    ...overrides,
  };
}

export function makeShift(overrides: Partial<Shift> = {}): Shift {
  return {
    id: SHIFT, terminalId: TERMINAL, businessUnitId: null, operator: "Ana Caixa", ownerId: "usuario-1", status: "aberto",
    initialAmountCents: 10000, expectedAmountCents: null, informedAmountCents: null, differenceCents: null, version: 1,
    openedAt: "2026-12-19T11:00:00.000Z", closedAt: null, closingSeq: 0,
    ...overrides,
  };
}

export function makeDetail(shift: Shift, overrides: Partial<ShiftDetail> = {}): ShiftDetail {
  const closed = shift.status === "fechado" || shift.status === "divergente";
  return {
    shift,
    closing: closed ? { closingSeq: shift.closingSeq || 1, lines: [{ method: "dinheiro", expectedCents: 7550, informedCents: 7500, differenceCents: -50, justification: "Faltou troco no fim do dia" }] } : null,
    divergenceAccepted: false,
    reopenPreviewHash: closed ? HASH_REABRIR : null,
    acceptDivergencePreviewHash: shift.status === "divergente" ? HASH_ACEITAR : null,
    ...overrides,
  };
}

export function makeClosingPreview(shift: Shift, overrides: Partial<ClosingPreview> = {}): ClosingPreview {
  return {
    shift,
    blind: false,
    lines: [
      { method: "dinheiro", expectedCents: 7550 },
      { method: "pix", expectedCents: 1000 },
      { method: "credito", expectedCents: 4990 },
    ],
    previewHash: HASH,
    guard: { allowed: true, devices: [] },
    forceClosePreviewHash: HASH_FORCAR,
    ...overrides,
  };
}

export function makeHistory(shift: Shift, overrides: Partial<ShiftHistory> = {}): ShiftHistory {
  return { shift, events: [], closings: [], ...overrides };
}

export function makeSale(overrides: Partial<PosSale> = {}): PosSale {
  return {
    id: VENDA_1, terminalId: TERMINAL, shiftId: SHIFT, businessUnitId: null, ownerId: "usuario-1", clientId: null, vendor: null, observations: null,
    items: [{ productId: PRODUTO_PAO, name: "Pão francês SINTETICO", qtyMilli: 2000, unitPriceCents: 110, discountCents: 0, totalCents: 220, lotId: null, priceDivergenceCents: null, stockPending: false }],
    subtotalCents: 220, discountCents: 0, totalCents: 220, changeCents: 0, payments: [{ method: "dinheiro", amountCents: 220, installments: null }],
    status: "concluida", createdAt: "2026-12-19T12:00:00.000Z", createdBy: "usuario-1", cancelReason: null, canceledAt: null, canceledBy: null,
    fiscal: { canIssue: true },
    ...overrides,
  };
}

/** Comprovante como o servidor devolve (FIX-F6-FINAL). */
export function makeReceipt(overrides: Partial<PosReceipt> = {}): PosReceipt {
  return {
    saleId: VENDA_1, status: "concluida", soldAt: "2026-12-19T12:00:00.000Z", offline: false, timeZone: "America/Sao_Paulo",
    company: { name: "Padaria SINTETICO", legalName: "Padaria SINTETICO Ltda", unit: null, document: "11.222.333/0001-81", address: "Rua A, 10, Centro", phone: null },
    terminal: "Caixa 1", operator: "Ana Caixa", vendor: null, client: { name: "Maria SINTETICO", document: "***.982.247-**" }, clientHidden: false,
    items: [{ name: "Pão francês SINTETICO", qtyMilli: 1500, unitPriceCents: 3333, discountCents: 100, totalCents: 4900 }],
    subtotalCents: 4900, discountCents: 400, totalCents: 4500, payments: [{ method: "dinheiro", amountCents: 3000, installments: null }, { method: "pix", amountCents: 2000, installments: null }],
    changeCents: 500, observations: null, canceled: null, prints: 0,
    ...overrides,
  };
}

export function makeTef(overrides: Partial<CardTransaction> = {}): CardTransaction {
  return {
    id: TEF_1, terminalId: TERMINAL, shiftId: SHIFT, cartRef: "carrinho", provider: "simulador", method: "credito", installments: 1, amountCents: 4990,
    status: "aprovada", pendingOperation: null, brand: "VISA", nsu: "123456", authorizationCode: "A1B2C3", cardLast4: "1234", declineReason: null,
    saleId: null, uncertainSince: null, createdAt: "2026-12-19T12:00:00.000Z",
    ...overrides,
  };
}

export function makeOfflineSale(overrides: Partial<OfflineSaleView> = {}): OfflineSaleView {
  return {
    id: "aaaa0000-0000-4000-8000-000000000101", deviceId: DEVICE, clientSaleId: "bbbb0000-0000-4000-8000-000000000102", terminalId: TERMINAL, shiftId: SHIFT,
    saleId: VENDA_1, soldAt: "2026-12-19T13:00:00.000Z", receivedAt: "2026-12-19T13:30:00.000Z", state: "pendencia_estoque", reasonCode: null,
    reasonMessage: null, conflicts: [{ kind: "estoque", productIds: [PRODUTO_QUEIJO] }], lateSync: false, resolvedAt: null, resolution: null,
    productIds: [PRODUTO_QUEIJO],
    ...overrides,
  };
}

export function catalogItem(partial: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: PRODUTO_PAO, type: "produto", format: "simples", name: "Pão francês SINTETICO", sku: "PAO", gtin: "7890000000017", unit: "UN",
    salePriceCents: 110, fiscal: {}, variants: [], kit: null, active: true, ownerId: "usuario-1", isDemo: false, createdAt: "", updatedAt: "",
    ...partial,
  } as CatalogItem;
}

/* ---------------------------------------------------------------------------------------------
 * Servidor falso
 * ------------------------------------------------------------------------------------------- */

export interface FakeCall { method: string; path: string; arg: unknown }

export interface FakePos {
  terminals: PosTerminal[];
  /** Turno aberto/em fechamento do terminal (`null` = nenhum). */
  current: Shift | null;
  details: Record<string, ShiftDetail>;
  histories: Record<string, ShiftHistory>;
  closingPreview: ClosingPreview | null;
  /** A prévia da venda que o "servidor" devolve (de propósito diferente de preço × quantidade). */
  salePreview: (body: SaleBody) => SalePreview;
  sales: PosSale[];
  /** O comprovante que o "servidor" devolve; as impressões contam em `receipt.prints`. */
  receipt: PosReceipt;
  prints: Array<{ printId: string; copy: number }>;
  /** Tamanho da página de `GET /api/pos/v2/sales` (o real aceita até 200); o cursor é a posição da próxima venda. */
  salesPageSize: number;
  /** Esperado de cada forma que o "servidor" conhece mesmo no fechamento cego (a prévia cega devolve `null`). */
  expected: Partial<Record<PaymentMethod, number>>;
  /** Resumo da maquininha no turno (`null` = derivado das cobranças aprovadas de `tef`). */
  tefSummary: TefShiftSummary | null;
  /** Configurações › Caixa (`pos_settings`). */
  settings: PosSettings;
  paymentNotices: PaymentNotice[];
  tefConnection: TefConnection;
  tef: CardTransaction[];
  /** O que a cobrança nova devolve (estado inicial). */
  tefStartStatus: CardTransaction["status"];
  offlineSales: OfflineSaleView[];
  catalog: CatalogItem[];
  /** Clientes da busca do caixa (`GET /api/parties?role=customer`). */
  customers: Array<{ id: string; name: string }>;
  calls: FakeCall[];
  /** Erro forçado na próxima chamada que casar (método + caminho). */
  failures: Array<{ method: string; path: RegExp; error: unknown; once?: boolean }>;
  /** Chamadas que ficam "carregando" (a resposta não chega) enquanto casarem: para provar o estado de espera da tela. */
  holds: Array<{ method: string; path: RegExp }>;
  last(method: string, path: RegExp): FakeCall | undefined;
  all(method: string, path: RegExp): FakeCall[];
}

/** Corpo da prévia/venda como o servidor lê (G-16: lido com tipo, sem conversão forçada para `never`). */
export interface SaleBody {
  items: Array<{ productId: string; qtyMilli: number; unitPriceCents: number }>;
  discountCents: number;
}

type Body = Record<string, unknown>;

function textOf(body: Body, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

function intOf(body: Body, key: string, fallback = 0): number {
  const value = body[key];
  return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function recordsOf(value: unknown): Body[] {
  return Array.isArray(value) ? value.filter((entry): entry is Body => typeof entry === "object" && entry !== null) : [];
}

function isPaymentMethod(value: unknown): value is PaymentMethod {
  return typeof value === "string" && PAYMENT_METHODS.some((method) => method === value);
}

function saleBodyOf(body: Body): SaleBody {
  return {
    items: recordsOf(body.items).map((item) => ({ productId: textOf(item, "productId"), qtyMilli: intOf(item, "qtyMilli"), unitPriceCents: intOf(item, "unitPriceCents") })),
    discountCents: intOf(body, "discountCents"),
  };
}

function informedOf(body: Body): InformedLine[] {
  return recordsOf(body.informed).flatMap((line) => {
    if (!isPaymentMethod(line.method)) return [];
    const justification = textOf(line, "justification");
    return [{ method: line.method, informedCents: intOf(line, "informedCents"), ...(justification ? { justification } : {}) }];
  });
}

function cardMethodOf(value: unknown): CardMethod {
  if (value === "debito" || value === "credito") return value;
  throw apiError(422, "POS_TEF_METHOD_INVALID", "A cobrança na maquininha é só débito ou crédito.");
}

/** Id de venda novo e sequencial (o primeiro é `VENDA_1`), sem repetir os que já estão na lista. */
function nextSaleId(fake: FakePos): string {
  for (let seq = 7; ; seq += 1) {
    const id = `f6f6f6f6-0000-4000-8000-${String(seq).padStart(12, "0")}`;
    if (!fake.sales.some((sale) => sale.id === id)) return id;
  }
}

/** Resumo da maquininha derivado das cobranças aprovadas do servidor falso (só quando o teste não fixa um). */
function tefSummaryOf(fake: FakePos, shiftId: string): TefShiftSummary {
  if (fake.tefSummary) return fake.tefSummary;
  const approved: TefShiftSummary["approved"] = {};
  for (const tx of fake.tef.filter((entry) => entry.shiftId === shiftId && entry.status === "aprovada")) {
    const current = approved[tx.method] ?? { count: 0, amountCents: 0 };
    approved[tx.method] = { count: current.count + 1, amountCents: current.amountCents + tx.amountCents };
  }
  const openOf = (status: CardTransaction["status"]) => fake.tef.filter((entry) => entry.shiftId === shiftId && entry.status === status).length;
  return { approved, open: { pendente: openOf("pendente"), incerta: openOf("incerta"), desfazendo: 0 }, approvedWithoutSale: 0 };
}

export function makeSettings(overrides: Partial<PosSettings> = {}): PosSettings {
  return { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null, updatedAt: "2026-12-19T10:00:00.000Z", ...overrides };
}

export function newPosFake(initial: Partial<FakePos> = {}): FakePos {
  const calls: FakeCall[] = [];
  const fake: FakePos = {
    terminals: [makeTerminal()],
    current: makeShift(),
    details: {},
    histories: {},
    closingPreview: null,
    salePreview: (body) => ({
      // 2 pães de R$ 1,10 = 220 no navegador ingênuo; o "servidor" devolve outra coisa (promoção, arredondamento, kit…).
      subtotalCents: 199 * body.items.length,
      discountCents: body.discountCents ?? 0,
      totalCents: 199 * body.items.length - (body.discountCents ?? 0),
      lines: body.items.map((item) => ({ productId: item.productId, totalCents: 199, available: true })),
    }),
    sales: [],
    receipt: makeReceipt(),
    prints: [],
    salesPageSize: 200,
    expected: { dinheiro: 7550, pix: 1000, credito: 4990 },
    tefSummary: null,
    settings: makeSettings(),
    paymentNotices: [],
    tefConnection: { provider: "simulador", connected: true, simulator: true, message: "Simulador de maquininha ligado (SINTETICO)." },
    tef: [],
    tefStartStatus: "aprovada",
    offlineSales: [],
    catalog: [catalogItem(), catalogItem({ id: PRODUTO_QUEIJO, name: "Queijo minas SINTETICO", sku: "QJO", gtin: "7890000000024", salePriceCents: 2590 })],
    customers: [],
    calls,
    failures: [],
    holds: [],
    last: (method, path) => [...calls].reverse().find((call) => call.method === method && path.test(call.path)),
    all: (method, path) => calls.filter((call) => call.method === method && path.test(call.path)),
    ...initial,
  };
  return fake;
}

type FakeApi = Record<"get" | "post" | "put" | "patch" | "delete", Mock>;

export function fakeApi(api: unknown): FakeApi {
  return api as FakeApi;
}

const ok = <T,>(data: T) => ({ success: true, data });

function shiftOf(fake: FakePos, id: string): Shift {
  if (fake.current?.id === id) return fake.current;
  const detail = fake.details[id];
  if (detail) return detail.shift;
  throw apiError(404, "POS_SHIFT_NOT_FOUND", "Turno de caixa não encontrado nesta empresa.");
}

function route(fake: FakePos, method: string, path: string, arg: unknown): unknown {
  fake.calls.push({ method, path, arg });
  if (fake.holds.some((hold) => hold.method === method && hold.path.test(path))) return new Promise<never>(() => undefined);
  const failure = fake.failures.find((entry) => entry.method === method && entry.path.test(path));
  if (failure) {
    if (failure.once !== false) fake.failures.splice(fake.failures.indexOf(failure), 1);
    throw failure.error;
  }
  const m = (pattern: RegExp) => pattern.exec(path);
  const body = (arg ?? {}) as Record<string, unknown>;
  const query = ((arg as { query?: Record<string, unknown> } | undefined)?.query ?? {}) as Record<string, unknown>;

  if (method === "GET") {
    if (path === "/api/catalog/categories") return ok({ items: [] });
    if (path === "/api/parties") {
      const term = typeof query.q === "string" ? query.q.toLowerCase() : "";
      const items = fake.customers.filter((customer) => customer.name.toLowerCase().includes(term));
      return ok({ items, total: items.length, page: 1, pageSize: 20 });
    }
    if (path === "/api/catalog/items") {
      const code = typeof query.code === "string" ? query.code : null;
      const items = code ? fake.catalog.filter((item) => item.sku === code || item.gtin === code) : fake.catalog;
      return ok({ items, total: items.length, page: 1, pageSize: 200 });
    }
    if (path === "/api/pos/v2/terminals") return ok({ items: fake.terminals });
    if (path === "/api/pos/v2/shifts/current") return ok({ shift: fake.current && fake.current.terminalId === query.terminalId ? fake.current : null });
    let found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/history$/u);
    if (found) return ok(fake.histories[found[1]!] ?? makeHistory(shiftOf(fake, found[1]!)));
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/closing-preview$/u);
    if (found) return ok(fake.closingPreview ?? makeClosingPreview(shiftOf(fake, found[1]!)));
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)$/u);
    if (found) return ok(fake.details[found[1]!] ?? makeDetail(shiftOf(fake, found[1]!)));
    if (path === "/api/pos/v2/sales") {
      const all = fake.sales.filter((sale) => !query.shiftId || sale.shiftId === query.shiftId);
      const start = typeof query.cursor === "string" ? Number(query.cursor) : 0;
      const end = start + fake.salesPageSize;
      return ok({ items: all.slice(start, end), nextCursor: end < all.length ? String(end) : null });
    }
    found = m(/^\/api\/pos\/v2\/tef\/shifts\/([^/]+)\/summary$/u);
    // Contrato do Lote A (plugins/pos-tef.ts): o resumo vem dentro de `{ summary }`.
    if (found) return ok({ summary: tefSummaryOf(fake, found[1]!) });
    if (path === "/api/pos/v2/settings") return ok({ settings: fake.settings, paymentNotices: fake.paymentNotices });
    found = m(/^\/api\/pos\/v2\/sales\/([^/]+)\/cancel-preview$/u);
    if (found) {
      const sale = fake.sales.find((entry) => entry.id === found![1]);
      if (!sale) throw apiError(404, "POS_SALE_NOT_FOUND", "Venda do caixa não encontrada nesta empresa.");
      return ok({ preview: { sale, refundCashCents: 220, cardTransactionIds: [], previewHash: HASH } });
    }
    if (/^\/api\/pos\/v2\/sales\/[^/]+\/receipt$/u.test(path)) return ok({ receipt: { ...fake.receipt, prints: fake.prints.length } });
    if (/^\/api\/pos\/v2\/terminals\/[^/]+\/receipt-header$/u.test(path)) return ok({ header: { timeZone: fake.receipt.timeZone, terminal: fake.receipt.terminal, company: fake.receipt.company } });
    if (path === "/api/pos/v2/tef/connection") return ok({ connection: fake.tefConnection });
    if (path === "/api/pos/v2/tef/transactions") return ok({ items: fake.tef.filter((tx) => (!query.shiftId || tx.shiftId === query.shiftId) && (!query.status || tx.status === query.status)) });
    if (path === "/api/pos/v2/offline-sales") {
      const matched = fake.offlineSales.filter((sale) => (!query.approval || sale.approval?.state === query.approval)
        && (query.unusual !== "true" || sale.conflicts.some((conflict) => conflict.kind === "fora_do_normal")));
      const start = Number(query.cursor ?? 0);
      const end = start + Number(query.limit);
      return ok({ items: matched.slice(start, end), nextCursor: end < matched.length ? String(end) : null });
    }
    found = m(/^\/api\/pos\/v2\/offline-sales\/([^/]+)\/resolve-preview$/u);
    if (found) {
      const offlineSale = fake.offlineSales.find((entry) => entry.id === found![1])!;
      return ok({ preview: { offlineSale, stockNowPreviewHash: HASH, cancelPreview: { sale: makeSale(), refundCashCents: 0, cardTransactionIds: [], previewHash: HASH_REABRIR } } });
    }
    if (path === "/api/pos/v2/devices") return ok({ devices: [] });
  }

  if (method === "POST") {
    if (path === "/api/pos/v2/terminals") {
      const terminal = makeTerminal({ id: TERMINAL_2, name: String(body.name), code: String(body.code), isLegacyDefault: false });
      fake.terminals.push(terminal);
      return ok({ terminal, replayed: false });
    }
    if (path === "/api/pos/v2/shifts") {
      // Como o real: um turno aberto (ou em fechamento) por caixa.
      if (fake.current && fake.current.terminalId === textOf(body, "terminalId") && (fake.current.status === "aberto" || fake.current.status === "fechando")) {
        throw apiError(409, "POS_SHIFT_ALREADY_OPEN", "Já existe um turno aberto neste caixa. Feche o turno atual antes de abrir outro.");
      }
      fake.current = makeShift({ terminalId: textOf(body, "terminalId"), initialAmountCents: intOf(body, "initialAmountCents"), operator: textOf(body, "operator") });
      return ok({ shift: fake.current, replayed: false });
    }
    let found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/cash-movements$/u);
    if (found) {
      const shift = shiftOf(fake, found[1]!);
      return ok({ movement: { id: "mov-1", shiftId: shift.id, type: body.type, amountCents: body.amountCents, reason: body.reason, createdAt: "2026-12-19T12:00:00.000Z" }, shift, replayed: false });
    }
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/start-closing$/u);
    if (found) {
      fake.current = { ...shiftOf(fake, found[1]!), status: "fechando", version: 2 };
      return ok({ shift: fake.current, replayed: false });
    }
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/cancel-closing$/u);
    if (found) {
      fake.current = { ...shiftOf(fake, found[1]!), status: "aberto", version: 3 };
      return ok({ shift: fake.current, replayed: false });
    }
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/(close|force-close)$/u);
    if (found) {
      const informed = informedOf(body);
      const preview = fake.closingPreview ?? makeClosingPreview(shiftOf(fake, found[1]!));
      // O esperado é o da prévia; no cego (prévia sem esperado) é o que o servidor conhece e não mostrou.
      const expectedOf = (method: PaymentMethod) => preview.lines.find((line) => line.method === method)?.expectedCents ?? fake.expected[method] ?? 0;
      const lines: ClosingLine[] = informed.map((line) => ({
        method: line.method, expectedCents: expectedOf(line.method), informedCents: line.informedCents,
        differenceCents: line.informedCents - expectedOf(line.method), justification: line.justification ?? null,
      }));
      const missing = lines.filter((line) => line.differenceCents !== 0 && (line.justification ?? "").trim().length < 10).map((line) => line.method);
      if (missing.length > 0) {
        throw apiError(422, "POS_CLOSING_JUSTIFICATION_REQUIRED", `Há diferença em ${missing.join(", ")}. Escreva uma justificativa (de 10 a 500 caracteres) em cada forma com diferença.`, { methods: missing });
      }
      const divergent = lines.some((line) => line.differenceCents !== 0);
      const shift = { ...preview.shift, status: divergent ? "divergente" as const : "fechado" as const, closedAt: "2026-12-19T20:00:00.000Z", closingSeq: preview.shift.closingSeq + 1 };
      if (fake.current?.id === shift.id) fake.current = null;
      fake.details[shift.id] = makeDetail(shift, { closing: { closingSeq: shift.closingSeq, lines } });
      return ok({ shift, closing: { closingSeq: shift.closingSeq, lines }, replayed: false });
    }
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/reopen$/u);
    if (found) {
      const shift = { ...shiftOf(fake, found[1]!), status: "aberto" as const, closedAt: null };
      fake.current = shift;
      return ok({ shift, replayed: false });
    }
    found = m(/^\/api\/pos\/v2\/shifts\/([^/]+)\/accept-divergence$/u);
    if (found) return ok({ shift: shiftOf(fake, found[1]!), replayed: false });
    if (path === "/api/pos/v2/sales/preview") return ok({ preview: fake.salePreview(saleBodyOf(body)) });
    if (path === "/api/pos/v2/sales") {
      const saleBody = saleBodyOf(body);
      const preview = fake.salePreview(saleBody);
      const items = saleBody.items.map((item, index) => ({
        productId: item.productId, name: fake.catalog.find((entry) => entry.id === item.productId)?.name ?? "Produto SINTETICO", qtyMilli: item.qtyMilli,
        unitPriceCents: item.unitPriceCents, discountCents: 0, totalCents: preview.lines[index]?.totalCents ?? 0, lotId: null, priceDivergenceCents: null, stockPending: false,
      }));
      const clientId = textOf(body, "clientId");
      const vendor = textOf(body, "vendor");
      const observations = textOf(body, "observations");
      const sale = makeSale({
        id: nextSaleId(fake), shiftId: textOf(body, "shiftId") || SHIFT, items, totalCents: preview.totalCents, subtotalCents: preview.subtotalCents,
        discountCents: preview.discountCents, changeCents: intOf(body, "changeCents"), clientId: clientId || null, vendor: vendor || null, observations: observations || null,
      });
      fake.sales.push(sale);
      return ok({ sale, replayed: false });
    }
    if (/^\/api\/pos\/v2\/sales\/[^/]+\/receipt\/prints$/u.test(path)) {
      const printId = textOf(body, "printId");
      const same = fake.prints.find((entry) => entry.printId === printId);
      if (!same) fake.prints.push({ printId, copy: fake.prints.length + 1 });
      return ok({ copy: (same ?? fake.prints.at(-1)!).copy, replayed: same !== undefined, receipt: { ...fake.receipt, prints: fake.prints.length } });
    }
    found = m(/^\/api\/pos\/v2\/sales\/([^/]+)\/cancel$/u);
    if (found) {
      const sale = fake.sales.find((entry) => entry.id === found![1])!;
      sale.status = "cancelada";
      return ok({ sale, replayed: false, cards: [] });
    }
    if (path === "/api/pos/v2/tef/transactions") {
      const tx = makeTef({
        id: `e5e5e5e5-0000-4000-8000-${String(fake.tef.length + 10).padStart(12, "0")}`, method: cardMethodOf(body.method), amountCents: intOf(body, "amountCents"),
        installments: intOf(body, "installments", 1), cartRef: textOf(body, "cartRef"), shiftId: textOf(body, "shiftId") || SHIFT, status: fake.tefStartStatus,
        nsu: fake.tefStartStatus === "aprovada" ? "123456" : null, declineReason: fake.tefStartStatus === "negada" ? "Saldo insuficiente" : null,
      });
      fake.tef.push(tx);
      return ok({ transaction: tx, replayed: false });
    }
    found = m(/^\/api\/pos\/v2\/tef\/transactions\/([^/]+)\/check$/u);
    if (found) {
      const tx = fake.tef.find((entry) => entry.id === found![1])!;
      return ok({ transaction: tx, checked: true, message: null });
    }
    found = m(/^\/api\/pos\/v2\/offline-sales\/([^/]+)\/(approve|contest)$/u);
    if (found) {
      const offlineSale = fake.offlineSales.find((entry) => entry.id === found![1])!;
      offlineSale.approval = {
        state: found[2] === "approve" ? "aprovada" : "contestada", diffCents: offlineSale.approval?.diffCents ?? 0,
        decidedAt: "2026-12-19T14:00:00.000Z", decidedBy: "gerente", reason: typeof body.reason === "string" ? body.reason : null,
      };
      return ok({ offlineSale });
    }
    found = m(/^\/api\/pos\/v2\/offline-sales\/([^/]+)\/(stock-now|reverse)$/u);
    if (found) {
      const offlineSale = fake.offlineSales.find((entry) => entry.id === found![1])!;
      offlineSale.state = "aceita";
      offlineSale.resolution = found[2] === "stock-now" ? "baixada" : "estornada";
      return ok({ offlineSale });
    }
  }

  if (method === "PUT" && path === "/api/pos/v2/settings") {
    const expectedUpdatedAt = body.expectedUpdatedAt === null ? null : textOf(body, "expectedUpdatedAt");
    if (expectedUpdatedAt !== fake.settings.updatedAt) {
      throw apiError(409, "POS_SETTINGS_STALE", "As configurações do caixa mudaram depois que você abriu: confira e salve de novo.");
    }
    const format = typeof body.scaleLabelFormat === "object" && body.scaleLabelFormat !== null ? (body.scaleLabelFormat as Body) : null;
    fake.settings = {
      offlineSalesEnabled: body.offlineSalesEnabled === true, blindClosing: body.blindClosing === true,
      scaleLabelFormat: format ? {
        kind: format.kind === "peso" ? "peso" : "preco", codeStart: intOf(format, "codeStart"), codeLength: intOf(format, "codeLength"),
        valueStart: intOf(format, "valueStart"), valueLength: intOf(format, "valueLength"),
      } : null,
      updatedAt: `2026-12-19T10:${String(fake.calls.length % 60).padStart(2, "0")}:00.000Z`,
    };
    return ok({ settings: fake.settings, replayed: false });
  }

  if (method === "PATCH") {
    // Aba Avançado (serviço antigo): marcar o orçamento como convertido.
    const quote = m(/^\/api\/pos\/advanced\/quotes\/([^/]+)$/u);
    if (quote) return ok({ id: quote[1], ...body });
    const found = m(/^\/api\/pos\/v2\/terminals\/([^/]+)$/u);
    if (found) {
      const terminal = fake.terminals.find((entry) => entry.id === found[1])!;
      Object.assign(terminal, body);
      return ok({ terminal });
    }
  }

  throw new Error(`chamada inesperada: ${method} ${path}`);
}

/** Liga os `vi.fn()` do `api` falso ao servidor falso. */
export function installPosFake(api: FakeApi, fake: FakePos): void {
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    // get/delete recebem as opções (com `query`) e post/put/patch o corpo: os dois chegam como o 1º argumento depois do caminho.
    api[method].mockImplementation(async (path: string, ...rest: unknown[]) => route(fake, method.toUpperCase(), path, rest[0]));
  }
}

/* ---------------------------------------------------------------------------------------------
 * `posService` falso (a fila offline do IndexedDB tem testes próprios na D6)
 * ------------------------------------------------------------------------------------------- */

export interface QueueSummary {
  pending: number;
  problems: number;
  oldestSoldAt: string | null;
  limits: { level: "ok" | "aviso" | "bloqueado"; message: string | null };
  foreign: number;
  offline: boolean;
  /** FIX-O13C (R2-B-01): o turno guardado neste aparelho (a recusa local só segura o fechamento dele). */
  shiftId: string | null;
}

export function fakePosService() {
  const summary: QueueSummary = { pending: 0, problems: 0, oldestSoldAt: null, limits: { level: "ok", message: null }, foreign: 0, offline: false, shiftId: null };
  const offline = {
    deviceId: vi.fn(async () => DEVICE),
    rememberShift: vi.fn(async (_context: unknown) => undefined),
    saveCatalog: vi.fn(async (_products: unknown) => undefined),
    enqueue: vi.fn(async (sale: { clientSaleId: string }) => ({ ...sale, state: "na_fila" })),
    list: vi.fn(async () => [] as unknown[]),
    summary: vi.fn(async () => ({ ...summary })),
    heartbeat: vi.fn(async () => ({ offlineSalesEnabled: false })),
    registerDevice: vi.fn(async () => undefined),
    rememberReceiptHeader: vi.fn(async (_terminalId: string) => undefined),
    deviceReceipt: vi.fn(async (_clientSaleId: string): Promise<DeviceReceipt | null> => null),
    registerDevicePrint: vi.fn(async (_clientSaleId: string, _printId: string, _paper: string) => 1),
    logout: vi.fn(async () => ({ unsent: summary.pending, warning: summary.pending > 0 ? `Há ${summary.pending} vendas sem enviar neste aparelho; elas ficam aqui até alguém da empresa entrar e enviar.` : null })),
  };
  return {
    summary,
    posService: {
      offline,
      syncOffline: vi.fn(async () => ({ accepted: 0, pending: 0, rejected: 0, stopped: null, retryInMs: null, synced: 0, at: "2026-12-19T12:00:00.000Z" })),
    },
  };
}
