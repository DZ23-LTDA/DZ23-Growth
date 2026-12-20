/**
 * F5-F2 — apoio dos testes do estoque: dados sintéticos e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `inventoryRoutes` nele. O servidor falso devolve o que o
 * servidor de verdade devolve (quantidade em milésimos, dinheiro em centavos): a tela só mostra.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type {
  AbcItem,
  BalanceRow,
  BillOfMaterials,
  BlockRow,
  InventoryCount,
  LocationRow,
  LotRow,
  MovementRow,
  ProductionOrder,
  ReplenishmentItem,
  ReservationRow,
  TransferRow,
  TurnoverItem,
} from "./api";

export const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const HASH = "a".repeat(64);
export const NEW_HASH = "b".repeat(64);

export const LOC_PRINCIPAL: LocationRow = { id: id(1), businessUnitId: null, name: "Depósito principal", code: "PRINCIPAL", isDefaultForSales: true, active: true };
export const LOC_LOJA: LocationRow = { id: id(2), businessUnitId: id(900), name: "Loja Centro", code: "LOJA", isDefaultForSales: true, active: true };

/** A unidade de medida vem do catálogo (`skillFields.unidade`, como `catalogItemToProducts` monta). */
export const PROD_CAFE = { id: id(11), name: "Café torrado 500 g", sku: "CAFE-500", skillFields: { unidade: "PCT" } };
export const PROD_LEITE = { id: id(12), name: "Leite integral 1 L", sku: "LEITE-1L", skillFields: { unidade: "UN" } };
export const PRODUCTS = [PROD_CAFE, PROD_LEITE];

/** Unidades de negócio da empresa (`GET /api/business-units`): a do depósito "Loja Centro" e uma ainda sem depósito. */
export const UNIT_CENTRO = { id: id(900), companyId: "empresa-a", code: "CENTRO", name: "Filial Centro", status: "ACTIVE" };
export const UNIT_NORTE = { id: id(901), companyId: "empresa-a", code: "NORTE", name: "Filial Norte", status: "ACTIVE" };

export interface InventorySettingsRow { reserveOnSalesOrder: boolean; expiryAlertDays: number; version: number }

/**
 * O que `@/features/catalog/lookups` devolve nos testes (nenhuma chamada ao catálogo).
 * `searchPending` simula a busca enquanto digita que ainda não chegou do servidor (o leitor de código manda os caracteres e
 * o Enter em poucos milissegundos): o gancho fica sem dado, e só as buscas por `await` (código exato e nome) respondem.
 */
export function catalogLookupsMock(searchPending: () => boolean = () => false) {
  const byName = (term: string) => {
    const q = term.trim().toLowerCase();
    return q ? PRODUCTS.filter((product) => product.name.toLowerCase().includes(q)) : [];
  };
  return {
    useCatalogProducts: () => ({ data: PRODUCTS, isSuccess: true, isPending: false, isError: false }),
    useCatalogProductSearch: (term: string) => {
      if (searchPending()) return { data: undefined, isFetching: true, isError: false, isSuccess: false };
      const data = byName(term);
      return { data, isFetching: false, isError: false, isSuccess: term.trim().length > 0 };
    },
    /** Busca exata por código (id ou SKU, sem caixa), como `/api/catalog/items?code=`. */
    findCatalogProductByCode: async (code: string) => {
      const wanted = code.trim().toLowerCase();
      return PRODUCTS.find((product) => product.id === code.trim() || product.sku.toLowerCase() === wanted) ?? null;
    },
    searchCatalogProducts: async (term: string) => byName(term),
  };
}

export function balanceRow(overrides: Partial<BalanceRow> = {}): BalanceRow {
  return {
    locationId: LOC_PRINCIPAL.id, locationCode: LOC_PRINCIPAL.code, businessUnitId: null,
    productId: PROD_CAFE.id, productName: PROD_CAFE.name, lotId: null, lotCode: null, expiresOn: null,
    onHandMilli: 10_000, reservedMilli: 2_000, blockedMilli: 1_000, availableMilli: 7_000, companyQtyMilli: 10_000,
    belowMinimum: false, stockValueCents: 4_000, costUnknown: false, averageUnitCost: "0.4000",
    ...overrides,
  };
}

export function movementRow(overrides: Partial<MovementRow> = {}): MovementRow {
  return {
    id: id(101), createdAt: "2026-12-14T13:30:00.000Z", kind: "sale_output", origin: { kind: "venda", id: id(501), lineId: id(601) },
    productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id, lotId: null, inQtyMilli: 0, outQtyMilli: 3_000,
    resultingCompanyQtyMilli: 7_000, reversesMovementId: null, returnedMovementId: null, reason: null,
    valueCents: 1_200, resultingValueCents: 2_800, averageUnitCost: "0.4000",
    ...overrides,
  };
}

export function lotRow(overrides: Partial<LotRow> = {}): LotRow {
  return {
    id: id(301), productId: PROD_LEITE.id, productName: PROD_LEITE.name, code: "L2026-12", manufacturedOn: "2026-10-01", expiresOn: "2027-03-01",
    supplierPartyId: null, locationId: LOC_PRINCIPAL.id, locationCode: LOC_PRINCIPAL.code, businessUnitId: null,
    onHandMilli: 12_000, reservedMilli: 0, blockedMilli: 0, availableMilli: 12_000, expired: false,
    ...overrides,
  };
}

export function reservationRow(overrides: Partial<ReservationRow> = {}): ReservationRow {
  return {
    id: id(401), owner: { kind: "manual", id: "manual-chave-0001", lineId: PROD_CAFE.id }, productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id,
    lotId: null, qtyMilli: 2_000, status: "ativa", expiresAt: null, reason: "Separado para o cliente Maria", createdAt: "2026-12-14T12:00:00.000Z",
    createdBy: "u1", consumedAt: null, releasedAt: null,
    ...overrides,
  };
}

export function blockRow(overrides: Partial<BlockRow> = {}): BlockRow {
  return {
    id: id(501), productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id, lotId: null, qtyMilli: 1_000, reason: "Embalagem amassada",
    createdAt: "2026-12-14T12:00:00.000Z", createdBy: "u1", release: null,
    ...overrides,
  };
}

