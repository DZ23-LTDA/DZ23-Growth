/**
 * F5-F2 — estoque: saldos por depósito e lote, extrato (kardex) com custo, depósitos, lotes, transferência, reserva e bloqueio.
 *
 * Consome (servidor, F5-B1…B4):
 *   GET|POST /api/inventory/v2/locations, PATCH /api/inventory/v2/locations/:id
 *   GET /api/inventory/v2/balances, GET|POST /api/inventory/v2/movements
 *   GET /api/inventory/v2/movements/:id/reverse-preview, POST /api/inventory/v2/movements/:id/reverse
 *   GET /api/inventory/v2/lots
 *   GET|POST /api/inventory/v2/reservations, POST /api/inventory/v2/reservations/:id/release
 *   GET|POST /api/inventory/v2/blocks, POST /api/inventory/v2/blocks/:id/release
 *   GET|POST /api/inventory/v2/transfers, GET …/:id, GET …/:id/preview, POST …/:id/complete, POST …/:id/cancel
 *   GET|PUT /api/inventory/v2/settings (FIX-O7, Lote A), GET /api/business-units (só os nomes)
 *   F5-F3: inventário (counts), ficha técnica (boms), produção (production-orders) e indicadores (analytics/*)
 *
 * Só leitura e escrita HTTP: quem decide acesso, saldo, custo e total é o servidor. Quantidade em milésimos inteiros
 * (`*Milli`), dinheiro em centavos inteiros (`*Cents`), datas `AAAA-MM-DD`. Custo só chega a quem pode vê-lo (`costVisible`):
 * os campos de valor ficam ausentes para os outros.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { formatQty } from "./format";

export interface LocationRow {
  id: string;
  businessUnitId: string | null;
  name: string;
  code: string;
  isDefaultForSales: boolean;
  active: boolean;
}

export interface BalanceRow {
  locationId: string;
  locationCode: string;
  businessUnitId: string | null;
  productId: string;
  productName: string;
  /** O servidor ainda não manda a unidade; quando mandar, a tela a mostra ao lado da quantidade. */
  unit?: string | null;
  lotId: string | null;
  lotCode: string | null;
  expiresOn: string | null;
  /** FIX-O10C: ausentes (com `blindCount`) enquanto há contagem cega do item e a pessoa não aprova inventário. */
  onHandMilli?: number;
  reservedMilli?: number;
  blockedMilli?: number;
  /** Já calculado pelo servidor: a tela nunca refaz a conta. */
  availableMilli?: number;
  companyQtyMilli?: number;
  belowMinimum?: boolean;
  /** FIX-O10C: contagem cega em andamento; a quantidade não vem. */
  blindCount?: boolean;
  /** Só para quem pode ver custo. */
  stockValueCents?: number;
  costUnknown?: boolean;
  /** Custo médio em reais com 4 casas, pronto para exibir ("11.0000"). */
  averageUnitCost?: string;
}

export interface BalancesPage {
  items: BalanceRow[];
  page: number;
  pageSize: number;
  total: number;
  costVisible: boolean;
}

export interface BalanceFilters {
  locationId?: string;
  businessUnitId?: string;
  productId?: string;
  lotId?: string;
  belowMinimum?: boolean;
  page?: number;
  pageSize?: number;
}

export interface MovementRow {
  id: string;
  createdAt: string;
  kind: string;
  origin: { kind: string; id: string; lineId: string | null };
  productId: string;
  locationId: string | null;
  lotId: string | null;
  /** FIX-O11A (triagem O10, I1-a): ausentes (com `blindCount`) durante contagem cega para quem não aprova — somá-las daria o saldo. */
  inQtyMilli?: number;
  outQtyMilli?: number;
  /** FIX-O10C: ausente (com `blindCount`) durante contagem cega do item para quem não aprova inventário. */
  resultingCompanyQtyMilli?: number;
  blindCount?: boolean;
  reversesMovementId: string | null;
  returnedMovementId: string | null;
  reason: string | null;
  valueCents?: number;
  resultingValueCents?: number;
  averageUnitCost?: string;
}

export interface MovementsPage {
  items: MovementRow[];
  nextCursor: string | null;
  costVisible: boolean;
}

export interface MovementFilters {
  productId?: string;
  locationId?: string;
  cursor?: string;
  limit?: number;
}

export interface PostedMovement {
  id: string;
  kind: string;
  productId: string;
  locationId: string | null;
  lotId: string | null;
  qtyMilli: number;
  replayed: boolean;
  /** FIX-O13B (R2-M-02): saldos resultantes ausentes (com `blindCount`) durante contagem cega para quem não aprova inventário. */
  lowStock?: boolean;
  resultingCompanyQtyMilli?: number;
  resultingLocationOnHandMilli?: number;
  valueCents?: number;
  costDifferenceCents?: number;
  resultingValueCents?: number;
  blindCount?: boolean;
}

export interface MovementResult {
  movements: PostedMovement[];
  replayed: boolean;
  costVisible: boolean;
}

export interface MovementBody {
  idempotencyKey: string;
  kind: "entry" | "output" | "adjustment";
  productId: string;
  locationId: string;
  lotId?: string | null;
  newLot?: { code: string; expiresOn?: string; manufacturedOn?: string };
  qtyMilli: number;
  valueCents?: number;
  direction?: "in" | "out";
  reason: string;
}

export interface ReversePreview {
  movementId: string;
  kind: string;
  productId: string;
  locationId: string | null;
  lotId: string | null;
  qtyMilli: number;
  /** Sentido do estorno: "out" tira do estoque (a original foi uma entrada); "in" devolve. */
  direction: "in" | "out";
  previewHash: string;
  /** Valor ESTIMADO (fora do hash); só para quem pode ver custo. */
  estimatedValueCents?: number;
  estimated?: boolean;
  originalValueCents?: number;
  /** "custo: sem permissão" quando quem pede não vê custo. */
  cost?: string;
}

