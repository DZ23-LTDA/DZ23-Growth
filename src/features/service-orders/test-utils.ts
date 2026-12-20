/**
 * F5-E5 — apoio dos testes das ordens de serviço: dados SINTETICOS e um "servidor" falso por caminho. Os testes trocam
 * `@/lib/api` por `vi.fn()` e ligam `installFake` nele. Os valores são do servidor falso: o teste confere que a tela mostra o
 * que veio (inclusive totais que NÃO batem com a conta do navegador, para provar que a tela não calcula) e que devolve o
 * `previewHash`, o hash do resumo do aceite e a chave de repetição certos. Nada aqui calcula dinheiro de verdade.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { MemoryRouter } from "react-router";
import type { Mock } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import type { Tenant } from "@/types/tenant";
import { apiError, ok } from "@/test/parties";

import type {
  AcceptancePreview,
  BillingPreview,
  ChecklistTemplate,
  LaborEntry,
  PartMovement,
  PartReservation,
  ServiceOrder,
  ServiceOrderDetail,
  ServiceOrderEvent,
  ServiceOrderItem,
  ServiceOrderStatus,
  Technician,
} from "./api";
import { SERVICE_ORDER_STATUSES } from "./api";

export const ORDER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
export const ORDER_2_ID = "aaaaaaaa-0000-4000-8000-000000000002";
export const CUSTOMER_ID = "cccccccc-0000-4000-8000-000000000001";
export const CUSTOMER_2_ID = "cccccccc-0000-4000-8000-000000000002";
export const SERVICE_ITEM_ID = "dddddddd-0000-4000-8000-000000000001";
export const PART_ITEM_ID = "dddddddd-0000-4000-8000-000000000002";
export const CATALOG_SERVICE_ID = "eeeeeeee-0000-4000-8000-000000000001";
export const CATALOG_PART_ID = "eeeeeeee-0000-4000-8000-000000000002";
export const TEMPLATE_ID = "ffffffff-0000-4000-8000-000000000001";
export const SALE_ID = "99999999-0000-4000-8000-000000000001";
export const CONTENT_HASH = "c".repeat(64);
export const BILL_HASH = "b".repeat(64);
export const NEW_HASH = "d".repeat(64);
export const TECHNICIAN = "membro-tecnico-lucas";
export const TECHNICIAN_NAME = "Lucas Pereira";
export const TECHNICIAN_2 = "membro-tecnica-ana";
export const TECHNICIAN_2_NAME = "Ana Ribeiro";
export const CONSUME_MOVEMENT_ID = "77777777-0000-4000-8000-000000000001";
export const LOCATION_ID = "66666666-0000-4000-8000-000000000001";
export const NOW = "2026-12-15T15:00:00.000Z";

const TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;
const tenantValue: TenantContextValue = { tenant: TENANT, tenants: [TENANT], switchTenant: async () => undefined };

/** Monta com React Query (sem nova tentativa), empresa A e roteador de memória. */
export function renderOs(ui: ReactElement, url = "/dashboard/ordens-de-servico") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    createElement(QueryClientProvider, { client },
      createElement(TenantContext.Provider, { value: tenantValue },
        createElement(MemoryRouter, { initialEntries: [url] }, ui))),
  );
  return { client, ...view };
}
export function makeItem(overrides: Partial<ServiceOrderItem> = {}): ServiceOrderItem {
  return {
    id: SERVICE_ITEM_ID, kind: "servico", productId: CATALOG_SERVICE_ID, description: "Troca de tela", qtyMilli: 1000,
    unitPriceCents: 15000, discountCents: 0, totalCents: 15000, locationId: null, ...overrides,
  };
}