export function transferRow(overrides: Partial<TransferRow> = {}): TransferRow {
  return {
    id: id(701), fromLocationId: LOC_PRINCIPAL.id, toLocationId: LOC_LOJA.id, status: "rascunho", version: 1, reason: null,
    items: [{ id: id(711), lineNo: 1, productId: PROD_CAFE.id, lotId: null, qtyMilli: 5_000 }],
    createdAt: "2026-12-14T12:00:00.000Z", createdBy: "u1", completedAt: null, completedBy: null, completedValueCents: null,
    cancelledAt: null, cancelledBy: null, cancelReason: null,
    ...overrides,
  };
}

/* ------------------------------------------------------------------------------------------------
 * F5-F3 — inventário, ficha técnica, produção e indicadores (dados SINTETICO)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Inventário em contagem, CEGO. De propósito, a linha do café traz `snapshotQtyMilli` (9.876): o servidor de verdade não manda
 * o retrato na contagem cega; aqui ele vem para provar que a tela não o mostra mesmo assim.
 */
export function countRow(overrides: Partial<InventoryCount> = {}): InventoryCount {
  return {
    id: id(801), locationId: LOC_PRINCIPAL.id, status: "contando", blind: true, version: 2, productIds: null, reason: "Inventário SINTETICO de dezembro",
    openedAt: "2026-12-15T12:00:00.000Z", createdBy: "u1", closedAt: null, closedBy: null, approvedAt: null, approvedBy: null, selfApproved: null,
    cancelledAt: null, cancelledBy: null, cancelReason: null,
    lines: [
      { lineId: id(811), baseLineId: id(811), productId: PROD_CAFE.id, lotId: null, newLot: null, snapshotQtyMilli: 9_876, counted: false, countedQtyMilli: null, countedBy: null, countedAt: null, recountOf: null, recounts: 0 },
      { lineId: id(812), baseLineId: id(812), productId: PROD_LEITE.id, lotId: null, newLot: null, counted: true, countedQtyMilli: 11_000, countedBy: "u2", countedAt: "2026-12-15T12:30:00.000Z", recountOf: null, recounts: 0 },
    ],
    ...overrides,
  };
}

export const COUNT_IN_REVIEW = countRow({
  id: id(802), status: "em_revisao", closedAt: "2026-12-15T13:00:00.000Z", closedBy: "u2",
  lines: [
    { lineId: id(821), baseLineId: id(821), productId: PROD_CAFE.id, lotId: null, newLot: null, counted: true, countedQtyMilli: 9_000, countedBy: "u2", countedAt: "2026-12-15T12:40:00.000Z", recountOf: null, recounts: 0 },
    { lineId: id(822), baseLineId: id(822), productId: PROD_LEITE.id, lotId: null, newLot: null, counted: true, countedQtyMilli: 12_000, countedBy: "u2", countedAt: "2026-12-15T12:45:00.000Z", recountOf: null, recounts: 0 },
  ],
});

export function bomRow(overrides: Partial<BillOfMaterials> = {}): BillOfMaterials {
  return {
    id: id(851), productId: PROD_CAFE.id, version: 1, validFrom: "2026-12-01", validTo: null, notes: "Ficha SINTETICO",
    items: [{ id: id(852), lineNo: 1, productId: PROD_LEITE.id, factor4: 2_500 }], createdAt: "2026-12-01T10:00:00.000Z", createdBy: "u1",
    ...overrides,
  };
}

export function productionRow(overrides: Partial<ProductionOrder> = {}): ProductionOrder {
  return {
    id: id(861), productId: PROD_CAFE.id, bomId: id(851), locationId: LOC_PRINCIPAL.id, qtyMilli: 4_000, outputLot: null, status: "rascunho", version: 1,
    reason: null, items: [{ id: id(871), lineNo: 1, productId: PROD_LEITE.id, factor4: 2_500, qtyMilli: 1_000, roundedToZero: false }],
    createdAt: "2026-12-15T09:00:00.000Z", createdBy: "u1", completedAt: null, completedBy: null, extraCostCents: null, consumedValueCents: null, outputValueCents: null,
    cancelledAt: null, cancelledBy: null, cancelReason: null, reversedAt: null, reversedBy: null, reverseReason: null,
    ...overrides,
  };
}

export const PRODUCTION_DONE = productionRow({
  id: id(862), status: "concluida", completedAt: "2026-12-15T11:00:00.000Z", completedBy: "u1", extraCostCents: 500, consumedValueCents: 2_800, outputValueCents: 3_300,
});

export const ABC_ITEMS: AbcItem[] = [
  { rank: 1, productId: PROD_CAFE.id, productName: PROD_CAFE.name, cls: "A", sharePpm: 750_000, cumulativePpm: 750_000, consumedQtyMilli: 30_000, consumedValueCents: 12_000, noMovement: false },
  { rank: 2, productId: PROD_LEITE.id, productName: PROD_LEITE.name, cls: "B", sharePpm: 200_000, cumulativePpm: 950_000, consumedQtyMilli: 40_000, consumedValueCents: 3_200, noMovement: false },
  { rank: 3, productId: id(13), productName: "Açúcar 1 kg SINTETICO", cls: "C", sharePpm: 50_000, cumulativePpm: 1_000_000, consumedQtyMilli: 4_000, consumedValueCents: 800, noMovement: false },
];

export const TURNOVER_ITEMS: TurnoverItem[] = [
  {
    productId: PROD_CAFE.id, productName: PROD_CAFE.name, consumedQtyMilli: 30_000, openingQtyMilli: 20_000, closingQtyMilli: 10_000, averageQtyMilli: 15_000,
    turnsByQuantity: "2.00", coverageDaysByQuantity: "10.00", value: { cogsCents: 12_000, openingValueCents: 8_000, closingValueCents: 4_000, averageValueCents: 6_000, turns: "2.00", coverageDays: "10.00" },
    costUnknown: false, ledgerConsistent: true,
  },
  {
    productId: PROD_LEITE.id, productName: PROD_LEITE.name, consumedQtyMilli: 0, openingQtyMilli: 12_000, closingQtyMilli: 12_000, averageQtyMilli: 12_000,
    turnsByQuantity: "0.00", coverageDaysByQuantity: null, value: null, costUnknown: false, ledgerConsistent: true,
  },
];