export interface LotRow {
  id: string;
  productId: string;
  productName: string;
  code: string;
  manufacturedOn: string | null;
  expiresOn: string | null;
  supplierPartyId: string | null;
  locationId: string;
  locationCode: string;
  businessUnitId: string | null;
  /** FIX-O11A: ausentes (com `blindCount`) enquanto há contagem cega do item e a pessoa não aprova inventário. */
  onHandMilli?: number;
  reservedMilli?: number;
  blockedMilli?: number;
  availableMilli?: number;
  /** Validade antes de hoje (a data de negócio, calculada pelo servidor). */
  expired: boolean;
  blindCount?: boolean;
}

export interface LotFilters {
  productId?: string;
  locationId?: string;
  expiringBefore?: string;
  page?: number;
  pageSize?: number;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export type ReservationStatus = "ativa" | "consumida" | "liberada" | "expirada";

export interface ReservationRow {
  id: string;
  owner: { kind: "venda" | "ordem_servico" | "manual"; id: string; lineId: string };
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  status: ReservationStatus;
  expiresAt: string | null;
  reason: string | null;
  createdAt: string;
  createdBy: string;
  consumedAt: string | null;
  releasedAt: string | null;
}

export interface ReservationFilters {
  status?: ReservationStatus;
  productId?: string;
  locationId?: string;
  page?: number;
  pageSize?: number;
}

export interface ReserveBody {
  idempotencyKey: string;
  productId: string;
  locationId: string;
  lotId?: string | null;
  qtyMilli: number;
  expiresAt?: string | null;
  reason: string;
}

export interface BlockRow {
  id: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  reason: string;
  createdAt: string;
  createdBy: string;
  release: { id: string; reason: string; releasedAt: string; releasedBy: string } | null;
}

export interface BlockFilters {
  open?: boolean;
  productId?: string;
  locationId?: string;
  page?: number;
  pageSize?: number;
}

export interface BlockBody {
  idempotencyKey: string;
  productId: string;
  locationId: string;
  lotId?: string | null;
  qtyMilli: number;
  reason: string;
}

export type TransferStatus = "rascunho" | "concluida" | "cancelada";

export interface TransferItem {
  id: string;
  lineNo: number;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
}

export interface TransferRow {
  id: string;
  fromLocationId: string;
  toLocationId: string;
  status: TransferStatus;
  version: number;
  reason: string | null;
  items: TransferItem[];
  createdAt: string;
  createdBy: string;
  completedAt: string | null;
  completedBy: string | null;
  /** Valor REAL transferido (só depois de concluída e só para quem pode ver custo). */
  completedValueCents?: number | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
}

export interface TransfersPage extends Page<TransferRow> {
  costVisible: boolean;
}

export interface TransferFilters {
  status?: TransferStatus;
  page?: number;
  pageSize?: number;
}

export interface TransferBody {
  idempotencyKey: string;
  fromLocationId: string;
  toLocationId: string;
  reason?: string | null;
  items: Array<{ productId: string; lotId: string | null; qtyMilli: number }>;
}

export interface TransferPreviewLine {
  itemId: string;
  lineNo: number;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  /**
   * Disponível AGORA na origem (em mãos − reservado − bloqueado), calculado pelo servidor. FIX-O13B (R2-M-02): ausente, com
   * `sufficient` (e o estimado), durante contagem cega do produto para quem não aprova inventário (`blindCount`).
   */
  availableQtyMilli?: number;
  sufficient?: boolean;
  estimatedValueCents?: number | null;
  blindCount?: boolean;
}

export interface TransferPreview {
  transfer: TransferRow;
  previewHash: string;
  lines: TransferPreviewLine[];
  costVisible: boolean;
  /** Valor ESTIMADO ao custo médio (fora do hash). */
  estimatedValueCents?: number;
  estimated?: boolean;
  cost?: string;
  blindCountActive?: boolean;
}

export interface TransferResult {
  transfer: TransferRow;
  replayed: boolean;
  costVisible: boolean;
}

export interface TransferCompleted extends TransferResult {
  movements: Array<{ id: string; kind: string; productId: string; locationId: string; qtyMilli: number; valueCents?: number }>;
}

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
export function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const QUIET = { skipGlobalErrorHandler: true } as const;

function enc(value: string): string {
  return encodeURIComponent(value);
}

function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Só o que foi preenchido vai na consulta: vazio, indefinido e `false` ficam de fora; `true` vira "true". */
function compact(params: object): Record<string, string | number> {
  const query: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params) as Array<[string, string | number | boolean | undefined]>) {
    if (value === undefined || value === "" || value === false) continue;
    query[key] = value === true ? "true" : value;
  }
  return query;
}

function pageOf<T>(data: Partial<Page<T>> | undefined): Page<T> {
  const items = asList<T>(data?.items);
  return { items, page: data?.page ?? 1, pageSize: data?.pageSize ?? items.length, total: typeof data?.total === "number" ? data.total : items.length };
}

/* ------------------------------------------------------------------------------------------------
 * Depósitos
 * ---------------------------------------------------------------------------------------------- */

export async function listLocations(): Promise<LocationRow[]> {
  const data = unwrap<{ items?: unknown }>(await api.get("/api/inventory/v2/locations", { ...QUIET }));
  return asList<LocationRow>(data?.items);
}

export interface LocationCreateBody {
  idempotencyKey: string;
  businessUnitId: string | null;
  name: string;
  code: string;
  isDefaultForSales?: boolean;
}

export async function createLocation(body: LocationCreateBody): Promise<LocationRow> {
  return unwrap<{ location: LocationRow }>(await api.post("/api/inventory/v2/locations", body, { ...QUIET })).location;
}