/** Itens com totais que o navegador NÃO acertaria sozinho (2 × R$ 50,00 vem como R$ 99,99): quem manda é o servidor. */
export function makeOrder(overrides: Partial<ServiceOrderDetail> = {}): ServiceOrderDetail {
  return {
    id: ORDER_ID,
    number: "OS-000001",
    customerPartyId: CUSTOMER_ID,
    technicianMemberId: TECHNICIAN,
    technicianName: TECHNICIAN_NAME,
    vendorMemberId: null,
    businessUnitId: null,
    status: "em_execucao",
    equipment: { description: "Notebook Aurora 14", serial: "SN-SINTETICO-01" },
    reportedIssue: "Tela não acende (SINTETICO)",
    diagnosis: "Cabo flat solto",
    items: [
      makeItem(),
      makeItem({ id: PART_ITEM_ID, kind: "peca", productId: CATALOG_PART_ID, description: "Cabo flat 14 pol.", qtyMilli: 2000, unitPriceCents: 5000, totalCents: 9999 }),
    ],
    totalCents: 31337,
    version: 3,
    acceptanceRequired: true,
    acceptance: null,
    cancelReason: null,
    createdAt: "2026-12-14T12:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
    createdBy: "usuario-1",
    checklist: [],
    photos: [],
    ...overrides,
  };
}

export function emptyCounts(): Record<ServiceOrderStatus, number> {
  return Object.fromEntries(SERVICE_ORDER_STATUSES.map((status) => [status, 0])) as Record<ServiceOrderStatus, number>;
}

export function makeTemplate(): ChecklistTemplate {
  return {
    id: TEMPLATE_ID, name: "Entrada do equipamento", active: true,
    items: [
      { key: "liga", label: "O equipamento liga?", type: "sim_nao" },
      { key: "acessorios", label: "Acessórios entregues", type: "texto" },
    ],
  };
}

export function makePreview(overrides: Partial<AcceptancePreview> = {}): AcceptancePreview {
  const order = makeOrder();
  return {
    orderId: ORDER_ID, version: 3,
    content: {
      number: order.number, reportedIssue: order.reportedIssue, equipment: order.equipment, diagnosis: order.diagnosis, items: order.items,
      totalCents: order.totalCents, checklist: [], photoIds: [],
    },
    contentSha256: CONTENT_HASH,
    ...overrides,
  };
}

export function makeBilling(overrides: Partial<BillingPreview> = {}): BillingPreview {
  return {
    orderId: ORDER_ID, number: "OS-000001", version: 3, status: "concluida",
    lines: [
      { serviceOrderItemId: SERVICE_ITEM_ID, kind: "servico", saleItemType: "servico", description: "Troca de tela", qtyMilli: 1000, unitPriceCents: 15000, discountCents: 0, totalCents: 15000 },
      { serviceOrderItemId: PART_ITEM_ID, kind: "peca", saleItemType: "produto", description: "Cabo flat 14 pol.", qtyMilli: 2000, unitPriceCents: 5000, discountCents: 0, totalCents: 9999 },
    ],
    totalCents: 31337,
    paymentTerms: { installments: 2, intervalDays: 30, method: "pix", firstDueDate: null },
    installments: [
      { number: 1, dueDate: "2027-01-14", amountCents: 15669 },
      { number: 2, dueDate: "2027-02-13", amountCents: 15668 },
    ],
    previewHash: BILL_HASH,
    billedSale: null,
    ...overrides,
  };
}

export function makeLabor(overrides: Partial<LaborEntry> = {}): LaborEntry {
  return {
    id: "11111111-0000-4000-8000-000000000001", technicianMemberId: TECHNICIAN, serviceProductId: CATALOG_SERVICE_ID, source: "manual",
    status: "lancado", startedAt: "2026-12-15T12:00:00.000Z", endedAt: "2026-12-15T13:35:00.000Z", minutes: 95, hourlyRateCents: 12000,
    totalCents: 19000, itemId: "dddddddd-0000-4000-8000-000000000009", cancelReason: null, version: 1, ...overrides,
  };
}

/** Saída (consumo) da peça na conclusão: 2 UN do cabo, R$ 37,77 pelo custo médio (o valor só vem para quem vê custo). */
export function makePartMovement(overrides: Partial<PartMovement> = {}): PartMovement {
  return {
    id: "78787878-0000-4000-8000-000000000001", itemId: PART_ITEM_ID, movementId: CONSUME_MOVEMENT_ID, productId: CATALOG_PART_ID, kind: "consumo",
    qtyMilli: 2000, valueCents: 3777, reason: null, createdAt: "2026-12-15T14:00:00.000Z", createdBy: "usuario-1", ...overrides,
  };
}

export function makeReservation(overrides: Partial<PartReservation> = {}): PartReservation {
  return { id: "79797979-0000-4000-8000-000000000001", itemId: PART_ITEM_ID, productId: CATALOG_PART_ID, locationId: LOCATION_ID, lotId: null, qtyMilli: 2000, ...overrides };
}