export const REPLENISHMENT_ITEMS: ReplenishmentItem[] = [
  {
    productId: PROD_CAFE.id, productName: PROD_CAFE.name, onHandMilli: 10_000, reservedMilli: 2_000, blockedMilli: 1_000, expiredMilli: 0, availableMilli: 7_000,
    openPurchaseMilli: 0, minMilli: 10_000, maxMilli: 30_000, multipleMilli: 12_000, suggestedMilli: 24_000, status: "comprar", consumedQtyMilli: 30_000, coverageDaysByQuantity: "7.00",
  },
  {
    productId: PROD_LEITE.id, productName: PROD_LEITE.name, onHandMilli: 12_000, reservedMilli: 0, blockedMilli: 0, expiredMilli: 0, availableMilli: 12_000,
    openPurchaseMilli: 0, minMilli: 5_000, maxMilli: 20_000, multipleMilli: null, suggestedMilli: 0, status: "acima_do_minimo", consumedQtyMilli: 0, coverageDaysByQuantity: null,
  },
];

export interface FakeCall { method: string; path: string; query?: Record<string, unknown>; body?: Record<string, unknown> }

export interface FakeInventory {
  locations: LocationRow[];
  balances: BalanceRow[];
  movements: MovementRow[];
  lots: LotRow[];
  reservations: ReservationRow[];
  blocks: BlockRow[];
  transfers: TransferRow[];
  costVisible: boolean;
  /** Valor ESTIMADO (prévia) e valor REAL (resultado) que o servidor devolve, para provar que a tela distingue os dois. */
  estimatedCents: number;
  realCents: number;
  /** Disponível na origem que a prévia da transferência informa por produto. */
  available: Record<string, number>;
  /** Hash da prévia que o servidor aceita agora; trocar entre a prévia e a confirmação simula "mudou depois da prévia". */
  hash: string;
  /** A prévia da transferência vem com `costVisible` mas sem o valor estimado (custo indisponível, não falta de permissão). */
  estimateMissing: boolean;
  /** Unidades de negócio da empresa (todas as ativas, como o servidor devolve). */
  businessUnits: Array<typeof UNIT_CENTRO>;
  /** Configurações do estoque da empresa (`GET/PUT /api/inventory/v2/settings`, contrato do Lote A da FIX-O7). */
  settings: InventorySettingsRow;
  /** F5-F3. */
  counts: InventoryCount[];
  boms: BillOfMaterials[];
  productionOrders: ProductionOrder[];
  abc: AbcItem[];
  turnover: TurnoverItem[];
  replenishment: ReplenishmentItem[];
  /** O recorte das análises é a empresa inteira (giro em valor) ou um depósito. */
  wholeCompany: boolean;
  /** Erro que o caminho devolve (a chave é "MÉTODO /caminho/:id"). */
  failures: Record<string, unknown>;
  calls: FakeCall[];
  /** FIX-O8 G-24: próximo número para os ids que o servidor falso cria (sequenciais, nunca repetidos). */
  seq: number;
  /** FIX-O10C: o que está preso (reservado/bloqueado) na falta de cada produto, como a revisão do servidor devolve. */
  countHolds?: Record<string, { availableQtyMilli: number; reservedQtyMilli: number; blockedQtyMilli: number; releasesBlockedQtyMilli: number; shortageOnReservedQtyMilli: number }>;
}

export function newFake(partial: Partial<FakeInventory> = {}): FakeInventory {
  return {
    locations: [LOC_PRINCIPAL, LOC_LOJA],
    balances: [balanceRow()],
    movements: [movementRow()],
    lots: [lotRow()],
    reservations: [reservationRow()],
    blocks: [blockRow()],
    transfers: [transferRow()],
    costVisible: true,
    estimatedCents: 2_000,
    realCents: 2_150,
    available: { [PROD_CAFE.id]: 7_000, [PROD_LEITE.id]: 12_000 },
    hash: HASH,
    estimateMissing: false,
    businessUnits: [UNIT_CENTRO, UNIT_NORTE],
    settings: { reserveOnSalesOrder: false, expiryAlertDays: 30, version: 1 },
    counts: [countRow(), COUNT_IN_REVIEW],
    boms: [bomRow()],
    productionOrders: [productionRow(), PRODUCTION_DONE],
    abc: ABC_ITEMS,
    turnover: TURNOVER_ITEMS,
    replenishment: REPLENISHMENT_ITEMS,
    wholeCompany: true,
    failures: {},
    calls: [],
    seq: 2_000,
    ...partial,
  };
}

/** Id novo e sequencial do servidor falso. */
function nextId(server: FakeInventory): string {
  server.seq += 1;
  return id(server.seq);
}

/** Página pedida (`page`, `pageSize`) como o servidor de verdade corta a lista. */
function pageSlice<T>(items: T[], query: Record<string, unknown>): { items: T[]; page: number; pageSize: number; total: number } {
  const page = Math.max(1, Number(query.page ?? 1));
  const pageSize = Math.max(1, Number(query.pageSize ?? 50));
  return { items: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length };
}

/** "0.3333" → 3333 (fator ×10⁴), como o servidor converte o texto de máquina da ficha técnica. */
function factor4Of(text: unknown): number {
  const [whole = "0", fraction = ""] = String(text).split(".");
  return Number(whole) * 10_000 + Number(fraction.padEnd(4, "0").slice(0, 4));
}

/** A máquina de estados do inventário no servidor: fora da etapa certa, 409. */
function requireCountState(count: InventoryCount, allowed: readonly InventoryCount["status"][]): void {
  if (!allowed.includes(count.status)) throw apiError(409, "INVENTORY_COUNT_STATE", "O inventário está em outra etapa para esta ação.");
}

function queryOf(arg: unknown): Record<string, unknown> {
  return ((arg as { query?: Record<string, unknown> } | undefined)?.query ?? {}) as Record<string, unknown>;
}

