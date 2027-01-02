/**
 * F2-G3 — cliente das APIs que o formulário único usa: vendas (`/api/sales/documents`, F2-C4 +
 * FIX6), preços e configurações (`/api/pricing/unit-price`, `/api/price-lists`, `/api/salespeople`,
 * `/api/sales/rules`, R-F6-73), contratos (`/api/sales/contracts`, F2-D3), pessoas
 * (`/api/parties`, F2-B3) e catálogo (`/api/catalog/items`, F2-B4, pelo cliente do G2).
 *
 * Dinheiro sempre em centavos inteiros (`…Cents`); percentuais em pontos-base; quantidade em texto
 * com ponto ("0.5"). As telas não chamam `api` direto: usam os hooks de `hooks.ts`.
 */
import { listCatalogItems, type CatalogItem } from "@/features/catalog/api";
import { readAllPages } from "@/lib/all-pages";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { isPublicBuyerCode } from "../../../backend/shared/src/public-buyer";
import type { BillingFrequency, ContractEnd } from "../../../backend/shared/src/recurrence";
import {
  DEFAULT_SALES_SETTINGS,
  type PaymentMethod,
  type SalesDiscount,
  type SalesDocument,
  type SalesInstallment,
  type SalesRules,
} from "../../../backend/shared/src/sales";

export type { SalesDocument } from "../../../backend/shared/src/sales";

export interface SalesItemBody {
  itemId: string;
  variantId?: string;
  description?: string;
  quantity: string;
  unitPriceCents?: number;
  discountCents?: number;
}

export interface SalesDocumentBody {
  kind: "orcamento" | "pedido" | "venda";
  partyId: string;
  salespersonId?: string;
  priceListId?: string;
  issueDate?: string;
  validUntil?: string;
  deliveryDate?: string;
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  items: SalesItemBody[];
  discount?: SalesDiscount;
  freightCents?: number;
  otherCostsCents?: number;
  installments?: SalesInstallment[];
  notes?: string;
  internalNotes?: string;
  fiscalNotes?: string;
  fiscalOperationNature?: string;
  opportunityId?: string;
  overrideCreditLimit?: boolean;
  expectedTotalCents?: number;
  acknowledgeFiscalBlock?: { readinessHash: string };
}

/** O que a pessoa confirmou depois de uma recusa: crédito, total visto (R27) e nota que não sai (R27). */
export type SaleApproval = Pick<SalesDocumentBody, "overrideCreditLimit" | "expectedTotalCents" | "acknowledgeFiscalBlock">;

export interface ContractBody {
  partyId: string;
  salespersonId?: string;
  items: SalesItemBody[];
  discount?: SalesDiscount;
  billing: {
    frequency: BillingFrequency;
    dayOfMonth?: number;
    startDate: string;
    end?: ContractEnd;
    paymentMethod?: PaymentMethod;
    generateDaysBefore?: number;
  };
  adjustment?: { mode: "indice"; index: "ipca" | "igpm" | "inpc"; month: number } | { mode: "percentual_fixo"; percentBp: number; month: number } | null;
  financeCategoryId?: string;
  costCenterId?: string;
  notes?: string;
}

export interface RecurringContractResult {
  id: string;
  number: number;
  status: string;
  amountCents?: number;
  version: string;
}

export interface CustomerOption {
  id: string;
  name: string;
  tradeName?: string;
  document?: string | { value: string; masked?: boolean };
  defaultPriceListId?: string;
  defaultSalespersonId?: string;
  paymentTermsDays?: number;
  creditLimitCents?: number | null;
}

export interface UnitPrice {
  unitPriceCents: number;
  source: "lista_item" | "lista_percentual" | "variacao" | "item" | string;
  priceListId?: string;
}

export interface NamedOption {
  id: string;
  name: string;
  active?: boolean;
}

export type SalesSettingsView = SalesRules & {
  /** Falso quando o perfil não vê vendas: valem os padrões. */
  known: boolean;
};

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) return (value as { data: T }).data;
  return value as T;
}

const blank = (value: string | undefined) => (value && value.trim() ? value : undefined);

/* ---------------------------------- vendas ---------------------------------- */

export async function createSalesDocument(body: SalesDocumentBody, idempotencyKey: string): Promise<SalesDocument> {
  return unwrap<SalesDocument>(await api.post("/api/sales/documents", { ...body, idempotencyKey }, { idempotencyKey }));
}

