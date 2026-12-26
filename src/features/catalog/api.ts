/**
 * F2-G2 — cliente da API do catálogo (`/api/catalog/*`, F2-B4 + F2-FIX2) e da consulta de códigos
 * fiscais (`/api/lookups/fiscal-codes`, F2-A5).
 *
 * Dinheiro sempre em centavos inteiros (`…Cents`); quantidade como texto decimal com ponto ("0.5").
 * As telas não chamam `api` direto: usam os hooks de `hooks.ts`.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { issuesToFieldErrors } from "./catalog-form";

import type { FiscalCodeType } from "../../../backend/shared/src/fiscal-codes";

export type CatalogItemType = "produto" | "servico" | "kit";
export type CatalogFormat = "simples" | "com_variacao";
export type KitPricing = "soma" | "fixo";

export interface CatalogFiscal {
  ncm?: string;
  cest?: string;
  origin?: number;
  nbs?: string;
  cClassTrib?: string;
  indOp?: string;
  serviceCodeLc116?: string;
  /** Código de tributação nacional do ISSQN (6 dígitos; só serviço). */
  cTribNac?: string;
}

export interface CatalogVariant {
  id: string;
  attributes: Record<string, string>;
  sku: string;
  gtin?: string;
  salePriceCents?: number;
  /** F5-J2D (R-F5-08): ausente quando a pessoa não pode ver custo (o servidor omite a chave); a tela trata como "sem custo". */
  costPriceCents?: number;
  active: boolean;
}

export interface KitComponent {
  componentItemId: string;
  componentVariantId?: string;
  quantity: string;
  unitPriceCents: number;
}

export interface CatalogItem {
  id: string;
  type: CatalogItemType;
  format: CatalogFormat;
  name: string;
  sku: string;
  gtin?: string;
  unit: string;
  salePriceCents: number;
  /** F5-J2D (R-F5-08): ausente quando a pessoa não pode ver custo (o servidor omite a chave); a tela trata como "sem custo". */
  costPriceCents?: number;
  categoryId?: string;
  description?: string;
  fiscal: CatalogFiscal;
  grossWeightKg?: string;
  netWeightKg?: string;
  variants: CatalogVariant[];
  kit: { pricing: KitPricing; components: KitComponent[] } | null;
  active: boolean;
  /** FIX-O11B: controla lote (só produto). Ausente (servidor antigo) = não controla. */
  tracksLots?: boolean;
  /** FIX-O11B: o lote exige validade (só com lote). Ausente = não controla. */
  tracksExpiry?: boolean;
  ownerId: string;
  importBatchId?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-E: vai de volta ao salvar; se o item mudou desde esta leitura (reajuste em massa, outra pessoa), o servidor recusa (409). */
  version: string;
}

/**
 * Aviso que não impede salvar (NCM_MISSING, FISCAL_CODES_UNVERIFIED, FISCAL_CODE_NOT_VALID_ON — código que não vale
 * hoje, a emissão é que bloqueia —, FISCAL_WARNINGS_UNAVAILABLE…). O texto vem pronto do servidor, em português.
 */
export interface CatalogWarning {
  code: string;
  severity: "warning";
  field?: string;
  message: string;
}

export interface CatalogIssue {
  code: string;
  severity: "error" | "warning";
  field?: string;
  message: string;
}

export interface CatalogCategory {
  id: string;
  name: string;
  parentId?: string;
}

/** Corpo de criação/edição (sem os campos do servidor). */
export interface CatalogItemBody {
  type: CatalogItemType;
  format?: CatalogFormat;
  name: string;
  sku: string;
  gtin?: string;
  unit: string;
  salePriceCents: number;
  costPriceCents?: number;
  categoryId?: string;
  description?: string;
  fiscal?: CatalogFiscal;
  variants?: Array<Omit<CatalogVariant, "id" | "active"> & { id?: string; active?: boolean }>;
  kit?: { pricing: KitPricing; components: KitComponent[] } | null;
  active?: boolean;
  /** FIX-O11B: só produto. Na edição, mudar passa pela conferência do estoque no servidor (409 com a próxima ação). */
  tracksLots?: boolean;
  tracksExpiry?: boolean;
}