/** As rotas do estoque como o servidor as responde (`{ success, data }`). */
export function inventoryRoutes(server: FakeInventory): ApiRoutes {
  const fail = (method: string, pattern: string) => {
    const error = server.failures[`${method} ${pattern}`];
    if (error) throw error;
  };
  const found = <T extends { id: string }>(rows: T[], rowId: string): T => {
    const row = rows.find((item) => item.id === rowId);
    if (!row) throw apiError(404, "INVENTORY_NOT_FOUND", "Não encontrado nesta empresa.");
    return row;
  };

  return {
    get: (path, arg) => {
      const query = queryOf(arg);
      server.calls.push({ method: "GET", path, ...(Object.keys(query).length ? { query } : {}) });
      if (path === "/api/inventory/v2/locations") { fail("GET", "/locations"); return ok({ items: server.locations }); }
      if (path === "/api/business-units") { fail("GET", "/business-units"); return ok(server.businessUnits); }
      if (path === "/api/inventory/v2/settings") { fail("GET", "/settings"); return ok({ settings: { ...server.settings } }); }
      if (path === "/api/inventory/v2/balances") {
        fail("GET", "/balances");
        let items = server.balances;
        if (query.locationId) items = items.filter((row) => row.locationId === query.locationId);
        if (query.productId) items = items.filter((row) => row.productId === query.productId);
        if (query.lotId) items = items.filter((row) => row.lotId === query.lotId);
        if (query.belowMinimum === "true" || query.belowMinimum === true) items = items.filter((row) => row.belowMinimum);
        return ok({ items, page: 1, pageSize: 50, total: items.length, costVisible: server.costVisible });
      }
      if (path === "/api/inventory/v2/movements") {
        fail("GET", "/movements");
        return ok({ items: server.movements, nextCursor: null, costVisible: server.costVisible });
      }
      let match = /^\/api\/inventory\/v2\/movements\/([^/]+)\/reverse-preview$/u.exec(path);
      if (match) {
        fail("GET", "/movements/:id/reverse-preview");
        const movement = found(server.movements, match[1]!);
        const base = {
          movementId: movement.id, kind: movement.kind, productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId,
          qtyMilli: movement.inQtyMilli || movement.outQtyMilli, direction: (movement.inQtyMilli ?? 0) > 0 ? "out" : "in", previewHash: server.hash,
        };
        return ok(server.costVisible
          ? { ...base, estimatedValueCents: server.estimatedCents, estimated: true, originalValueCents: movement.valueCents ?? 0 }
          : { ...base, cost: "custo: sem permissão" });
      }
      if (path === "/api/inventory/v2/lots") {
        fail("GET", "/lots");
        let items = server.lots;
        if (query.productId) items = items.filter((row) => row.productId === query.productId);
        if (query.locationId) items = items.filter((row) => row.locationId === query.locationId);
        if (typeof query.expiringBefore === "string") items = items.filter((row) => row.expiresOn !== null && row.expiresOn <= String(query.expiringBefore));
        return ok({ items, page: 1, pageSize: 50, total: items.length });
      }
      if (path === "/api/inventory/v2/reservations") {
        fail("GET", "/reservations");
        const items = query.status ? server.reservations.filter((row) => row.status === query.status) : server.reservations;
        return ok({ items, page: 1, pageSize: 50, total: items.length });
      }
      if (path === "/api/inventory/v2/blocks") {
        fail("GET", "/blocks");
        const items = query.open === "true" ? server.blocks.filter((row) => row.release === null) : server.blocks;
        return ok({ items, page: 1, pageSize: 50, total: items.length });
      }
      if (path === "/api/inventory/v2/transfers") {
        fail("GET", "/transfers");
        const items = query.status ? server.transfers.filter((row) => row.status === query.status) : server.transfers;
        return ok({ items: items.map((row) => stripCost(row, server.costVisible)), page: 1, pageSize: 50, total: items.length, costVisible: server.costVisible });
      }
      match = /^\/api\/inventory\/v2\/transfers\/([^/]+)\/preview$/u.exec(path);
      if (match) {
        fail("GET", "/transfers/:id/preview");
        const transfer = found(server.transfers, match[1]!);
        const lines = transfer.items.map((item) => ({
          itemId: item.id, lineNo: item.lineNo, productId: item.productId, lotId: item.lotId, qtyMilli: item.qtyMilli,
          availableQtyMilli: server.available[item.productId] ?? 0, sufficient: (server.available[item.productId] ?? 0) >= item.qtyMilli,
          ...(server.costVisible && !server.estimateMissing ? { estimatedValueCents: server.estimatedCents } : {}),
        }));
        const cost = server.costVisible
          ? (server.estimateMissing ? {} : { estimatedValueCents: server.estimatedCents, estimated: true })
          : { cost: "custo: sem permissão" };
        return ok({ transfer: stripCost(transfer, server.costVisible), previewHash: server.hash, lines, costVisible: server.costVisible, ...cost });
      }
      match = /^\/api\/inventory\/v2\/transfers\/([^/]+)$/u.exec(path);
      if (match) { fail("GET", "/transfers/:id"); return ok({ transfer: stripCost(found(server.transfers, match[1]!), server.costVisible), costVisible: server.costVisible }); }
      const f3 = f3Get(server, path, query, fail, found);
      if (f3 !== undefined) return f3;
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, arg) => {
      const body = (arg ?? {}) as Record<string, unknown>;
      server.calls.push({ method: "POST", path, body });
      if (path === "/api/inventory/v2/movements") {
        fail("POST", "/movements");
        if (typeof body.idempotencyKey !== "string" || body.idempotencyKey.length < 16) throw apiError(400, "VALIDATION_ERROR", "Chave de idempotência inválida.");
        const value = body.kind === "entry" ? Number(body.valueCents) : server.realCents;
        return ok({
          movements: [{
            id: id(150), kind: body.kind, productId: body.productId, locationId: body.locationId, lotId: body.lotId ?? null, qtyMilli: body.qtyMilli,
            replayed: false, lowStock: false, resultingCompanyQtyMilli: 5_000, resultingLocationOnHandMilli: 5_000,
            ...(server.costVisible ? { valueCents: value, costDifferenceCents: 0, resultingValueCents: 9_000 } : {}),
          }],
          replayed: false, costVisible: server.costVisible,
        });
      }
      let match = /^\/api\/inventory\/v2\/movements\/([^/]+)\/reverse$/u.exec(path);
      if (match) {
        fail("POST", "/movements/:id/reverse");
        if (body.previewHash !== server.hash) throw apiError(409, "INVENTORY_PREVIEW_STALE", "O movimento mudou depois da prévia. Veja a prévia de novo e confirme.");
        return ok({
          movements: [{
            id: id(151), kind: "adjustment", productId: PROD_CAFE.id, locationId: LOC_PRINCIPAL.id, lotId: null, qtyMilli: 3_000, replayed: false, lowStock: false,
            resultingCompanyQtyMilli: 10_000, resultingLocationOnHandMilli: 10_000,
            ...(server.costVisible ? { valueCents: server.realCents, costDifferenceCents: 0, resultingValueCents: 4_000 } : {}),
          }],
          replayed: false, costVisible: server.costVisible,
        });
      }
      if (path === "/api/inventory/v2/locations") {
        fail("POST", "/locations");
        const location: LocationRow = {
          id: id(3), businessUnitId: (body.businessUnitId as string | null) ?? null, name: String(body.name), code: String(body.code).toUpperCase(),
          isDefaultForSales: body.isDefaultForSales === true, active: true,
        };
        server.locations = [...server.locations, location];
        return ok({ location });
      }
      if (path === "/api/inventory/v2/reservations") {
        fail("POST", "/reservations");
        const row = reservationRow({ id: id(402), productId: String(body.productId), locationId: String(body.locationId), qtyMilli: Number(body.qtyMilli), reason: String(body.reason) });
        server.reservations = [row, ...server.reservations];
        return ok({ reservation: row, replayed: false });
      }
      match = /^\/api\/inventory\/v2\/reservations\/([^/]+)\/release$/u.exec(path);
      if (match) {
        fail("POST", "/reservations/:id/release");
        const row = found(server.reservations, match[1]!);
        const released = { ...row, status: "liberada" as const, releasedAt: "2026-12-15T10:00:00.000Z" };
        server.reservations = server.reservations.map((item) => (item.id === row.id ? released : item));
        return ok({ reservation: released, replayed: false });
      }
      if (path === "/api/inventory/v2/blocks") {
        fail("POST", "/blocks");
        const row = blockRow({ id: id(502), productId: String(body.productId), locationId: String(body.locationId), qtyMilli: Number(body.qtyMilli), reason: String(body.reason) });
        server.blocks = [row, ...server.blocks];
        return ok({ block: row, replayed: false });
      }
      match = /^\/api\/inventory\/v2\/blocks\/([^/]+)\/release$/u.exec(path);
      if (match) {
        fail("POST", "/blocks/:id/release");
        const row = found(server.blocks, match[1]!);
        const released = { ...row, release: { id: id(503), reason: String(body.reason), releasedAt: "2026-12-15T10:00:00.000Z", releasedBy: "u1" } };
        server.blocks = server.blocks.map((item) => (item.id === row.id ? released : item));
        return ok({ block: released, replayed: false });
      }
      if (path === "/api/inventory/v2/transfers") {
        fail("POST", "/transfers");
        const items = (body.items as Array<{ productId: string; lotId: string | null; qtyMilli: number }>).map((item, index) => ({ id: id(720 + index), lineNo: index + 1, ...item }));
        const transfer = transferRow({ id: id(702), fromLocationId: String(body.fromLocationId), toLocationId: String(body.toLocationId), items, reason: (body.reason as string | null) ?? null });
        server.transfers = [transfer, ...server.transfers];
        return ok({ transfer, replayed: false, costVisible: server.costVisible });
      }
      match = /^\/api\/inventory\/v2\/transfers\/([^/]+)\/complete$/u.exec(path);
      if (match) {
        fail("POST", "/transfers/:id/complete");
        if (body.previewHash !== server.hash) throw apiError(409, "INVENTORY_PREVIEW_STALE", "A transferência mudou depois da prévia. Veja a prévia de novo e confirme.");
        const row = found(server.transfers, match[1]!);
        const done = { ...row, status: "concluida" as const, completedAt: "2026-12-15T10:00:00.000Z", completedBy: "u1", completedValueCents: server.realCents };
        server.transfers = server.transfers.map((item) => (item.id === row.id ? done : item));
        return ok({ transfer: stripCost(done, server.costVisible), movements: [], replayed: false, costVisible: server.costVisible });
      }
      match = /^\/api\/inventory\/v2\/transfers\/([^/]+)\/cancel$/u.exec(path);
      if (match) {
        fail("POST", "/transfers/:id/cancel");
        const row = found(server.transfers, match[1]!);
        const cancelled = { ...row, status: "cancelada" as const, cancelledAt: "2026-12-15T10:00:00.000Z", cancelReason: String(body.reason) };
        server.transfers = server.transfers.map((item) => (item.id === row.id ? cancelled : item));
        return ok({ transfer: cancelled, replayed: false, costVisible: server.costVisible });
      }
      const f3 = f3Post(server, path, body, fail, found);
      if (f3 !== undefined) return f3;
      throw new Error(`POST inesperado ${path}`);
    },
    patch: (path, arg) => {
      const body = (arg ?? {}) as Record<string, unknown>;
      server.calls.push({ method: "PATCH", path, body });
      const match = /^\/api\/inventory\/v2\/locations\/([^/]+)$/u.exec(path);
      if (!match) throw new Error(`PATCH inesperado ${path}`);
      fail("PATCH", "/locations/:id");
      const row = found(server.locations, match[1]!);
      const next = { ...row, ...body } as LocationRow;
      server.locations = server.locations.map((item) => (item.id === row.id ? next : item));
      return ok({ location: next });
    },
  };
}