export async function updateLocation(id: string, patch: { name?: string; active?: boolean; isDefaultForSales?: boolean }): Promise<LocationRow> {
  return unwrap<{ location: LocationRow }>(await api.patch(`/api/inventory/v2/locations/${enc(id)}`, patch, { ...QUIET })).location;
}

/* ------------------------------------------------------------------------------------------------
 * PEND-278: vendas nascidas de orçamento do caixa sem a baixa de estoque
 * ---------------------------------------------------------------------------------------------- */

export interface PendingSaleOutputLine {
  productId: string;
  productName: string;
  qtyMilli: number;
  /** O último acerto do saldo depois da venda. */
  correction: { kind: "contagem" | "ajuste" | "saldo_inicial"; on: string } | null;
  /** Quanto o cliente devolveu, com nota. */
  returned: "tudo" | "parte" | null;
  takesByDefault: boolean;
  onHandMilli: number;
}

export interface PendingSaleOutput {
  saleId: string;
  number: number;
  issueDate: string;
  customerName: string;
  /** De onde a venda nasceu. */
  source: "orcamento_do_caixa" | "contrato";
  lines: PendingSaleOutputLine[];
  /** Por que não dá para completar agora. */
  problem: string | null;
  previewHash: string;
}
export interface PendingSaleOutputsPage { items: PendingSaleOutput[]; next: string | null }

export async function listPendingSaleOutputs(after: string | null): Promise<PendingSaleOutputsPage> {
  const data = unwrap<Partial<PendingSaleOutputsPage>>(await api.get("/api/sales/pending-stock-outputs", { ...(after ? { query: { after } } : {}), ...QUIET }));
  return { items: asList<PendingSaleOutput>(data?.items), next: data?.next ?? null };
}

export async function completePendingSaleOutput(sale: Pick<PendingSaleOutput, "saleId" | "previewHash"> & { items: Array<{ productId: string; takeFromStock: boolean }> }): Promise<void> {
  await api.post(`/api/sales/pending-stock-outputs/${enc(sale.saleId)}/complete`, { previewHash: sale.previewHash, items: sale.items }, { ...QUIET });
}

/* PEND-328: mercadoria devolvida pelo cliente, com nota, à espera da decisão no estoque. */

export interface PendingSaleReturnKey { returnId: string; saleId: string }
export interface PendingSaleReturnLine {
  productId: string;
  productName: string;
  qtyMilli: number;
  /** O último acerto do saldo do dia da devolução em diante. */
  correction: { kind: "contagem" | "ajuste" | "saldo_inicial" | "entrada"; on: string } | null;
  returnsByDefault: boolean;
  onHandMilli: number;
}
export interface PendingSaleReturn extends PendingSaleReturnKey {
  number: number;
  returnedOn: string;
  customerName: string;
  lines: PendingSaleReturnLine[];
  /** Por que não dá para decidir agora. */
  problem: string | null;
  previewHash: string;
}
export interface PendingSaleReturnsPage { items: PendingSaleReturn[]; next: PendingSaleReturnKey | null }

export async function listPendingSaleReturns(after: PendingSaleReturnKey | null): Promise<PendingSaleReturnsPage> {
  const data = unwrap<Partial<PendingSaleReturnsPage>>(await api.get("/api/sales/pending-stock-returns", { ...(after ? { query: { afterReturn: after.returnId, afterSale: after.saleId } } : {}), ...QUIET }));
  return { items: asList<PendingSaleReturn>(data?.items), next: data?.next ?? null };
}

export async function completePendingSaleReturn(item: PendingSaleReturnKey & { previewHash: string; items: Array<{ productId: string; putBack: boolean }> }): Promise<void> {
  await api.post(`/api/sales/pending-stock-returns/${enc(item.returnId)}/sales/${enc(item.saleId)}/complete`, { previewHash: item.previewHash, items: item.items }, { ...QUIET });
}

/* ------------------------------------------------------------------------------------------------
 * Saldos, extrato e movimento manual
 * ---------------------------------------------------------------------------------------------- */

export async function listBalances(filters: BalanceFilters = {}): Promise<BalancesPage> {
  const data = unwrap<Partial<BalancesPage>>(await api.get("/api/inventory/v2/balances", { query: compact(filters), ...QUIET }));
  return { ...pageOf<BalanceRow>(data), costVisible: data?.costVisible === true };
}

export async function listMovements(filters: MovementFilters = {}): Promise<MovementsPage> {
  const data = unwrap<Partial<MovementsPage>>(await api.get("/api/inventory/v2/movements", { query: compact(filters), ...QUIET }));
  return { items: asList<MovementRow>(data?.items), nextCursor: data?.nextCursor ?? null, costVisible: data?.costVisible === true };
}

export async function createMovement(body: MovementBody): Promise<MovementResult> {
  const data = unwrap<Partial<MovementResult>>(await api.post("/api/inventory/v2/movements", body, { ...QUIET }));
  return { movements: asList<PostedMovement>(data?.movements), replayed: data?.replayed === true, costVisible: data?.costVisible === true };
}

export async function previewReverse(movementId: string): Promise<ReversePreview> {
  return unwrap<ReversePreview>(await api.get(`/api/inventory/v2/movements/${enc(movementId)}/reverse-preview`, { ...QUIET }));
}

export async function reverseMovement(movementId: string, body: { idempotencyKey: string; previewHash: string; reason: string }): Promise<MovementResult> {
  const data = unwrap<Partial<MovementResult>>(await api.post(`/api/inventory/v2/movements/${enc(movementId)}/reverse`, body, { ...QUIET }));
  return { movements: asList<PostedMovement>(data?.movements), replayed: data?.replayed === true, costVisible: data?.costVisible === true };
}

/* ------------------------------------------------------------------------------------------------
 * Lotes
 * ---------------------------------------------------------------------------------------------- */

