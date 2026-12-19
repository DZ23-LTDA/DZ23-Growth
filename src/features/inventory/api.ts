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
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
  /** Já calculado pelo servidor: a tela nunca refaz a conta. */
  availableMilli: number;
  companyQtyMilli: number;
  belowMinimum: boolean;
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
  inQtyMilli: number;
  outQtyMilli: number;
  resultingCompanyQtyMilli: number;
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
  lowStock: boolean;
  resultingCompanyQtyMilli: number;
  resultingLocationOnHandMilli: number;
  valueCents?: number;
  costDifferenceCents?: number;
  resultingValueCents?: number;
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
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
  availableMilli: number;
  /** Validade antes de hoje (a data de negócio, calculada pelo servidor). */
  expired: boolean;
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
  /** Disponível AGORA na origem (em mãos − reservado − bloqueado), calculado pelo servidor. */
  availableQtyMilli: number;
  sufficient: boolean;
  estimatedValueCents?: number | null;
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
  if (serverCode === "INVENTORY_INSUFFICIENT_STOCK") {
    const available = error.details?.availableQtyMilli;
    const tail = typeof available === "number" ? ` Disponível: ${formatQty(available)}.` : "";
    return { ...base, stale: false, message: `${error.message}${tail}` };
  }
  if (error.code === "forbidden" && !serverCode) return { ...base, stale: false, message: "O seu perfil não permite esta ação. Peça a quem administra a empresa." };
  if (error.code === "network" || error.code === "timeout") return { ...base, stale: false, message: OFFLINE };
  return { ...base, stale: false, message: error.message || GENERIC };
}