/**
 * `PUT /api/inventory/v2/settings` como o contrato do Lote A da FIX-O7 o descreve: corpo `{ reserveOnSalesOrder,
 * expiryAlertDays, expectedVersion }`, resposta `{ settings: { reserveOnSalesOrder, expiryAlertDays, version } }` (como o
 * plugin do Lote A responde); versão velha → 409.
 * (`routeApi` só liga get/post/patch/delete: o teste liga o `put` com esta função.)
 */
export function inventoryPut(server: FakeInventory): (path: string, arg?: unknown) => unknown {
  return (path, arg) => {
    const body = (arg ?? {}) as Record<string, unknown>;
    server.calls.push({ method: "PUT", path, body });
    if (path !== "/api/inventory/v2/settings") throw new Error(`PUT inesperado ${path}`);
    const error = server.failures["PUT /settings"];
    if (error) throw error;
    if (body.expectedVersion !== server.settings.version) {
      throw apiError(409, "INVENTORY_SETTINGS_CONCURRENT_UPDATE", "As configurações mudaram depois que você abriu a tela. Confira os valores atuais e salve de novo.");
    }
    server.settings = { reserveOnSalesOrder: body.reserveOnSalesOrder === true, expiryAlertDays: Number(body.expiryAlertDays), version: server.settings.version + 1 };
    return ok({ settings: { ...server.settings } });
  };
}

type Fail = (method: string, pattern: string) => void;
type Found = <T extends { id: string }>(rows: T[], rowId: string) => T;