export type CatalogItemPatch = Partial<Omit<CatalogItemBody, "categoryId">> & { categoryId?: string; version?: string };

export interface CatalogListParams {
  /** Um tipo ou vários (a API aceita "produto,servico"). */
  type?: CatalogItemType | CatalogItemType[];
  q?: string;
  /** F2-FIX14: código exato (SKU sem caixa ou GTIN) do item ou de uma variação — leitor do Caixa. */
  code?: string;
  categoryId?: string;
  active?: boolean;
  page?: number;
  pageSize?: number;
}

export interface CatalogListResult {
  items: CatalogItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface CatalogItemResult {
  item: CatalogItem;
  warnings: CatalogWarning[];
}

export type PriceAdjustmentMode = "percentual" | "somar" | "definir";
export type PriceAdjustmentRounding = "nenhum" | "final_90" | "final_99" | "inteiro";

export interface PriceAdjustmentRequest {
  filter: { categoryId?: string; itemIds?: string[]; type?: CatalogItemType };
  mode: PriceAdjustmentMode;
  /** percentual: pontos-base (1000 = 10 %); somar/definir: centavos. */
  value: number;
  rounding: PriceAdjustmentRounding;
}

export interface PriceAdjustmentPreview {
  previewToken: string;
  rows: Array<{ id: string; name: string; beforeCents: number; afterCents: number }>;
  count: number;
  expiresAt: string;
}

/** Código fiscal da busca: só os que valem na data (F4-B6); sem `on` o servidor usa o dia da empresa. */
export interface FiscalCodeOption {
  code: string;
  description: string;
  validFrom?: string;
  validTo?: string | null;
  sourceVersion?: string;
}

export const CATALOG_PAGE_SIZE = 50;

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) return (value as { data: T }).data;
  return value as T;
}

export async function listCatalogItems(params: CatalogListParams = {}): Promise<CatalogListResult> {
  const response = await api.get("/api/catalog/items", {
    query: {
      type: Array.isArray(params.type) ? params.type.join(",") : params.type,
      q: params.q?.trim() || undefined,
      code: params.code?.trim() || undefined,
      active: params.active === undefined ? undefined : String(params.active),
      categoryId: params.categoryId,
      page: params.page ?? 1,
      pageSize: params.pageSize ?? CATALOG_PAGE_SIZE,
    },
  });
  return unwrap<CatalogListResult>(response);
}

/** R27-C6: "sem" quando a empresa cadastra o preço sem CBS e IBS. É só o rótulo do campo: sem acesso às vendas, ele fica como sempre. */
export async function getPriceTaxMode(): Promise<"inclui" | "sem"> {
  const { rules } = unwrap<{ rules?: { priceTaxMode?: string } }>(await api.get("/api/sales/rules", { skipGlobalErrorHandler: true }));
  return rules?.priceTaxMode === "sem" ? "sem" : "inclui";
}

export async function getCatalogItem(id: string): Promise<CatalogItemResult> {
  return unwrap<CatalogItemResult>(await api.get(`/api/catalog/items/${encodeURIComponent(id)}`));
}

export async function createCatalogItem(body: CatalogItemBody, idempotencyKey: string): Promise<CatalogItemResult> {
  const response = await api.post("/api/catalog/items", { ...body, idempotencyKey }, { idempotencyKey });
  return unwrap<CatalogItemResult>(response);
}

export async function updateCatalogItem(id: string, patch: CatalogItemPatch): Promise<CatalogItemResult> {
  return unwrap<CatalogItemResult>(await api.patch(`/api/catalog/items/${encodeURIComponent(id)}`, patch, { skipGlobalErrorHandler: true }));
}

export async function deleteCatalogItem(id: string): Promise<void> {
  await api.delete(`/api/catalog/items/${encodeURIComponent(id)}`);
}