export function makeEvent(seq: number, overrides: Partial<ServiceOrderEvent> = {}): ServiceOrderEvent {
  return { seq, kind: "transicao", fromStatus: "aberta", toStatus: "em_execucao", reason: null, actorId: "usuario-1", occurredAt: "2026-12-15T12:00:00.000Z", ...overrides };
}

export interface FakeServiceOrders {
  orders: ServiceOrderDetail[];
  templates: ChecklistTemplate[];
  preview: AcceptancePreview;
  billing: BillingPreview;
  labor: LaborEntry[];
  events: ServiceOrderEvent[];
  /** Técnicos que `GET /api/service-orders/technicians` devolve (contrato do Lote A: id e nome). */
  technicians: Technician[];
  /** Peças da OS no estoque (`GET /api/service-orders/:id/parts`). */
  parts: { movements: PartMovement[]; reservations: PartReservation[] };
  /** Valor REAL que o razão devolve na devolução de peça (só para quem vê custo; `null` = omitido). */
  returnValueCents: number | null;
  /** Cliente por id (nome mostrado na lista e no detalhe). */
  parties: Map<string, string>;
  /** Itens do catálogo que a busca devolve (`type` = servico ou produto). */
  catalog: Array<{ id: string; type: "produto" | "servico"; name: string; sku: string; unit: string; salePriceCents: number; active: boolean }>;
  calls: Array<{ method: string; path: string; query?: Record<string, unknown> }>;
  bodies: Array<{ method: string; path: string; body: unknown }>;
  /** Respostas forçadas por "MÉTODO caminho": devolver o valor ou lançar. */
  forced: Map<string, () => unknown>;
}

export function newFake(partial: Partial<FakeServiceOrders> = {}): FakeServiceOrders {
  return {
    orders: partial.orders ?? [makeOrder()],
    templates: partial.templates ?? [makeTemplate()],
    preview: partial.preview ?? makePreview(),
    billing: partial.billing ?? makeBilling(),
    labor: partial.labor ?? [],
    events: partial.events ?? [makeEvent(1, { kind: "aberta", fromStatus: null, toStatus: "aberta" }), makeEvent(2)],
    technicians: partial.technicians ?? [{ id: TECHNICIAN_2, name: TECHNICIAN_2_NAME }, { id: TECHNICIAN, name: TECHNICIAN_NAME }],
    parts: partial.parts ?? { movements: [], reservations: [] },
    returnValueCents: partial.returnValueCents === undefined ? 1888 : partial.returnValueCents,
    parties: partial.parties ?? new Map([[CUSTOMER_ID, "Maria Souza"], [CUSTOMER_2_ID, "Padaria Estrela"]]),
    catalog: partial.catalog ?? [
      { id: CATALOG_SERVICE_ID, type: "servico", name: "Troca de tela", sku: "SRV-001", unit: "UN", salePriceCents: 15000, active: true },
      { id: CATALOG_PART_ID, type: "produto", name: "Cabo flat 14 pol.", sku: "PEC-001", unit: "UN", salePriceCents: 5000, active: true },
    ],
    calls: [],
    bodies: [],
    forced: new Map(),
  };
}

export function countsOf(orders: readonly ServiceOrder[]): Record<ServiceOrderStatus, number> {
  const counts = emptyCounts();
  for (const order of orders) counts[order.status] += 1;
  return counts;
}

type Handler = (path: string, arg?: unknown) => unknown;
export type OsApiMock = Record<"get" | "post" | "put" | "patch" | "delete", Mock<(path: string, ...rest: unknown[]) => Promise<unknown>>>;

const idIn = (path: string) => /\/api\/service-orders\/([^/?]+)/u.exec(path)?.[1] ?? "";