/** Saldo esperado que a revisão do inventário falso usa (o servidor de verdade calcula pelo retrato e pelo razão). */
const EXPECTED: Record<string, number> = { [PROD_CAFE.id]: 10_000, [PROD_LEITE.id]: 12_000 };

function reviewLines(server: FakeInventory, count: InventoryCount) {
  return count.lines.map((line) => {
    const expected = EXPECTED[line.productId] ?? 0;
    const difference = line.countedQtyMilli === null ? null : line.countedQtyMilli - expected;
    const estimated = difference ? server.estimatedCents : null;
    return {
      lineId: line.lineId, productId: line.productId, lotId: line.lotId, newLot: line.newLot, counted: line.counted, snapshotQtyMilli: expected,
      movementsDuringCountMilli: line.counted ? 0 : null, expectedQtyMilli: expected, countedQtyMilli: line.countedQtyMilli, countedBy: line.countedBy,
      countedAt: line.countedAt, differenceMilli: difference, direction: difference === null || difference === 0 ? null : difference < 0 ? "out" : "in",
      ...(server.costVisible ? { estimatedValueCents: estimated, costUnknown: false } : {}),
      holds: difference !== null && difference < 0 ? server.countHolds?.[line.productId] ?? null : null,
    };
  });
}

function countOut(server: FakeInventory, count: InventoryCount): InventoryCount {
  if (server.costVisible && count.status === "aprovada") return count;
  const { approvedShortageCents: _shortage, approvedSurplusCents: _surplus, ...rest } = count;
  return rest;
}

function orderOut(server: FakeInventory, order: ProductionOrder): ProductionOrder {
  if (server.costVisible) return order;
  const {
    extraCostCents: _extra, consumedValueCents: _consumed, outputValueCents: _output,
    reversedOutputValueCents: _reversedOutput, reversedConsumedValueCents: _reversedConsumed, reverseCostDifferenceCents: _difference, ...rest
  } = order;
  return rest;
}

/** Os movimentos que a produção concluída gravou (o acabado que entrou e cada componente que saiu), pelo valor exato. */
function reverseMovements(order: ProductionOrder) {
  return [
    { id: id(880), kind: "production_output", itemId: null, productId: order.productId, locationId: order.locationId, lotId: null, qtyMilli: order.qtyMilli, valueCents: order.outputValueCents ?? 0 },
    ...order.items.map((item, index) => ({
      id: id(881 + index), kind: "production_consume", itemId: item.id, productId: item.productId, locationId: order.locationId, lotId: null, qtyMilli: item.qtyMilli,
      valueCents: index === 0 ? (order.consumedValueCents ?? 0) : 0,
    })),
  ];
}

function analyticsHeader(server: FakeInventory, page: { page: number; pageSize: number; total: number }) {
  return {
    generatedAt: "2026-12-15T12:00:00.000Z", source: "razão de estoque", period: { from: "2026-11-16", to: "2026-12-15", days: 30, timeZone: "America/Sao_Paulo" },
    scope: { locationIds: [LOC_PRINCIPAL.id, LOC_LOJA.id], wholeCompany: server.wholeCompany }, costVisible: server.costVisible,
    page: page.page, pageSize: page.pageSize, total: page.total,
  };
}