export async function duplicateCatalogItem(id: string, idempotencyKey: string): Promise<CatalogItemResult> {
  const response = await api.post(`/api/catalog/items/${encodeURIComponent(id)}/duplicate`, { idempotencyKey }, { idempotencyKey });
  return unwrap<CatalogItemResult>(response);
}

export async function listCatalogCategories(): Promise<CatalogCategory[]> {
  return unwrap<{ items: CatalogCategory[] }>(await api.get("/api/catalog/categories")).items;
}

export async function createCatalogCategory(name: string): Promise<CatalogCategory> {
  return unwrap<{ category: CatalogCategory }>(await api.post("/api/catalog/categories", { name })).category;
}

export async function deleteCatalogCategory(id: string): Promise<void> {
  await api.delete(`/api/catalog/categories/${encodeURIComponent(id)}`);
}

export async function previewPriceAdjustment(request: PriceAdjustmentRequest): Promise<PriceAdjustmentPreview> {
  return unwrap<PriceAdjustmentPreview>(await api.post("/api/catalog/price-adjustments/preview", request));
}

export async function applyPriceAdjustment(previewToken: string, idempotencyKey: string): Promise<{ updated: number }> {
  const response = await api.post("/api/catalog/price-adjustments", { previewToken, idempotencyKey }, { idempotencyKey });
  return unwrap<{ updated: number }>(response);
}

export async function searchFiscalCodes(type: FiscalCodeType, q: string): Promise<FiscalCodeOption[]> {
  return unwrap<{ items: FiscalCodeOption[] }>(await api.get("/api/lookups/fiscal-codes", { query: { type, q } })).items;
}

export interface CatalogErrorInfo {
  /** Código do servidor (SKU_DUPLICATE, PRICE_ADJUSTMENT_STALE…), quando veio. */
  serverCode: string | undefined;
  message: string;
  /** Mensagem por campo ("sku", "variants.1.gtin", "fiscal.ncm"); `form` = sem campo. */
  fieldErrors: Record<string, string>;
}

/** Lê o erro da API do catálogo: código do servidor, mensagem e erros campo a campo. */
export function catalogErrorInfo(error: unknown): CatalogErrorInfo {
  const apiError = ApiError.from(error);
  const details = apiError.details ?? {};
  const serverCode = typeof details.serverCode === "string" ? details.serverCode : undefined;
  const fieldErrors: Record<string, string> = Array.isArray(details.issues)
    ? issuesToFieldErrors((details.issues as CatalogIssue[]).filter((issue) => issue && typeof issue === "object"))
    : {};
  if (Array.isArray(details.fields)) {
    for (const entry of details.fields as Array<{ field?: unknown }>) {
      if (typeof entry?.field === "string") fieldErrors[entry.field] ??= apiError.message;
    }
  }
  if (typeof details.field === "string") fieldErrors[details.field] ??= apiError.message;
  // F2-FIX15: variação já usada (venda, contrato, PDV, kit...) não sai do item: o aviso vai para a
  // lista de variações, com o texto amigável se o servidor não mandou mensagem.
  const friendly = serverCode ? FRIENDLY_MESSAGES[serverCode] : undefined;
  const message = apiError.message.trim() === "" && friendly ? friendly : apiError.message;
  if (serverCode === "VARIANT_IN_USE") fieldErrors.variants ??= message;
  return { serverCode, message, fieldErrors };
}

/** F2-FIX15: texto amigável quando o servidor não mandou mensagem (mesmo texto do backend). */
const FRIENDLY_MESSAGES: Readonly<Record<string, string>> = {
  VARIANT_IN_USE: "Esta variação já foi usada (venda, orçamento, contrato, PDV, compra, tabela de preço, kit ou estoque). Inative a variação em vez de excluir.",
  CATEGORY_CYCLE: "A categoria-pai escolhida fica dentro desta categoria (formaria um ciclo). Escolha outra categoria-pai.",
};