/** PATCH: campo ausente não muda; `null` limpa o opcional (F2-G5, edição com o mesmo formulário). */
export type SalesDocumentPatch = {
  [K in Exclude<keyof SalesDocumentBody, "kind" | keyof SaleApproval>]?: SalesDocumentBody[K] | null;
} & {
  /** FIX-REV-E: a versão do documento que a pessoa leu; sem ela o servidor recusa mudança de valor (400). */
  version?: string;
  /** R27: o total que a pessoa conferiu depois do aviso. */
  expectedTotalCents?: number;
};

/** A tela que chama mostra a recusa no lugar certo (com o que vale agora): sem o segundo aviso, geral, no canto (J2-D12). */
const OWN_NOTICE = { skipGlobalErrorHandler: true } as const;

export async function updateSalesDocument(id: string, patch: SalesDocumentPatch): Promise<SalesDocument> {
  return unwrap<SalesDocument>(await api.patch(`/api/sales/documents/${encodeURIComponent(id)}`, patch, OWN_NOTICE));
}

/* ------------------------------ página Vendas (F2-G5) ------------------------------ */

/** Situação de cada conta a receber da venda (C5): vem do Financeiro, não é calculada aqui. */
export interface SaleReceivableStatus {
  installment: number;
  receivableId: string;
  status: "aberta" | "paga" | "cancelada" | "vencida";
  amountCents: number;
  paidCents: number;
  dueDate: string;
}

export type SalesDocumentDetail = SalesDocument & { receivables: SaleReceivableStatus[] };

export interface SalesListParams {
  kind: SalesDocument["kind"];
  status?: string[];
  partyId?: string;
  salespersonId?: string;
  from?: string;
  to?: string;
  q?: string;
  page: number;
  pageSize: number;
}

export interface SalesListResult {
  items: SalesDocument[];
  total: number;
  page: number;
  pageSize: number;
}

const docPath = (id: string, action = "") => `/api/sales/documents/${encodeURIComponent(id)}${action}`;

/**
 * F2-J1: lista de `{ items }` lida com defesa — resposta sem `items` (envelope vazio, array cru de um
 * proxy ou simulação) vira lista vazia em vez de quebrar a tela (mesmo padrão de comissões e funil).
 */
function itemsOf<T>(data: unknown): T[] {
  const items = (data as { items?: unknown } | null | undefined)?.items;
  return Array.isArray(items) ? (items as T[]) : [];
}