function f3Get(server: FakeInventory, path: string, query: Record<string, unknown>, fail: Fail, found: Found): unknown {
  if (path === "/api/inventory/v2/counts") {
    fail("GET", "/counts");
    const items = query.status ? server.counts.filter((row) => row.status === query.status) : server.counts;
    return ok({ items: items.map((row) => countOut(server, row)), page: 1, pageSize: 50, total: items.length, costVisible: server.costVisible });
  }
  let match = /^\/api\/inventory\/v2\/counts\/([^/]+)\/review$/u.exec(path);
  if (match) {
    fail("GET", "/counts/:id/review");
    const count = found(server.counts, match[1]!);
    if (count.status !== "em_revisao") throw apiError(409, "INVENTORY_COUNT_STATE", "O inventário está em outra etapa para esta ação.");
    const lines = reviewLines(server, count);
    return ok({
      count: countOut(server, count), previewHash: server.hash, uncountedLines: lines.filter((line) => !line.counted).length, lines, costVisible: server.costVisible,
      reservedShortageLineIds: lines.filter((line) => (line.holds?.shortageOnReservedQtyMilli ?? 0) > 0).map((line) => line.lineId),
      ...(server.costVisible ? { estimatedShortageCents: server.estimatedCents, estimatedSurplusCents: 0, estimated: true } : { cost: "custo: sem permissão" }),
    });
  }
  match = /^\/api\/inventory\/v2\/counts\/([^/]+)$/u.exec(path);
  if (match) { fail("GET", "/counts/:id"); return ok({ count: countOut(server, found(server.counts, match[1]!)), costVisible: server.costVisible }); }
  if (path === "/api/inventory/v2/boms") {
    fail("GET", "/boms");
    const items = query.productId ? server.boms.filter((row) => row.productId === query.productId) : server.boms;
    return ok({ items, page: 1, pageSize: 50, total: items.length });
  }
  if (path === "/api/inventory/v2/production-orders") {
    fail("GET", "/production-orders");
    const items = query.status ? server.productionOrders.filter((row) => row.status === query.status) : server.productionOrders;
    return ok({ items: items.map((row) => orderOut(server, row)), page: 1, pageSize: 50, total: items.length, costVisible: server.costVisible });
  }
  match = /^\/api\/inventory\/v2\/production-orders\/([^/]+)\/preview$/u.exec(path);
  if (match) {
    fail("GET", "/production-orders/:id/preview");
    const order = found(server.productionOrders, match[1]!);
    const extra = Number(query.extraCostCents ?? 0);
    const lines = order.items.map((item) => ({
      itemId: item.id, lineNo: item.lineNo, productId: item.productId, qtyMilli: item.qtyMilli, roundedToZero: item.roundedToZero,
      availableQtyMilli: server.available[item.productId] ?? 0, sufficient: (server.available[item.productId] ?? 0) >= item.qtyMilli,
      ...(server.costVisible ? { estimatedValueCents: server.estimatedCents } : {}),
    }));
    return ok({
      order: orderOut(server, order), previewHash: server.hash, sufficient: lines.every((line) => line.sufficient), lines, costVisible: server.costVisible,
      ...(server.costVisible
        ? { extraCostCents: extra, estimatedConsumedValueCents: server.estimatedCents, estimatedOutputValueCents: server.estimatedCents + extra, estimated: true }
        : { cost: "custo: sem permissão" }),
    });
  }
  match = /^\/api\/inventory\/v2\/production-orders\/([^/]+)\/reverse-preview$/u.exec(path);
  if (match) {
    fail("GET", "/production-orders/:id/reverse-preview");
    const order = found(server.productionOrders, match[1]!);
    if (order.status !== "concluida") throw apiError(409, "PRODUCTION_ORDER_STATE", "A ordem de produção está em outra etapa para esta ação.");
    const outputAvailableQtyMilli = server.available[order.productId] ?? 0;
    return ok({
      order: orderOut(server, order), previewHash: server.hash, sufficient: outputAvailableQtyMilli >= order.qtyMilli, outputAvailableQtyMilli,
      movements: reverseMovements(order).map(({ valueCents, ...movement }) => (server.costVisible ? { ...movement, valueCents } : movement)),
      costVisible: server.costVisible, ...(server.costVisible ? {} : { cost: "custo: sem permissão" }),
    });
  }
  match = /^\/api\/inventory\/v2\/production-orders\/([^/]+)$/u.exec(path);
  if (match) { fail("GET", "/production-orders/:id"); return ok({ order: orderOut(server, found(server.productionOrders, match[1]!)), costVisible: server.costVisible }); }
  if (path === "/api/inventory/v2/analytics/abc") {
    fail("GET", "/analytics/abc");
    const page = pageSlice(server.abc.map(({ consumedValueCents, ...item }) => (server.costVisible ? { ...item, consumedValueCents } : item)), query);
    const count = (cls: string) => server.abc.filter((item) => item.cls === cls).length;
    return ok({
      ...analyticsHeader(server, page), basis: server.costVisible ? "valor" : "quantidade", cuts: { aPpm: 800_000, bPpm: 950_000 },
      summary: { A: { products: count("A") }, B: { products: count("B") }, C: { products: count("C") }, ...(server.costVisible ? { totalConsumedValueCents: 16_000 } : {}) },
      items: page.items,
    });
  }
  if (path === "/api/inventory/v2/analytics/turnover") {
    fail("GET", "/analytics/turnover");
    const basis = !server.costVisible ? "sem_permissao" : server.wholeCompany ? "empresa" : "indisponivel_por_deposito";
    const page = pageSlice(server.turnover.map(({ value, costUnknown, ...item }) => (server.costVisible ? { ...item, value: basis === "empresa" ? value : null, costUnknown } : item)), query);
    return ok({
      ...analyticsHeader(server, page), valueBasis: basis, items: page.items,
      ...(server.costVisible ? { totals: basis === "empresa" ? { cogsCents: 12_000, openingValueCents: 8_000, closingValueCents: 4_000, averageValueCents: 6_000, turns: "2.00", coverageDays: "10.00" } : null } : {}),
    });
  }
  if (path === "/api/inventory/v2/analytics/replenishment") {
    fail("GET", "/analytics/replenishment");
    const page = pageSlice(query.onlySuggested === "true" ? server.replenishment.filter((item) => item.status === "comprar") : server.replenishment, query);
    return ok({ ...analyticsHeader(server, page), limitsScope: "empresa", items: page.items });
  }
  return undefined;
}