export async function listLots(filters: LotFilters = {}): Promise<Page<LotRow>> {
  return pageOf<LotRow>(unwrap<Partial<Page<LotRow>>>(await api.get("/api/inventory/v2/lots", { query: compact(filters), ...QUIET })));
}

/* ------------------------------------------------------------------------------------------------
 * Reservas e bloqueios
 * ---------------------------------------------------------------------------------------------- */

export async function listReservations(filters: ReservationFilters = {}): Promise<Page<ReservationRow>> {
  return pageOf<ReservationRow>(unwrap<Partial<Page<ReservationRow>>>(await api.get("/api/inventory/v2/reservations", { query: compact(filters), ...QUIET })));
}

export async function createReservation(body: ReserveBody): Promise<ReservationRow> {
  return unwrap<{ reservation: ReservationRow }>(await api.post("/api/inventory/v2/reservations", body, { ...QUIET })).reservation;
}

export async function releaseReservation(id: string, reason: string): Promise<ReservationRow> {
  return unwrap<{ reservation: ReservationRow }>(await api.post(`/api/inventory/v2/reservations/${enc(id)}/release`, { reason }, { ...QUIET })).reservation;
}

export async function listBlocks(filters: BlockFilters = {}): Promise<Page<BlockRow>> {
  return pageOf<BlockRow>(unwrap<Partial<Page<BlockRow>>>(await api.get("/api/inventory/v2/blocks", { query: compact(filters), ...QUIET })));
}

export async function createBlock(body: BlockBody): Promise<BlockRow> {
  return unwrap<{ block: BlockRow }>(await api.post("/api/inventory/v2/blocks", body, { ...QUIET })).block;
}

export async function releaseBlock(id: string, body: { idempotencyKey: string; reason: string }): Promise<BlockRow> {
  return unwrap<{ block: BlockRow }>(await api.post(`/api/inventory/v2/blocks/${enc(id)}/release`, body, { ...QUIET })).block;
}

/* ------------------------------------------------------------------------------------------------
 * Transferências
 * ---------------------------------------------------------------------------------------------- */

export async function listTransfers(filters: TransferFilters = {}): Promise<TransfersPage> {
  const data = unwrap<Partial<TransfersPage>>(await api.get("/api/inventory/v2/transfers", { query: compact(filters), ...QUIET }));
  return { ...pageOf<TransferRow>(data), costVisible: data?.costVisible === true };
}

export async function createTransfer(body: TransferBody): Promise<TransferResult> {
  const data = unwrap<TransferResult>(await api.post("/api/inventory/v2/transfers", body, { ...QUIET }));
  return { transfer: data.transfer, replayed: data.replayed === true, costVisible: data.costVisible === true };
}

export async function previewTransfer(id: string): Promise<TransferPreview> {
  const data = unwrap<TransferPreview>(await api.get(`/api/inventory/v2/transfers/${enc(id)}/preview`, { ...QUIET }));
  return { ...data, lines: asList<TransferPreviewLine>(data?.lines), costVisible: data?.costVisible === true };
}

export async function completeTransfer(id: string, body: { idempotencyKey: string; previewHash: string }): Promise<TransferCompleted> {
  const data = unwrap<TransferCompleted>(await api.post(`/api/inventory/v2/transfers/${enc(id)}/complete`, body, { ...QUIET }));
  return { transfer: data.transfer, movements: asList(data?.movements), replayed: data.replayed === true, costVisible: data.costVisible === true };
}

export async function cancelTransfer(id: string, reason: string): Promise<TransferResult> {
  const data = unwrap<TransferResult>(await api.post(`/api/inventory/v2/transfers/${enc(id)}/cancel`, { reason }, { ...QUIET }));
  return { transfer: data.transfer, replayed: data.replayed === true, costVisible: data.costVisible === true };
}

export interface TransferDetail {
  transfer: TransferRow;
  costVisible: boolean;
}

/** FIX-O7 P-e: uma transferência pelo id (o link `?transferencia=<id>` do extrato abre direto nela). */
export async function getTransfer(id: string): Promise<TransferDetail> {
  const data = unwrap<Partial<TransferDetail>>(await api.get(`/api/inventory/v2/transfers/${enc(id)}`, { ...QUIET }));
  return { transfer: data.transfer as TransferRow, costVisible: data.costVisible === true };
}

/* ------------------------------------------------------------------------------------------------
 * Configurações do estoque e unidades de negócio (FIX-O7 P-e)
 * ---------------------------------------------------------------------------------------------- */

/** `GET/PUT /api/inventory/v2/settings` (contrato do Lote A da FIX-O7): valem para a empresa inteira. */
export interface InventorySettings {
  /** A venda reserva o estoque já no pedido (e não só no faturamento). */
  reserveOnSalesOrder: boolean;
  /** Quantos dias antes da validade o lote entra no alerta. */
  expiryAlertDays: number;
  /** Versão que a tela leu; vai de volta como `expectedVersion` (mudou no meio → 409). */
  version: number;
}

export interface InventorySettingsBody {
  reserveOnSalesOrder: boolean;
  expiryAlertDays: number;
  expectedVersion: number;
}

function settingsOf(raw: unknown): InventorySettings {
  const data = unwrap<Partial<InventorySettings> & { settings?: Partial<InventorySettings> }>(raw);
  const value = data?.settings ?? data;
  return { reserveOnSalesOrder: value?.reserveOnSalesOrder === true, expiryAlertDays: Number(value?.expiryAlertDays ?? 0), version: Number(value?.version ?? 0) };
}

export async function getInventorySettings(): Promise<InventorySettings> {
  return settingsOf(await api.get("/api/inventory/v2/settings", { ...QUIET }));
}

export async function updateInventorySettings(body: InventorySettingsBody): Promise<InventorySettings> {
  return settingsOf(await api.put("/api/inventory/v2/settings", body, { ...QUIET }));
}

export interface BusinessUnitOption {
  id: string;
  name: string;
}