export async function listSalesDocuments(params: SalesListParams): Promise<SalesListResult> {
  const data = unwrap<Partial<SalesListResult> | null>(await api.get("/api/sales/documents", {
    query: {
      kind: params.kind,
      status: params.status && params.status.length > 0 ? params.status.join(",") : undefined,
      partyId: blank(params.partyId),
      salespersonId: blank(params.salespersonId),
      from: blank(params.from),
      to: blank(params.to),
      q: blank(params.q),
      page: params.page,
      pageSize: params.pageSize,
    },
  }));
  const items = itemsOf<SalesDocument>(data);
  return {
    items,
    total: typeof data?.total === "number" ? data.total : items.length,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export async function getSalesDocument(id: string): Promise<SalesDocumentDetail> {
  const doc = unwrap<SalesDocumentDetail>(await api.get(docPath(id)));
  return { ...doc, receivables: doc.receivables ?? [] };
}

export interface ConvertInput extends SaleApproval {
  to: "venda" | "pedido";
  idempotencyKey: string;
  /** FIX-REV-E: a versão mostrada na tela: o documento mudou no meio → 409 e nada nasce com valor que a pessoa não viu. */
  version: string;
}

const approvalBody = ({ overrideCreditLimit, expectedTotalCents, acknowledgeFiscalBlock }: SaleApproval): SaleApproval => ({
  ...(overrideCreditLimit ? { overrideCreditLimit: true } : {}),
  ...(expectedTotalCents !== undefined ? { expectedTotalCents } : {}),
  ...(acknowledgeFiscalBlock ? { acknowledgeFiscalBlock } : {}),
});

/** Orçamento → venda ou pedido (1 clique). Repetir devolve o mesmo documento (C4 + FIX6). */
export async function convertSalesDocument(id: string, input: ConvertInput): Promise<SalesDocument> {
  const body = { to: input.to, idempotencyKey: input.idempotencyKey, version: input.version, ...approvalBody(input) };
  return unwrap<SalesDocument>(await api.post(docPath(id, "/convert"), body, { idempotencyKey: input.idempotencyKey, ...OWN_NOTICE }));
}

/** Pedido aberto → venda confirmada. Faturar de novo devolve a mesma venda. */
export async function invoiceSalesOrder(id: string, input: Omit<ConvertInput, "to">): Promise<SalesDocument> {
  const body = { idempotencyKey: input.idempotencyKey, version: input.version, ...approvalBody(input) };
  return unwrap<SalesDocument>(await api.post(docPath(id, "/invoice"), body, { idempotencyKey: input.idempotencyKey, ...OWN_NOTICE }));
}

/** Cancela venda ou pedido; repetir devolve o documento já cancelado (FIX6). */
export async function cancelSalesDocument(id: string, reason: string): Promise<SalesDocument> {
  return unwrap<SalesDocument>(await api.post(docPath(id, "/cancel"), { reason: reason.trim() }));
}

/** Cópia em rascunho (venda vira orçamento). */
export async function duplicateSalesDocument(id: string, idempotencyKey: string): Promise<SalesDocument> {
  return unwrap<SalesDocument>(await api.post(docPath(id, "/duplicate"), { idempotencyKey }, { idempotencyKey }));
}

export interface QuoteShareLink {
  url: string;
  expiresAt: string;
}

/** Link de aprovação do orçamento (C9). Um link novo revoga o anterior; rascunho vira "enviado". */
export async function shareQuote(id: string): Promise<QuoteShareLink> {
  return unwrap<QuoteShareLink>(await api.post(docPath(id, "/share"), {}));
}

export async function revokeQuoteShare(id: string): Promise<void> {
  await api.delete(docPath(id, "/share"));
}

export async function sendQuoteEmail(id: string, input: { to: string; url: string; message?: string; idempotencyKey: string }): Promise<void> {
  const body = { to: input.to.trim(), url: input.url, idempotencyKey: input.idempotencyKey, ...(input.message?.trim() ? { message: input.message.trim() } : {}) };
  await api.post(docPath(id, "/send-email"), body, { idempotencyKey: input.idempotencyKey });
}

/* ------------------------------ contratos na página Vendas (F2-G5) ------------------------------ */

export type ContractStatus = "rascunho" | "ativo" | "suspenso" | "encerrado";

export interface ContractSummary {
  id: string;
  number: number;
  partyId: string;
  salespersonId?: string;
  status: ContractStatus;
  billing: { frequency: BillingFrequency; dayOfMonth?: number; startDate: string; end: ContractEnd; paymentMethod: PaymentMethod };
  billingsGenerated: number;
  nextBillingDate?: string;
  itemCount?: number;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-D: vai de volta em toda alteração; se o contrato mudou desde esta leitura, o servidor recusa (409 CONTRACT_CHANGED). */
  version: string;
}

export interface ContractPreviewEntry {
  dueDate: string;
  competence: string;
  amountCents: number;
  /** Valor que depende de reajuste ainda não decidido. */
  projected: boolean;
}

export interface ContractBillingRow {
  id: string;
  competence: string;
  dueDate: string;
  amountCents: number;
  salesDocumentId?: string;
  status: "gerada" | "cancelada";
}

export type ContractDetail = ContractSummary & {
  amountCents: number;
  items: Array<{ id: string; description: string; quantity: string; unitPriceCents: number; discountCents: number }>;
  billings: ContractBillingRow[];
  next: ContractPreviewEntry | null;
  /** R27: só quando a próxima cobrança não é o preço combinado; valores nulos = ainda não dá para calcular. */
  nextCharge?: { competence: string; agreedCents: number; taxesOnTopCents: number | null; totalCents: number | null; fiscalBlock: { reasons: Array<{ code: string; message: string }> } | null };
  notes?: string;
};

export interface ContractAdjustmentRecord {
  id: string;
  contractId: string;
  competence: string;
  mode: "indice" | "percentual_fixo";
  index?: "ipca" | "igpm" | "inpc";
  accumulatedPercent?: string;
  beforeCents: number;
  afterCents?: number;
  status: "proposto" | "aplicado" | "recusado" | "adiado";
  /** Por que foi adiado (só no `adiado`); ausente quando o servidor não sabe dizer. */
  deferReason?: "aviso_curto" | "indice_nao_publicado";
  note?: string;
  version: string;
}

/** As versões que a pessoa estava vendo do contrato e do reajuste. */
export interface AdjustmentVersions {
  version: string;
  adjustmentVersion: string;
}

const contractPath = (id: string, action = "") => `/api/sales/contracts/${encodeURIComponent(id)}${action}`;

export async function listContracts(params: { status?: ContractStatus; partyId?: string; q?: string } = {}): Promise<ContractSummary[]> {
  return readAllPages(async (page) => {
    const response = await api.get<unknown>("/api/sales/contracts", {
      query: { status: params.status, partyId: blank(params.partyId), q: blank(params.q), page: page === 1 ? undefined : page },
    });
    return { data: itemsOf<ContractSummary>(unwrap<unknown>(response)), meta: { hasMore: (response as { meta?: { hasMore?: boolean } } | null)?.meta?.hasMore === true } };
  });
}

export async function getContract(id: string): Promise<ContractDetail> {
  return unwrap<ContractDetail>(await api.get(contractPath(id)));
}

export async function previewContract(id: string, count = 12): Promise<{ items: ContractPreviewEntry[]; nextCharge?: ContractDetail["nextCharge"] }> {
  return unwrap(await api.get(contractPath(id, "/preview"), { query: { count } }));
}

export async function listContractAdjustments(id: string): Promise<ContractAdjustmentRecord[]> {
  return unwrap<{ items: ContractAdjustmentRecord[] }>(await api.get(contractPath(id, "/adjustments"))).items;
}

export async function rejectContractAdjustment(id: string, adjustmentId: string, versions: AdjustmentVersions): Promise<ContractAdjustmentRecord> {
  return unwrap<ContractAdjustmentRecord>(await api.post(contractPath(id, `/adjustments/${encodeURIComponent(adjustmentId)}/reject`), versions, OWN_NOTICE));
}

export async function editContractAdjustment(id: string, adjustmentId: string, percentBp: number, versions: AdjustmentVersions): Promise<ContractAdjustmentRecord> {
  return unwrap<ContractAdjustmentRecord>(await api.post(contractPath(id, `/adjustments/${encodeURIComponent(adjustmentId)}/edit`), { percentBp, ...versions }, OWN_NOTICE));
}

export async function setQuoteStatus(id: string, status: "enviado" | "aprovado" | "recusado", version: string): Promise<SalesDocument> {
  return unwrap<SalesDocument>(await api.post(`/api/sales/documents/${encodeURIComponent(id)}/status`, { status, version }, OWN_NOTICE));
}

/* ---------------------------------- contratos ---------------------------------- */

export async function createContract(body: ContractBody, idempotencyKey: string): Promise<RecurringContractResult> {
  return unwrap<RecurringContractResult>(await api.post("/api/sales/contracts", { ...body, idempotencyKey }, { idempotencyKey }));
}

/** `expectedTotalCents` (R27): o total por cobrança que a pessoa conferiu, quando o preço do contrato soma impostos por fora. */
export async function activateContract(id: string, version: string, expectedTotalCents?: number): Promise<RecurringContractResult> {
  return unwrap<RecurringContractResult>(await api.post(`/api/sales/contracts/${encodeURIComponent(id)}/activate`, { version, ...(expectedTotalCents === undefined ? {} : { expectedTotalCents }) }, OWN_NOTICE));
}

/* ---------------------------------- preços e configurações ---------------------------------- */

export async function getUnitPrice(params: { itemId: string; variantId?: string; partyId?: string; priceListId?: string; on?: string }): Promise<UnitPrice> {
  return unwrap<UnitPrice>(await api.get("/api/pricing/unit-price", {
    query: {
      itemId: params.itemId,
      variantId: blank(params.variantId),
      partyId: blank(params.partyId),
      priceListId: blank(params.priceListId),
      on: blank(params.on),
    },
  }));
}

export async function listPriceLists(): Promise<NamedOption[]> {
  return itemsOf<NamedOption>(unwrap<unknown>(await api.get("/api/price-lists", { query: { active: "true" } })));
}

export async function listSalespeople(): Promise<NamedOption[]> {
  return itemsOf<NamedOption>(unwrap<unknown>(await api.get("/api/salespeople", { query: { active: "true" } })));
}

/** R-F6-73: as regras que a venda usa, abertas a quem vê vendas. Sem permissão (403), valem os padrões: o servidor confere de novo. */
export async function getSalesSettings(): Promise<SalesSettingsView> {
  try {
    const { rules } = unwrap<{ rules: SalesRules }>(await api.get("/api/sales/rules"));
    return { ...rules, known: true };
  } catch (error) {
    if (ApiError.from(error).code === "forbidden") return { maxDiscountBp: DEFAULT_SALES_SETTINGS.maxDiscountBp, defaultValidityDays: DEFAULT_SALES_SETTINGS.defaultValidityDays, known: false };
    throw error;
  }
}

/* ---------------------------------- financeiro ---------------------------------- */

/** F3-C6: categorias e centros de custo vêm do financeiro novo (`/api/finance/categories` e `/cost-centers`). */
export async function listFinanceCategories(): Promise<NamedOption[]> {
  const items = itemsOf<NamedOption & { kind?: string }>(unwrap<unknown>(await api.get("/api/finance/categories", { query: { active: "true" } })));
  // A venda gera receita: categoria de despesa não entra na lista.
  return items.filter((item) => item.kind === undefined || item.kind === "receita").map(({ id, name }) => ({ id, name }));
}

export async function listCostCenters(): Promise<NamedOption[]> {
  const items = itemsOf<NamedOption>(unwrap<unknown>(await api.get("/api/finance/cost-centers", { query: { active: "true" } })));
  return items.map(({ id, name }) => ({ id, name }));
}

/* ---------------------------------- pessoas e catálogo ---------------------------------- */

export async function searchCustomers(q: string): Promise<CustomerOption[]> {
  return itemsOf<CustomerOption>(unwrap<unknown>(await api.get("/api/parties", {
    query: { role: "customer", q: q.trim(), active: "true", pageSize: 20 },
  })));
}

/** Cadastro rápido de cliente ("criar novo" no seletor): só o nome; o resto, na ficha. */
export async function createCustomerQuick(input: { name: string; kind: "pf" | "pj" }, idempotencyKey: string): Promise<CustomerOption> {
  const body = { idempotencyKey, kind: input.kind, roles: ["customer"], name: input.name.trim() };
  return unwrap<CustomerOption>(await api.post("/api/parties", body, { idempotencyKey }));
}

export type SellableItem = Pick<CatalogItem, "id" | "name" | "sku" | "unit" | "salePriceCents" | "costPriceCents" | "variants" | "type">;

/** Itens ativos do catálogo para vender (produto, serviço e kit). */
export async function searchSellableItems(q: string): Promise<SellableItem[]> {
  const result = await listCatalogItems({ q, active: true, pageSize: 20 });
  return result.items;
}

/* ---------------------------------- erros ---------------------------------- */

export interface CreditProblem {
  openCents: number;
  limitCents: number | null;
  blocked: boolean;
}

/** R27: a venda que o servidor devolveu para a pessoa conferir. `approval` é o que volta quando ela confirma. */
export interface SaleToConfirm {
  agreedCents: number;
  taxesOnTopCents: number;
  totalCents: number;
  reasons: Array<{ code: string; model: string | null; message: string; nextStep: string }>;
  approval: SaleApproval;
}

export interface SalesErrorInfo {
  serverCode: string | undefined;
  httpStatus: number | undefined;
  message: string;
  /** Próxima ação em português simples, quando o código pede uma. */
  nextAction?: string;
  fieldErrors: Record<string, string>;
  credit?: CreditProblem;
  confirm?: SaleToConfirm;
  maxDiscountBp?: number;
  /** R27: a resposta está no cadastro do cliente (órgão público ou particular): a tela mostra o caminho até ele. */
  askBuyerType?: boolean;
  /** R27: mercadoria e serviço juntos: a saída é fazer duas vendas. */
  mixedItems?: boolean;
}

const INSTALLMENT_CODES = new Set(["SALES_INSTALLMENTS_INVALID", "SALES_INSTALLMENTS_MISMATCH"]);
const FIELD_BY_CODE: Record<string, string> = {
  SALES_PARTY_NOT_FOUND: "partyId",
  SALES_PARTY_NOT_CUSTOMER: "partyId",
  SALES_SALESPERSON_NOT_FOUND: "salespersonId",
  SALES_PRICE_LIST_NOT_FOUND: "priceListId",
  SALES_DISCOUNT_INVALID: "discount",
  SALES_DATE_INVALID: "issueDate",
  SALES_ITEMS_REQUIRED: "items",
  SALES_ITEM_NOT_FOUND: "items",
  SALES_ITEM_INACTIVE: "items",
};

const NEXT_ACTION: Record<string, string> = {
  SALE_LOCKED: "Este documento já foi confirmado. Atualize a tela; para mudar valores, cancele e faça outro.",
  SALES_INVALID_TRANSITION: "A situação mudou enquanto você editava. Atualize a tela e veja as ações disponíveis.",
  SALES_SOURCE_ALREADY_CONVERTED: "Abra a venda gerada em vez de converter de novo.",
  SALES_IDEMPOTENCY_KEY_REUSED: "Recarregue a tela e salve de novo.",
  // F2-FIX16: a mesma chave de envio voltou com outros dados (o servidor não devolve mais o antigo calado).
  IDEMPOTENCY_KEY_REUSED: "Recarregue a tela e salve de novo.",
  SALE_HAS_PAYMENTS: "Estorne o recebimento no Financeiro e depois cancele a venda.",
};

const CONFIRM_CODES = new Set(["SALES_TOTAL_CHANGED", "SALES_FISCAL_NOT_READY", "CONTRACT_TOTAL_CHANGED"]);

function saleToConfirm(details: Record<string, unknown>): SaleToConfirm | undefined {
  const { agreedCents, taxesOnTopCents, totalCents, readinessHash, reasons } = details;
  if (typeof agreedCents !== "number" || typeof taxesOnTopCents !== "number" || typeof totalCents !== "number") return undefined;
  return {
    agreedCents, taxesOnTopCents, totalCents,
    reasons: Array.isArray(reasons) ? (reasons as SaleToConfirm["reasons"]) : [],
    approval: { expectedTotalCents: totalCents, ...(typeof readinessHash === "string" ? { acknowledgeFiscalBlock: { readinessHash } } : {}) },
  };
}

/** Lê o erro da API de vendas e contratos: código do servidor, próxima ação, campos e crédito. */
export function salesErrorInfo(error: unknown): SalesErrorInfo {
  const apiError = ApiError.from(error);
  const details = apiError.details ?? {};
  const serverCode = typeof details.serverCode === "string" ? details.serverCode : undefined;
  const fieldErrors: Record<string, string> = {};
  for (const entry of apiError.fieldErrors ?? []) fieldErrors[entry.field] = entry.message;
  if (Array.isArray(details.fields)) {
    for (const field of details.fields as unknown[]) {
      if (typeof field === "string") fieldErrors[field] ??= apiError.message;
      else if (field && typeof field === "object" && typeof (field as { field?: unknown }).field === "string") {
        fieldErrors[(field as { field: string }).field] ??= apiError.message;
      }
    }
  }
  if (serverCode && INSTALLMENT_CODES.has(serverCode)) fieldErrors.installments ??= apiError.message;
  if (serverCode && FIELD_BY_CODE[serverCode]) fieldErrors[FIELD_BY_CODE[serverCode]!] ??= apiError.message;

  const info: SalesErrorInfo = { serverCode, httpStatus: apiError.httpStatus, message: apiError.message, fieldErrors };
  if (serverCode && NEXT_ACTION[serverCode]) info.nextAction = NEXT_ACTION[serverCode];
  if (serverCode === "CREDIT_LIMIT_EXCEEDED") {
    info.credit = {
      openCents: typeof details.openCents === "number" ? details.openCents : 0,
      limitCents: typeof details.limitCents === "number" ? details.limitCents : null,
      blocked: details.reason === "credito_bloqueado",
    };
  }
  if (isPublicBuyerCode(serverCode)) info.askBuyerType = true;
  if (Array.isArray(details.reasons) && details.reasons.some((reason) => (reason as { code?: unknown } | null)?.code === "SALE_MIXED_ITEMS")) info.mixedItems = true;
  if (serverCode && CONFIRM_CODES.has(serverCode)) info.confirm = saleToConfirm(details);
  if (serverCode === "SALES_DISCOUNT_APPROVAL_REQUIRED" && typeof details.maxDiscountBp === "number") info.maxDiscountBp = details.maxDiscountBp;
  return info;
}