function f3Post(server: FakeInventory, path: string, body: Record<string, unknown>, fail: Fail, found: Found): unknown {
  const replace = (count: InventoryCount) => { server.counts = server.counts.map((item) => (item.id === count.id ? count : item)); };
  if (path === "/api/inventory/v2/counts") {
    fail("POST", "/counts");
    // Inventário parcial: só os produtos escolhidos (`productIds`); sem a lista, o depósito inteiro (aqui, o café).
    const productIds = Array.isArray(body.productIds) ? (body.productIds as string[]) : [PROD_CAFE.id];
    const count = countRow({
      id: nextId(server), locationId: String(body.locationId), status: "aberta", blind: body.blind === true, reason: (body.reason as string | null) ?? null,
      productIds: Array.isArray(body.productIds) ? productIds : null,
      lines: productIds.map((productId) => {
        const lineId = nextId(server);
        return { lineId, baseLineId: lineId, productId, lotId: null, newLot: null, counted: false, countedQtyMilli: null, countedBy: null, countedAt: null, recountOf: null, recounts: 0 };
      }),
    });
    server.counts = [count, ...server.counts];
    return ok({ count: countOut(server, count), replayed: false, costVisible: server.costVisible });
  }
  let match = /^\/api\/inventory\/v2\/counts\/([^/]+)\/items$/u.exec(path);
  if (match) {
    fail("POST", "/counts/:id/items");
    const count = found(server.counts, match[1]!);
    requireCountState(count, ["aberta", "contando"]);
    const items = body.items as Array<{ productId: string; lotId?: string | null; newLot?: InventoryCount["lines"][number]["newLot"]; qtyMilli: number; recountOf?: string | null }>;
    const sameLot = (line: InventoryCount["lines"][number], item: (typeof items)[number]) =>
      line.productId === item.productId && (line.newLot?.code ?? null) === (item.newLot?.code ?? null);
    let lines = count.lines.map((line) => {
      const item = items.find((entry) => sameLot(line, entry) && (!entry.recountOf || entry.recountOf === line.lineId));
      return item ? { ...line, counted: true, countedQtyMilli: item.qtyMilli, countedBy: "u1", countedAt: "2026-12-15T14:00:00.000Z", recounts: line.recounts + (item.recountOf ? 1 : 0) } : line;
    });
    for (const item of items) {
      if (!lines.some((line) => sameLot(line, item))) {
        const lineId = nextId(server);
        const newLot = item.newLot ? { code: item.newLot.code, expiresOn: item.newLot.expiresOn ?? null, manufacturedOn: item.newLot.manufacturedOn ?? null } : null;
        lines = [...lines, { lineId, baseLineId: lineId, productId: item.productId, lotId: item.lotId ?? null, newLot, counted: true, countedQtyMilli: item.qtyMilli, countedBy: "u1", countedAt: "2026-12-15T14:00:00.000Z", recountOf: null, recounts: 0 }];
      }
    }
    const next = { ...count, status: "contando" as const, lines };
    replace(next);
    return ok({ count: countOut(server, next), replayed: false, costVisible: server.costVisible });
  }
  match = /^\/api\/inventory\/v2\/counts\/([^/]+)\/close$/u.exec(path);
  if (match) {
    fail("POST", "/counts/:id/close");
    const count = found(server.counts, match[1]!);
    requireCountState(count, ["aberta", "contando"]);
    const next = { ...count, status: "em_revisao" as const, closedAt: "2026-12-15T15:00:00.000Z", closedBy: "u1" };
    replace(next);
    return ok({ count: countOut(server, next), replayed: false, costVisible: server.costVisible });
  }
  match = /^\/api\/inventory\/v2\/counts\/([^/]+)\/cancel$/u.exec(path);
  if (match) {
    fail("POST", "/counts/:id/cancel");
    const count = found(server.counts, match[1]!);
    requireCountState(count, ["aberta", "contando", "em_revisao"]);
    const next = { ...count, status: "cancelada" as const, cancelledAt: "2026-12-15T15:00:00.000Z", cancelReason: String(body.reason) };
    replace(next);
    return ok({ count: countOut(server, next), replayed: false, costVisible: server.costVisible });
  }
  match = /^\/api\/inventory\/v2\/counts\/([^/]+)\/approve$/u.exec(path);
  if (match) {
    fail("POST", "/counts/:id/approve");
    requireCountState(found(server.counts, match[1]!), ["em_revisao"]);
    if (body.previewHash !== server.hash) throw apiError(409, "INVENTORY_PREVIEW_STALE", "O inventário mudou depois da prévia. Veja a prévia de novo e confirme.");
    const count = found(server.counts, match[1]!);
    const lines = reviewLines(server, count).map((line) => ({ ...line, ...(server.costVisible ? { valueCents: line.differenceMilli ? server.realCents : 0 } : {}) }));
    const next = { ...count, status: "aprovada" as const, approvedAt: "2026-12-15T16:00:00.000Z", approvedBy: "u1", approvedShortageCents: server.realCents, approvedSurplusCents: 0 };
    replace(next);
    return ok({
      count: countOut(server, next), lines, movements: [], replayed: false, costVisible: server.costVisible,
      ...(server.costVisible ? { shortageCents: server.realCents, surplusCents: 0 } : { cost: "custo: sem permissão" }),
    });
  }
  if (path === "/api/inventory/v2/boms") {
    fail("POST", "/boms");
    const items = (body.items as Array<{ productId: string; quantity: string }>).map((item, index) => ({ id: nextId(server), lineNo: index + 1, productId: item.productId, factor4: factor4Of(item.quantity) }));
    const bom = bomRow({ id: nextId(server), productId: String(body.productId), version: 2, validFrom: String(body.validFrom), items });
    server.boms = [bom, ...server.boms];
    return ok({ bom, closed: null, replayed: false });
  }
  if (path === "/api/inventory/v2/production-orders") {
    fail("POST", "/production-orders");
    const order = productionRow({ id: nextId(server), productId: String(body.productId), locationId: String(body.locationId), qtyMilli: Number(body.qtyMilli) });
    server.productionOrders = [order, ...server.productionOrders];
    return ok({ order: orderOut(server, order), replayed: false, costVisible: server.costVisible });
  }
  const replaceOrder = (order: ProductionOrder) => { server.productionOrders = server.productionOrders.map((item) => (item.id === order.id ? order : item)); };
  match = /^\/api\/inventory\/v2\/production-orders\/([^/]+)\/complete$/u.exec(path);
  if (match) {
    fail("POST", "/production-orders/:id/complete");
    const order = found(server.productionOrders, match[1]!);
    if (order.status !== "rascunho") throw apiError(409, "PRODUCTION_ORDER_STATE", "A ordem de produção está em outra etapa para esta ação.");
    if (body.previewHash !== server.hash) throw apiError(409, "INVENTORY_PREVIEW_STALE", "A produção mudou depois da prévia. Veja a prévia de novo e confirme.");
    const extra = Number(body.extraCostCents ?? 0);
    const next = { ...order, status: "concluida" as const, completedAt: "2026-12-15T16:00:00.000Z", completedBy: "u1",
      extraCostCents: extra, consumedValueCents: server.realCents, outputValueCents: server.realCents + extra };
    replaceOrder(next);
    return ok({ order: orderOut(server, next), movements: [], replayed: false, costVisible: server.costVisible });
  }
  match = /^\/api\/inventory\/v2\/production-orders\/([^/]+)\/reverse$/u.exec(path);
  if (match) {
    fail("POST", "/production-orders/:id/reverse");
    const order = found(server.productionOrders, match[1]!);
    if (order.status !== "concluida") throw apiError(409, "PRODUCTION_ORDER_STATE", "A ordem de produção está em outra etapa para esta ação.");
    if (typeof body.idempotencyKey !== "string" || body.idempotencyKey.length < 16) throw apiError(400, "VALIDATION_ERROR", "Chave de idempotência inválida.");
    if (typeof body.reason !== "string" || body.reason.trim() === "") throw apiError(400, "VALIDATION_ERROR", "Motivo do estorno: de 1 a 500 caracteres.");
    if (body.previewHash !== server.hash) throw apiError(409, "INVENTORY_PREVIEW_STALE", "A ordem de produção mudou depois da prévia do estorno. Abra a prévia de novo e confirme.");
    const next: ProductionOrder = {
      ...order, status: "estornada", reversedAt: "2026-12-15T17:00:00.000Z", reversedBy: "u1", reverseReason: body.reason.trim(),
      reversedOutputValueCents: order.outputValueCents ?? 0, reversedConsumedValueCents: order.consumedValueCents ?? 0, reverseCostDifferenceCents: 0,
    };
    replaceOrder(next);
    return ok({ order: orderOut(server, next), movements: [], replayed: false, costVisible: server.costVisible });
  }
  match = /^\/api\/inventory\/v2\/production-orders\/([^/]+)\/cancel$/u.exec(path);
  if (match) {
    fail("POST", "/production-orders/:id/cancel");
    const next = { ...found(server.productionOrders, match[1]!), status: "cancelada" as const, cancelledAt: "2026-12-15T16:00:00.000Z", cancelReason: String(body.reason) };
    replaceOrder(next);
    return ok({ order: orderOut(server, next), replayed: false, costVisible: server.costVisible });
  }
  return undefined;
}

function stripCost(transfer: TransferRow, visible: boolean): TransferRow {
  return visible ? transfer : { ...transfer, completedValueCents: null };
}