/** Liga os `vi.fn()` do `api` falso ao servidor das ordens de serviço. */
export function installFake(mockedApi: OsApiMock, fake: FakeServiceOrders): void {
  const orderOf = (path: string): ServiceOrderDetail => {
    const found = fake.orders.find((order) => order.id === idIn(path));
    if (!found) throw apiError(404, "SERVICE_ORDER_NOT_FOUND", "Ordem de serviço não encontrada nesta empresa.");
    return found;
  };
  const replace = (next: ServiceOrderDetail) => {
    fake.orders = fake.orders.map((order) => (order.id === next.id ? next : order));
    return next;
  };
  const get: Handler = (path, arg) => {
    const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
    fake.calls.push({ method: "GET", path, ...(query ? { query } : {}) });
    const forced = fake.forced.get(`GET ${path}`);
    if (forced) return forced();
    if (path === "/api/service-orders") {
      let rows = fake.orders as ServiceOrder[];
      if (query?.status) rows = rows.filter((order) => order.status === query.status);
      if (query?.technicianMemberId) rows = rows.filter((order) => order.technicianMemberId === query.technicianMemberId);
      if (query?.customerPartyId) rows = rows.filter((order) => order.customerPartyId === query.customerPartyId);
      const offset = Number(query?.offset ?? 0);
      const limit = Number(query?.limit ?? 50);
      return ok({ orders: rows.slice(offset, offset + limit), total: rows.length, counts: countsOf(fake.orders) });
    }
    if (path === "/api/service-orders/checklist-templates") return ok({ templates: fake.templates });
    if (path === "/api/service-orders/technicians") return ok({ items: fake.technicians });
    if (/\/parts$/u.test(path)) {
      orderOf(path);
      return ok({ parts: fake.parts });
    }
    const catalogItem = /^\/api\/catalog\/items\/([^/]+)$/u.exec(path);
    if (catalogItem) {
      const item = fake.catalog.find((row) => row.id === decodeURIComponent(catalogItem[1]!));
      if (!item) throw apiError(404, "CATALOG_ITEM_NOT_FOUND", "Item não encontrado no catálogo.");
      return ok({ item, warnings: [] });
    }
    if (/\/events$/u.test(path)) return ok({ events: fake.events });
    if (/\/acceptance-preview$/u.test(path)) return ok(fake.preview);
    if (/\/billing\/preview$/u.test(path)) return ok({ ...fake.billing, paymentTerms: { ...fake.billing.paymentTerms, ...(query?.installments ? { installments: Number(query.installments) } : {}) } });
    if (/\/labor$/u.test(path)) return ok({ entries: fake.labor });
    if (/\/attachments\/[^/]+\/download$/u.test(path)) return ok({ url: "https://armazenamento.exemplo/foto?assinado=1", expiresInSeconds: 300 });
    if (/^\/api\/service-orders\/[^/]+$/u.test(path)) return ok({ order: orderOf(path) });
    const party = /^\/api\/parties\/([^/]+)$/u.exec(path);
    if (party) {
      const name = fake.parties.get(party[1]!);
      if (!name) throw apiError(404, "PARTY_NOT_FOUND", "Cadastro não encontrado.");
      return ok({ id: party[1], name });
    }
    if (path === "/api/parties") {
      const term = String(query?.q ?? "").toLowerCase();
      return ok({ items: [...fake.parties].filter(([, name]) => name.toLowerCase().includes(term)).map(([id, name]) => ({ id, name })), total: fake.parties.size });
    }
    if (path === "/api/catalog/items") {
      const types = String(query?.type ?? "").split(",").filter(Boolean);
      const term = String(query?.q ?? "").toLowerCase();
      const items = fake.catalog.filter((item) => (types.length === 0 || types.includes(item.type)) && item.name.toLowerCase().includes(term));
      return ok({ items, total: items.length, page: 1, pageSize: 20 });
    }
    throw new Error(`GET inesperado: ${path}`);
  };
  const post: Handler = (path, body) => {
    fake.bodies.push({ method: "POST", path, body });
    const forced = fake.forced.get(`POST ${path}`);
    if (forced) return forced();
    const input = body as Record<string, unknown>;
    if (path === "/api/service-orders/checklist-templates") {
      // FIX-O11C: o servidor guarda o modelo; `required` ausente vale "não obrigatório".
      const items = (input.items as Array<{ key: string; label: string; type: ChecklistTemplate["items"][number]["type"]; required?: boolean }>).map((item) => ({ ...item, required: item.required === true }));
      const template: ChecklistTemplate = { id: `ffffffff-0000-4000-8000-${String(fake.templates.length + 2).padStart(12, "0")}`, name: String(input.name), active: true, items };
      fake.templates = [...fake.templates, template];
      return ok({ template });
    }
    if (path === "/api/service-orders") {
      const created = makeOrder({ id: ORDER_2_ID, number: "OS-000002", status: "aberta", version: 1, customerPartyId: String(input.customerPartyId), reportedIssue: String(input.reportedIssue), items: [], totalCents: 0 });
      fake.orders = [...fake.orders, created];
      return ok({ order: created, replayed: false });
    }
    if (/\/transition$/u.test(path)) {
      const order = orderOf(path);
      return ok({ order: replace({ ...order, status: input.to as ServiceOrderStatus, version: order.version + 1 }), replayed: false });
    }
    if (/\/cancel$/u.test(path) && !/\/labor\//u.test(path)) {
      const order = orderOf(path);
      return ok({ order: replace({ ...order, status: "cancelada", cancelReason: String(input.reason), version: order.version + 1 }), replayed: false });
    }
    if (/\/photos$/u.test(path)) {
      const order = orderOf(path);
      const photo = { id: `ffffffff-1111-4000-8000-${String(order.photos.length + 1).padStart(12, "0")}`, kind: "foto" as const, mimeType: String(input.mimeType), sha256: "e".repeat(64), sizeBytes: 1024, createdBy: "usuario-1", createdAt: NOW, removedAt: null };
      replace({ ...order, photos: [...order.photos, photo] });
      return ok({ photo, replayed: false });
    }
    if (/\/acceptance$/u.test(path)) {
      const order = orderOf(path);
      const acceptance = {
        id: "acc-1", kind: input.signaturePngBase64 ? ("assinatura" as const) : ("nome_digitado" as const), signerName: String(input.signerName),
        signerDocument: (input.signerDocument as string | undefined) ?? null, signedAt: NOW, contentSha256: String(input.contentSha256), signatureDocumentId: null, anonymized: false,
      };
      return ok({ order: replace({ ...order, status: "concluida", acceptance, version: order.version + 1 }), replayed: false });
    }
    if (/\/schedule$/u.test(path)) {
      const order = orderOf(path);
      return ok({
        order: replace({ ...order, status: "agendada", technicianMemberId: String(input.professionalMemberId), version: order.version + 1 }),
        appointment: { id: "ag-1", startsAt: String(input.startsAt), endsAt: String(input.startsAt), professionalMemberId: String(input.professionalMemberId) }, replayed: false,
      });
    }
    if (/\/labor\/start$/u.test(path)) {
      const entry = makeLabor({ id: "11111111-0000-4000-8000-0000000000aa", source: "cronometro", status: "em_andamento", endedAt: null, minutes: null, totalCents: null, itemId: null, startedAt: NOW });
      fake.labor = [...fake.labor, entry];
      return ok({ entry, replayed: false });
    }
    if (/\/labor\/manual$/u.test(path)) {
      const entry = makeLabor({ id: "11111111-0000-4000-8000-0000000000bb", startedAt: String(input.startedAt), endedAt: String(input.endedAt) });
      fake.labor = [...fake.labor, entry];
      return ok({ entry, replayed: false });
    }
    const labor = /\/labor\/([^/]+)\/(stop|cancel)$/u.exec(path);
    if (labor) {
      const found = fake.labor.find((entry) => entry.id === labor[1]);
      if (!found) throw apiError(404, "SERVICE_ORDER_LABOR_NOT_FOUND", "Apontamento não encontrado.");
      const next = labor[2] === "stop"
        ? { ...found, status: "lancado" as const, endedAt: NOW, minutes: 95, totalCents: 19000, itemId: "dddddddd-0000-4000-8000-000000000009" }
        : { ...found, status: "cancelado" as const, cancelReason: String(input.reason) };
      fake.labor = fake.labor.map((entry) => (entry.id === found.id ? next : entry));
      return ok({ entry: next, replayed: false });
    }
    if (/\/parts\/returns$/u.test(path)) {
      const order = orderOf(path);
      const source = fake.parts.movements.find((movement) => movement.movementId === input.movementId);
      if (!source) throw apiError(404, "SERVICE_ORDER_PART_NOT_FOUND", "Peça não encontrada nesta ordem de serviço. Atualize a tela e escolha a peça de novo.");
      const movement: PartMovement = {
        id: `78787878-0000-4000-8000-${String(fake.parts.movements.length + 1).padStart(12, "0")}`, itemId: source.itemId,
        movementId: `77777777-0000-4000-8000-${String(fake.parts.movements.length + 1).padStart(12, "0")}`, productId: source.productId, kind: "devolucao",
        qtyMilli: Number(input.qtyMilli), ...(fake.returnValueCents === null ? {} : { valueCents: fake.returnValueCents }), reason: String(input.reason),
        createdAt: NOW, createdBy: "usuario-1",
      };
      fake.parts = { ...fake.parts, movements: [...fake.parts.movements, movement] };
      return ok({ order, movement, replayed: false });
    }
    if (/\/billing$/u.test(path)) {
      const order = orderOf(path);
      if (input.previewHash !== fake.billing.previewHash) throw apiError(409, "SERVICE_ORDER_PREVIEW_STALE", "A ordem de serviço ou a condição de pagamento mudou depois da prévia. Abra a prévia de novo, confira e confirme.");
      const sale = { id: SALE_ID, number: 41, status: "confirmada", totalCents: fake.billing.totalCents };
      return ok({ order: replace({ ...order, status: "faturada", version: order.version + 1 }), sale, replayed: false });
    }
    throw new Error(`POST inesperado: ${path}`);
  };
  const put: Handler = (path, body) => {
    fake.bodies.push({ method: "PUT", path, body });
    const forced = fake.forced.get(`PUT ${path}`);
    if (forced) return forced();
    if (/\/checklist$/u.test(path)) {
      const order = orderOf(path);
      const input = body as { templateId: string; answers: Array<{ itemKey: string; value: boolean | string }> };
      const template = fake.templates.find((item) => item.id === input.templateId)!;
      const checklist = input.answers.map((answer) => {
        const item = template.items.find((row) => row.key === answer.itemKey)!;
        return { templateId: template.id, itemKey: item.key, label: item.label, type: item.type, value: answer.value, answeredBy: "usuario-1", answeredAt: NOW };
      });
      return ok({ order: replace({ ...order, checklist, version: order.version + 1 }) });
    }
    throw new Error(`PUT inesperado: ${path}`);
  };
  const patch: Handler = (path, body) => {
    fake.bodies.push({ method: "PATCH", path, body });
    const forced = fake.forced.get(`PATCH ${path}`);
    if (forced) return forced();
    const templateId = /^\/api\/service-orders\/checklist-templates\/([^/]+)$/u.exec(path)?.[1];
    if (templateId) {
      const current = fake.templates.find((template) => template.id === templateId);
      if (!current) throw apiError(422, "SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND", "Modelo de checklist não encontrado nesta empresa. Escolha um modelo da lista.");
      const patchBody = body as Partial<Pick<ChecklistTemplate, "name" | "active" | "items">>;
      const next: ChecklistTemplate = {
        ...current, ...(patchBody.name === undefined ? {} : { name: patchBody.name }), ...(patchBody.active === undefined ? {} : { active: patchBody.active }),
        ...(patchBody.items === undefined ? {} : { items: patchBody.items.map((item) => ({ ...item, required: item.required === true })) }),
      };
      fake.templates = fake.templates.map((template) => (template.id === next.id ? next : template));
      return ok({ template: next });
    }
    const order = orderOf(path);
    const input = body as Partial<ServiceOrderDetail>;
    return ok({ order: replace({ ...order, ...input, version: order.version + 1 } as ServiceOrderDetail) });
  };
  const remove: Handler = (path) => {
    fake.bodies.push({ method: "DELETE", path, body: null });
    const forced = fake.forced.get(`DELETE ${path}`);
    if (forced) return forced();
    const order = orderOf(path);
    const attachmentId = /\/photos\/([^/]+)$/u.exec(path)?.[1];
    replace({ ...order, photos: order.photos.filter((photo) => photo.id !== attachmentId) });
    return ok({ photo: { id: attachmentId } });
  };
  const wiring = { get, post, put, patch, delete: remove };
  for (const method of ["get", "post", "put", "patch", "delete"] as const) {
    mockedApi[method].mockImplementation(async (path: string, arg?: unknown) => wiring[method](path, arg));
  }
}