/**
 * Unidades de negócio ATIVAS da empresa (`GET /api/business-units`, lista do servidor). Serve só para dar NOME aos ids que a
 * tela já recebeu do estoque; quem decide a que unidade a pessoa tem acesso é o servidor.
 */
export async function listBusinessUnits(): Promise<BusinessUnitOption[]> {
  const data = unwrap<unknown>(await api.get("/api/business-units", { ...QUIET }));
  return asList<{ id?: unknown; name?: unknown }>(data)
    .filter((unit): unit is { id: string; name: string } => typeof unit.id === "string" && typeof unit.name === "string")
    .map((unit) => ({ id: unit.id, name: unit.name }));
}

/* ------------------------------------------------------------------------------------------------
 * F5-F3 — Inventário (contagem cega e ajuste aprovado; servidor F5-B5)
 *   GET|POST /api/inventory/v2/counts, GET …/:id, POST …/:id/items, POST …/:id/close,
 *   GET …/:id/review (prévia; valor ESTIMADO fora do hash), POST …/:id/approve, POST …/:id/cancel
 * ---------------------------------------------------------------------------------------------- */

export type CountStatus = "aberta" | "contando" | "em_revisao" | "aprovada" | "cancelada";

export interface CountNewLot {
  code: string;
  expiresOn: string | null;
  manufacturedOn: string | null;
}

/** Linha da contagem como quem conta a recebe. Na contagem cega o servidor NÃO manda `snapshotQtyMilli`. */
export interface CountLine {
  lineId: string;
  baseLineId: string;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  snapshotQtyMilli?: number;
  counted: boolean;
  countedQtyMilli: number | null;
  countedBy: string | null;
  countedAt: string | null;
  recountOf: string | null;
  recounts: number;
}

export interface InventoryCount {
  id: string;
  locationId: string;
  status: CountStatus;
  blind: boolean;
  version: number;
  productIds: string[] | null;
  reason: string | null;
  openedAt: string;
  createdBy: string;
  closedAt: string | null;
  closedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
  selfApproved: boolean | null;
  /** Valores REAIS do ajuste: só depois de aprovado e só para quem pode ver custo. */
  approvedShortageCents?: number | null;
  approvedSurplusCents?: number | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  lines: CountLine[];
}

export interface CountsPage extends Page<InventoryCount> {
  costVisible: boolean;
}

export interface CountDetail {
  count: InventoryCount;
  costVisible: boolean;
}

export interface CountReviewLine {
  lineId: string;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  counted: boolean;
  snapshotQtyMilli: number;
  movementsDuringCountMilli: number | null;
  expectedQtyMilli: number;
  countedQtyMilli: number | null;
  countedBy: string | null;
  countedAt: string | null;
  /** Contado − esperado, calculado pelo servidor. */
  differenceMilli: number | null;
  direction: "in" | "out" | null;
  /** Valor ESTIMADO ao custo médio (fora do hash); só para quem vê custo. */
  estimatedValueCents?: number | null;
  costUnknown?: boolean;
  /**
   * FIX-O10C: na falta, o que está preso no depósito agora (calculado no servidor). `releasesBlockedQtyMilli` > 0: a aprovação
   * libera o bloqueio e lança junto; `shortageOnReservedQtyMilli` > 0: a falta cai em reserva e a aprovação é recusada.
   */
  holds?: { availableQtyMilli: number; reservedQtyMilli: number; blockedQtyMilli: number; releasesBlockedQtyMilli: number; shortageOnReservedQtyMilli: number } | null;
}

export interface CountReview {
  count: InventoryCount;
  previewHash: string;
  uncountedLines: number;
  lines: CountReviewLine[];
  /** FIX-O10C: linhas cuja falta cai em reserva (o servidor recusa a aprovação até liberar). */
  reservedShortageLineIds?: string[];
  costVisible: boolean;
  estimatedShortageCents?: number;
  estimatedSurplusCents?: number;
  estimated?: boolean;
  cost?: string;
}

export interface CountApproved {
  count: InventoryCount;
  lines: Array<CountReviewLine & { valueCents?: number }>;
  /** Valores REAIS gravados pelo razão (só para quem vê custo). */
  shortageCents?: number;
  surplusCents?: number;
  replayed: boolean;
  costVisible: boolean;
}

export interface CountRecordItem {
  productId: string;
  lotId?: string | null;
  /** FIX-O8 P-F3-b: lote que ainda não existe no sistema (achado na prateleira); o servidor o cria na aprovação. */
  newLot?: { code: string; expiresOn?: string } | null;
  qtyMilli: number;
  recountOf?: string | null;
}

export interface OpenCountBody {
  idempotencyKey: string;
  locationId: string;
  blind: boolean;
  /** FIX-O8 P-F3-b: inventário parcial (1 a 500 produtos); sem a lista, o depósito inteiro. */
  productIds?: string[];
  reason?: string | null;
}

/** Limite do servidor para o inventário parcial (`productIds`, 1 a 500). */
export const COUNT_MAX_PRODUCTS = 500;

export async function listCounts(filters: { status?: CountStatus; page?: number; pageSize?: number } = {}): Promise<CountsPage> {
  const data = unwrap<Partial<CountsPage>>(await api.get("/api/inventory/v2/counts", { query: compact(filters), ...QUIET }));
  return { ...pageOf<InventoryCount>(data), costVisible: data?.costVisible === true };
}

function countDetailOf(raw: unknown): CountDetail {
  const data = unwrap<Partial<CountDetail>>(raw);
  const count = data.count as InventoryCount;
  return { count: { ...count, lines: asList<CountLine>(count?.lines) }, costVisible: data.costVisible === true };
}

export async function getCount(id: string): Promise<CountDetail> {
  return countDetailOf(await api.get(`/api/inventory/v2/counts/${enc(id)}`, { ...QUIET }));
}

