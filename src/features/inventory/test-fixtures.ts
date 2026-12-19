/**
 * F5-F2 — apoio dos testes do estoque: dados sintéticos e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `inventoryRoutes` nele. O servidor falso devolve o que o
 * servidor de verdade devolve (quantidade em milésimos, dinheiro em centavos): a tela só mostra.
 */
import { apiError, ok, type ApiRoutes } from "@/test/parties";

import type {
  BalanceRow,
  BlockRow,
  LocationRow,
  LotRow,
  MovementRow,
  ReservationRow,
  TransferRow,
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

/** O que `@/features/catalog/lookups` devolve nos testes (nenhuma chamada ao catálogo). */
export function catalogLookupsMock() {
  return {
    useCatalogProducts: () => ({ data: PRODUCTS, isSuccess: true, isPending: false, isError: false }),
    useCatalogProductSearch: (term: string) => {
      const q = term.trim().toLowerCase();
      const data = q ? PRODUCTS.filter((product) => product.name.toLowerCase().includes(q)) : [];
      return { data, isFetching: false, isError: false, isSuccess: q.length > 0 };
    },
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
  /** Erro que o caminho devolve (a chave é "MÉTODO /caminho/:id"). */
  failures: Record<string, unknown>;
  calls: FakeCall[];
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
    failures: {},
    calls: [],
    ...partial,
  };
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
          qtyMilli: movement.inQtyMilli || movement.outQtyMilli, direction: movement.inQtyMilli > 0 ? "out" : "in", previewHash: server.hash,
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

function stripCost(transfer: TransferRow, visible: boolean): TransferRow {
  return visible ? transfer : { ...transfer, completedValueCents: null };
}