export async function openCount(body: OpenCountBody): Promise<CountDetail> {
  return countDetailOf(await api.post("/api/inventory/v2/counts", body, { ...QUIET }));
}

export async function recordCount(id: string, items: CountRecordItem[]): Promise<CountDetail> {
  return countDetailOf(await api.post(`/api/inventory/v2/counts/${enc(id)}/items`, { items }, { ...QUIET }));
}

export async function closeCount(id: string): Promise<CountDetail> {
  return countDetailOf(await api.post(`/api/inventory/v2/counts/${enc(id)}/close`, {}, { ...QUIET }));
}

export async function cancelCount(id: string, reason: string): Promise<CountDetail> {
  return countDetailOf(await api.post(`/api/inventory/v2/counts/${enc(id)}/cancel`, { reason }, { ...QUIET }));
}

export async function reviewCount(id: string): Promise<CountReview> {
  const data = unwrap<CountReview>(await api.get(`/api/inventory/v2/counts/${enc(id)}/review`, { ...QUIET }));
  return { ...data, lines: asList<CountReviewLine>(data?.lines), costVisible: data?.costVisible === true };
}

export async function approveCount(id: string, body: { idempotencyKey: string; previewHash: string }): Promise<CountApproved> {
  const data = unwrap<CountApproved>(await api.post(`/api/inventory/v2/counts/${enc(id)}/approve`, body, { ...QUIET }));
  return { ...data, lines: asList(data?.lines), replayed: data?.replayed === true, costVisible: data?.costVisible === true };
}

/* ------------------------------------------------------------------------------------------------
 * F5-F3 — Ficha técnica e produção (servidor F5-B6)
 *   GET|POST /api/inventory/v2/boms, GET|POST /api/inventory/v2/production-orders, GET …/:id,
 *   GET …/:id/preview?extraCostCents= (custo ESTIMADO fora do hash), POST …/:id/complete, POST …/:id/cancel
 * ---------------------------------------------------------------------------------------------- */

export interface BomItem {
  id: string;
  lineNo: number;
  productId: string;
  /** Quantidade por unidade do acabado ×10⁴ (0,2500 = 2500), como o servidor guarda. */
  factor4: number;
}

export interface BillOfMaterials {
  id: string;
  productId: string;
  version: number;
  validFrom: string;
  validTo: string | null;
  notes: string | null;
  items: BomItem[];
  createdAt: string;
  createdBy: string;
}

export interface BomBody {
  idempotencyKey: string;
  productId: string;
  validFrom: string;
  notes?: string | null;
  /** Quantidade em texto de máquina, com ponto e até 4 casas ("0.2500"). */
  items: Array<{ productId: string; quantity: string }>;
}

export type ProductionStatus = "rascunho" | "concluida" | "cancelada" | "estornada";

export interface ProductionOrderItem {
  id: string;
  lineNo: number;
  productId: string;
  factor4: number;
  qtyMilli: number;
  roundedToZero: boolean;
}

export interface ProductionOrder {
  id: string;
  productId: string;
  bomId: string;
  locationId: string;
  qtyMilli: number;
  outputLot: CountNewLot | null;
  status: ProductionStatus;
  version: number;
  reason: string | null;
  items: ProductionOrderItem[];
  createdAt: string;
  createdBy: string;
  completedAt: string | null;
  completedBy: string | null;
  /** Custos REAIS (só para quem vê custo). */
  extraCostCents?: number | null;
  consumedValueCents?: number | null;
  outputValueCents?: number | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  reversedAt: string | null;
  reversedBy?: string | null;
  reverseReason?: string | null;
  /** Valores REAIS do estorno (só para quem vê custo): o que saiu do acabado e o que voltou aos componentes. */
  reversedOutputValueCents?: number | null;
  reversedConsumedValueCents?: number | null;
  reverseCostDifferenceCents?: number | null;
}

export interface ProductionOrdersPage extends Page<ProductionOrder> {
  costVisible: boolean;
}

export interface ProductionDetail {
  order: ProductionOrder;
  costVisible: boolean;
}

export interface ProductionPreviewLine {
  itemId: string;
  lineNo: number;
  productId: string;
  qtyMilli: number;
  roundedToZero: boolean;
  /** FIX-O13B (R2-M-02): ausentes (com `blindCount`) durante contagem cega do componente para quem não aprova inventário. */
  availableQtyMilli?: number;
  sufficient?: boolean;
  estimatedValueCents?: number | null;
  blindCount?: boolean;
}

export interface ProductionPreview {
  order: ProductionOrder;
  previewHash: string;
  /** FIX-O13B (R2-M-02): ausente quando algum componente está em contagem cega (o servidor não diz; quem decide é a conclusão). */
  sufficient?: boolean;
  lines: ProductionPreviewLine[];
  blindCountActive?: boolean;
  costVisible: boolean;
  extraCostCents?: number;
  /** ESTIMADOS ao custo médio (fora do hash). */
  estimatedConsumedValueCents?: number;
  estimatedOutputValueCents?: number;
  estimated?: boolean;
  cost?: string;
}

export interface ProductionCompleted {
  order: ProductionOrder;
  replayed: boolean;
  costVisible: boolean;
}

/** Um movimento que a produção gravou e que o estorno desfaz (quantidade e valor exatos, sem sinal). */
export interface ProductionReverseMovement {
  id: string;
  /** `production_output` = o acabado que entrou (sai no estorno); `production_consume` = componente que saiu (volta). */
  kind: string;
  itemId: string | null;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
  /** Só para quem vê custo. */
  valueCents?: number;
}

/** FIX-O8 P-F3-c: prévia do estorno (`GET …/reverse-preview`): o que volta, o que sai e o disponível do acabado agora. */
export interface ProductionReversePreview {
  order: ProductionOrder;
  previewHash: string;
  sufficient: boolean;
  outputAvailableQtyMilli: number;
  movements: ProductionReverseMovement[];
  costVisible: boolean;
  cost?: string;
}

export interface ProductionOrderBody {
  idempotencyKey: string;
  productId: string;
  locationId: string;
  qtyMilli: number;
  outputLot?: { code: string; expiresOn?: string | null } | null;
  reason?: string | null;
}

export async function listBoms(filters: { productId?: string; page?: number; pageSize?: number } = {}): Promise<Page<BillOfMaterials>> {
  return pageOf<BillOfMaterials>(unwrap<Partial<Page<BillOfMaterials>>>(await api.get("/api/inventory/v2/boms", { query: compact(filters), ...QUIET })));
}

export async function createBom(body: BomBody): Promise<BillOfMaterials> {
  return unwrap<{ bom: BillOfMaterials }>(await api.post("/api/inventory/v2/boms", body, { ...QUIET })).bom;
}

export async function listProductionOrders(filters: { status?: ProductionStatus; page?: number; pageSize?: number } = {}): Promise<ProductionOrdersPage> {
  const data = unwrap<Partial<ProductionOrdersPage>>(await api.get("/api/inventory/v2/production-orders", { query: compact(filters), ...QUIET }));
  return { ...pageOf<ProductionOrder>(data), costVisible: data?.costVisible === true };
}

export async function getProductionOrder(id: string): Promise<ProductionDetail> {
  const data = unwrap<Partial<ProductionDetail>>(await api.get(`/api/inventory/v2/production-orders/${enc(id)}`, { ...QUIET }));
  return { order: data.order as ProductionOrder, costVisible: data.costVisible === true };
}

export async function createProductionOrder(body: ProductionOrderBody): Promise<ProductionDetail> {
  const data = unwrap<Partial<ProductionDetail>>(await api.post("/api/inventory/v2/production-orders", body, { ...QUIET }));
  return { order: data.order as ProductionOrder, costVisible: data.costVisible === true };
}

export async function previewProduction(id: string, extraCostCents: number): Promise<ProductionPreview> {
  const data = unwrap<ProductionPreview>(await api.get(`/api/inventory/v2/production-orders/${enc(id)}/preview`, { query: { extraCostCents }, ...QUIET }));
  return { ...data, lines: asList<ProductionPreviewLine>(data?.lines), costVisible: data?.costVisible === true };
}

export async function completeProduction(id: string, body: { idempotencyKey: string; previewHash: string; extraCostCents: number }): Promise<ProductionCompleted> {
  const data = unwrap<ProductionCompleted>(await api.post(`/api/inventory/v2/production-orders/${enc(id)}/complete`, body, { ...QUIET }));
  return { order: data.order, replayed: data.replayed === true, costVisible: data.costVisible === true };
}

export async function cancelProduction(id: string, reason: string): Promise<ProductionDetail> {
  const data = unwrap<Partial<ProductionDetail>>(await api.post(`/api/inventory/v2/production-orders/${enc(id)}/cancel`, { reason }, { ...QUIET }));
  return { order: data.order as ProductionOrder, costVisible: data.costVisible === true };
}

/** FIX-O8 P-F3-c: prévia do estorno da produção concluída (estoque: aprovar). */
export async function previewProductionReverse(id: string): Promise<ProductionReversePreview> {
  const data = unwrap<ProductionReversePreview>(await api.get(`/api/inventory/v2/production-orders/${enc(id)}/reverse-preview`, { ...QUIET }));
  return { ...data, movements: asList<ProductionReverseMovement>(data?.movements), costVisible: data?.costVisible === true };
}

/** FIX-O8 P-F3-c: estorna a produção pelo valor exato, uma vez só; corpo `{ idempotencyKey, previewHash, reason }`. */
export async function reverseProduction(id: string, body: { idempotencyKey: string; previewHash: string; reason: string }): Promise<ProductionCompleted> {
  const data = unwrap<ProductionCompleted>(await api.post(`/api/inventory/v2/production-orders/${enc(id)}/reverse`, body, { ...QUIET }));
  return { order: data.order, replayed: data.replayed === true, costVisible: data.costVisible === true };
}

/* ------------------------------------------------------------------------------------------------
 * F5-F3 — Indicadores (servidor F5-B7; só leitura). Percentual em ppm inteiro; giro e cobertura já em texto ("2.50").
 *   GET /api/inventory/v2/analytics/abc | turnover | replenishment
 * ---------------------------------------------------------------------------------------------- */

export interface AnalyticsFilters {
  from?: string;
  to?: string;
  locationId?: string;
  page?: number;
  pageSize?: number;
}

export interface AnalyticsHeader {
  generatedAt: string;
  source: string;
  period: { from: string; to: string; days: number; timeZone: string };
  scope: { locationIds: string[]; wholeCompany: boolean };
  costVisible: boolean;
  page: number;
  pageSize: number;
  total: number;
}

export type AbcClass = "A" | "B" | "C";

export interface AbcItem {
  rank: number;
  productId: string;
  productName: string;
  cls: AbcClass;
  sharePpm: number;
  cumulativePpm: number;
  consumedQtyMilli: number;
  consumedValueCents?: number;
  noMovement: boolean;
}

export interface AbcReport extends AnalyticsHeader {
  basis: "valor" | "quantidade";
  cuts: { aPpm: number; bPpm: number };
  summary: { A: { products: number }; B: { products: number }; C: { products: number }; totalConsumedValueCents?: number };
  items: AbcItem[];
}

export interface TurnoverValueBlock {
  cogsCents: number;
  openingValueCents: number;
  closingValueCents: number;
  averageValueCents: number;
  turns: string | null;
  coverageDays: string | null;
}

export interface TurnoverItem {
  productId: string;
  productName: string;
  consumedQtyMilli: number;
  /** FIX-O11A: abertura, fechamento, médio, giro, cobertura, valor e consistência ausentes (com `blindCount`) durante contagem cega. */
  openingQtyMilli?: number;
  closingQtyMilli?: number;
  averageQtyMilli?: number;
  turnsByQuantity?: string | null;
  coverageDaysByQuantity?: string | null;
  value?: TurnoverValueBlock | null;
  costUnknown?: boolean;
  ledgerConsistent?: boolean;
  blindCount?: boolean;
}

export interface TurnoverReport extends AnalyticsHeader {
  valueBasis: "empresa" | "indisponivel_por_deposito" | "sem_permissao";
  totals?: TurnoverValueBlock | null;
  items: TurnoverItem[];
}

export type ReplenishmentStatus = "sem_minimo" | "acima_do_minimo" | "no_minimo" | "coberto_por_pedidos" | "comprar";

export interface ReplenishmentItem {
  productId: string;
  productName: string;
  /** FIX-O11A: saldo, sugestão, situação e cobertura ausentes (com `blindCount`) durante contagem cega para quem não aprova. */
  onHandMilli?: number;
  reservedMilli?: number;
  blockedMilli?: number;
  expiredMilli?: number;
  availableMilli?: number;
  openPurchaseMilli: number;
  minMilli: number | null;
  maxMilli: number | null;
  multipleMilli: number | null;
  /** Sugestão de compra calculada pelo servidor (unidade de estoque). */
  suggestedMilli?: number;
  status?: ReplenishmentStatus;
  consumedQtyMilli: number;
  coverageDaysByQuantity?: string | null;
  blindCount?: boolean;
}

export interface ReplenishmentReport extends AnalyticsHeader {
  limitsScope: "empresa";
  items: ReplenishmentItem[];
}

function reportOf<T extends { items: unknown[] }>(raw: unknown): T {
  const data = unwrap<T>(raw);
  return { ...data, items: asList(data?.items) };
}

export async function getAbc(filters: AnalyticsFilters & { basis?: "valor" | "quantidade" } = {}): Promise<AbcReport> {
  return reportOf<AbcReport>(await api.get("/api/inventory/v2/analytics/abc", { query: compact(filters), ...QUIET }));
}

export async function getTurnover(filters: AnalyticsFilters = {}): Promise<TurnoverReport> {
  return reportOf<TurnoverReport>(await api.get("/api/inventory/v2/analytics/turnover", { query: compact(filters), ...QUIET }));
}

export async function getReplenishment(filters: AnalyticsFilters & { onlySuggested?: boolean } = {}): Promise<ReplenishmentReport> {
  return reportOf<ReplenishmentReport>(await api.get("/api/inventory/v2/analytics/replenishment", { query: compact(filters), ...QUIET }));
}

/**
 * "Criar pedido de compra" a partir da reposição: abre o pedido novo de Compras (F1) com os itens sugeridos.
 * Formato combinado com a junção: `?novo=1&itens=<produto>~<milésimos>,…` (quantidade na unidade de estoque) e, quando o
 * recorte é um depósito, `&deposito=<id>`.
 */
export function purchaseOrderLink(items: ReadonlyArray<{ productId: string; qtyMilli: number }>, locationId?: string): string {
  const params = new URLSearchParams({ novo: "1", itens: items.map((item) => `${item.productId}~${item.qtyMilli}`).join(",") });
  if (locationId) params.set("deposito", locationId);
  return `/dashboard/compras?${params.toString()}`;
}

/* ------------------------------------------------------------------------------------------------
 * Erros em português, com a próxima ação
 * ---------------------------------------------------------------------------------------------- */

export interface InventoryErrorInfo {
  message: string;
  serverCode?: string;
  /** A prévia perdeu a validade (409): a tela refaz a prévia e a pessoa confirma de novo. */
  stale: boolean;
}

const GENERIC = "Não foi possível concluir. Tente de novo.";
const OFFLINE = "Sem conexão com o servidor. Confira a internet e tente de novo.";
/** FIX-O14B (Ruling R-O14B-01): reserva, bloqueio, movimento manual, transferência e produção parados durante a contagem cega. */
export const COUNT_IN_PROGRESS_MESSAGE = "Este produto está em contagem cega neste depósito. A operação fica parada até a contagem terminar. "
  + "Espere o fim da contagem ou peça a quem aprova o inventário.";
export const STALE_MESSAGE = "Isto mudou depois da prévia. Conferimos de novo: veja a prévia atualizada e confirme se ainda é o que você quer.";

export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

export function inventoryErrorInfo(error: unknown): InventoryErrorInfo {
  if (!(error instanceof ApiError)) return { message: GENERIC, stale: false };
  const serverCode = serverCodeOf(error);
  const base = serverCode ? { serverCode } : {};
  if (serverCode === "INVENTORY_PREVIEW_STALE") return { ...base, stale: true, message: STALE_MESSAGE };
  if (serverCode === "INVENTORY_COUNT_IN_PROGRESS") {
    // FIX-O14B (Ruling R-O14B-01): o texto do servidor já explica em pt-BR; sem ele, o mesmo recado daqui. Nunca um número.
    return { ...base, stale: false, message: /contagem cega/iu.test(error.message) ? error.message : COUNT_IN_PROGRESS_MESSAGE };
  }
  if (serverCode === "INVENTORY_INSUFFICIENT_STOCK") {
    const available = error.details?.availableQtyMilli;
    const tail = typeof available === "number" ? ` Disponível: ${formatQty(available)}.` : "";
    return { ...base, stale: false, message: `${error.message}${tail}` };
  }
  if (error.code === "forbidden" && !serverCode) return { ...base, stale: false, message: "O seu perfil não permite esta ação. Peça a quem administra a empresa." };
  if (error.code === "network" || error.code === "timeout") return { ...base, stale: false, message: OFFLINE };
  return { ...base, stale: false, message: error.message || GENERIC };
}
