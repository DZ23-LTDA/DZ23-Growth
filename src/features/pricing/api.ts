/**
 * F2-G4 — cliente da API de preços, vendedores, regras de comissão e configurações de venda (F2-C3 +
 * F2-FIX6) e as regras puras que a tela usa antes de enviar.
 *
 * Dinheiro em centavos inteiros (`…Cents`), percentual em pontos-base inteiros (`…Bp`; 525 = 5,25 %),
 * datas em `AAAA-MM-DD`. As faixas abaixo são as mesmas do zod da C3 (400) e do domínio C1 (422):
 * a tela barra antes para a pessoa não perder o envio, e o servidor continua sendo quem decide.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { formatBRL } from "@/lib/money";

import { MAX_MONEY_CENTS } from "../../../backend/shared/src/money";
import type { CommissionTaxBase, PriceTaxGuide, PriceTaxMode } from "../../../backend/shared/src/price-tax";
import { SALES_LIMITS } from "../../../backend/shared/src/sales";

export type PriceListKind = "percentual" | "fixa";
export type PriceListAppliesTo = "produtos" | "servicos" | "todos";
export type CommissionRuleScope = "geral" | "categoria" | "item";
export type CommissionBase = "faturamento" | "recebimento";
export type DocumentSequenceKind = "orcamento" | "pedido" | "venda" | "contrato";

export const SEQUENCE_KINDS: readonly DocumentSequenceKind[] = ["orcamento", "pedido", "venda", "contrato"];

/** Faixas da C3 (FIX6 item 7). */
export const PRICING_LIMITS = Object.freeze({
  /** Ajuste da tabela percentual: acima de −100 % e até +1.000 %. */
  adjustment: { min: -9_999, max: 100_000 },
  /** Comissão e desconto máximo: 0 % a 100 %. */
  percent: { min: 0, max: 10_000 },
  maxPriceCents: MAX_MONEY_CENTS,
  maxPriceListItems: 5_000,
  maxValidityDays: SALES_LIMITS.maxValidityDays,
  maxInstallments: SALES_LIMITS.maxInstallments,
  maxIntervalDays: SALES_LIMITS.maxIntervalDays,
  maxQuoteFooter: 10_000,
});

export interface PriceListItem {
  itemId: string;
  variantId?: string;
  priceCents: number;
}

export interface PriceList {
  id: string;
  name: string;
  kind: PriceListKind;
  adjustmentBp?: number;
  appliesTo: PriceListAppliesTo;
  validFrom?: string;
  validTo?: string;
  active: boolean;
  items: PriceListItem[];
  /** FIX-REV-E: vai de volta ao salvar; se a tabela mudou desde esta leitura, o servidor recusa (409 PRICE_LIST_CHANGED). */
  version: string;
}

export type PriceListSummary = Omit<PriceList, "items"> & { itemCount: number; createdAt: string; updatedAt: string };

export interface PriceListBody {
  name: string;
  kind: PriceListKind;
  adjustmentBp?: number;
  appliesTo: PriceListAppliesTo;
  validFrom?: string;
  validTo?: string;
  active: boolean;
  items?: PriceListItem[];
}

export interface PriceListPatch {
  name?: string;
  kind?: PriceListKind;
  adjustmentBp?: number | null;
  appliesTo?: PriceListAppliesTo;
  validFrom?: string | null;
  validTo?: string | null;
  active?: boolean;
  version?: string;
}

export interface Salesperson {
  id: string;
  name: string;
  userId?: string;
  email?: string;
  defaultCommissionBp?: number;
  active: boolean;
}

export interface SalespersonBody {
  name: string;
  userId?: string;
  email?: string;
  defaultCommissionBp?: number;
  active: boolean;
}

export interface SalespersonPatch {
  name?: string;
  userId?: string | null;
  email?: string | null;
  defaultCommissionBp?: number | null;
  active?: boolean;
}

export interface CommissionRule {
  id: string;
  /** `null` = vale para todos os vendedores. */
  salespersonId: string | null;
  scope: CommissionRuleScope;
  categoryId?: string;
  itemId?: string;
  percentBp: number;
  base: CommissionBase;
  validFrom?: string;
  validTo?: string;
  active: boolean;
}

export interface CommissionRuleBody {
  salespersonId: string | null;
  scope: CommissionRuleScope;
  categoryId?: string;
  itemId?: string;
  percentBp: number;
  base: CommissionBase;
  validFrom?: string;
  validTo?: string;
  active: boolean;
}

export interface CommissionRulePatch {
  salespersonId?: string | null;
  scope?: CommissionRuleScope;
  categoryId?: string | null;
  itemId?: string | null;
  percentBp?: number;
  base?: CommissionBase;
  validFrom?: string | null;
  validTo?: string | null;
  active?: boolean;
}

export interface SalesSettings {
  maxDiscountBp: number;
  defaultValidityDays: number;
  defaultInstallments: number;
  defaultIntervalDays: number;
  quoteFooter?: string | null;
  priceTaxMode?: PriceTaxMode;
  commissionTaxBase?: CommissionTaxBase;
  nextNumbers: Record<DocumentSequenceKind, number>;
}

export interface SalesSettingsUpdate {
  maxDiscountBp?: number;
  defaultValidityDays?: number;
  defaultInstallments?: number;
  defaultIntervalDays?: number;
  quoteFooter?: string | null;
  priceTaxMode?: PriceTaxMode;
  commissionTaxBase?: CommissionTaxBase;
  nextNumbers?: Partial<Record<DocumentSequenceKind, number>>;
}

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) return (value as { data: T }).data;
  return value as T;
}

const path = (base: string, id: string) => `${base}/${encodeURIComponent(id)}`;

/* ------------------------------------------- tabelas de preço ---------------------------------- */

export async function listPriceLists(): Promise<PriceListSummary[]> {
  return unwrap<{ items: PriceListSummary[] }>(await api.get("/api/price-lists")).items;
}

export async function getPriceList(id: string): Promise<PriceList> {
  return unwrap<{ priceList: PriceList }>(await api.get(path("/api/price-lists", id))).priceList;
}

export async function createPriceList(body: PriceListBody, idempotencyKey: string): Promise<PriceList> {
  const response = await api.post("/api/price-lists", { ...body, idempotencyKey }, { idempotencyKey });
  return unwrap<{ priceList: PriceList }>(response).priceList;
}

/** O painel mostra a recusa no lugar certo (com o que vale agora): sem o segundo aviso, geral, no canto. */
const OWN_NOTICE = { skipGlobalErrorHandler: true } as const;

export async function updatePriceList(id: string, patch: PriceListPatch): Promise<PriceList> {
  return unwrap<{ priceList: PriceList }>(await api.patch(path("/api/price-lists", id), patch, OWN_NOTICE)).priceList;
}

export async function replacePriceListItems(id: string, items: PriceListItem[], version: string): Promise<PriceList> {
  return unwrap<{ priceList: PriceList }>(await api.put(`${path("/api/price-lists", id)}/items`, { items, version }, OWN_NOTICE)).priceList;
}

export async function deletePriceList(id: string): Promise<void> {
  await api.delete(path("/api/price-lists", id));
}

/* ------------------------------------------- vendedores ---------------------------------------- */

export async function listSalespeople(): Promise<Salesperson[]> {
  return unwrap<{ items: Salesperson[] }>(await api.get("/api/salespeople")).items;
}

export async function createSalesperson(body: SalespersonBody, idempotencyKey: string): Promise<Salesperson> {
  const response = await api.post("/api/salespeople", { ...body, idempotencyKey }, { idempotencyKey });
  return unwrap<{ salesperson: Salesperson }>(response).salesperson;
}

export async function updateSalesperson(id: string, patch: SalespersonPatch): Promise<Salesperson> {
  return unwrap<{ salesperson: Salesperson }>(await api.patch(path("/api/salespeople", id), patch)).salesperson;
}

export async function deleteSalesperson(id: string): Promise<void> {
  await api.delete(path("/api/salespeople", id));
}

/* ------------------------------------------- regras de comissão -------------------------------- */

export async function listCommissionRules(): Promise<CommissionRule[]> {
  return unwrap<{ items: CommissionRule[] }>(await api.get("/api/commission-rules")).items;
}

export async function createCommissionRule(body: CommissionRuleBody, idempotencyKey: string): Promise<CommissionRule> {
  const response = await api.post("/api/commission-rules", { ...body, idempotencyKey }, { idempotencyKey });
  return unwrap<{ rule: CommissionRule }>(response).rule;
}

export async function updateCommissionRule(id: string, patch: CommissionRulePatch): Promise<CommissionRule> {
  return unwrap<{ rule: CommissionRule }>(await api.patch(path("/api/commission-rules", id), patch)).rule;
}

export async function deleteCommissionRule(id: string): Promise<void> {
  await api.delete(path("/api/commission-rules", id));
}

/* ------------------------------------------- configurações ------------------------------------- */

export async function getSalesSettings(): Promise<SalesSettings> {
  return unwrap<{ settings: SalesSettings }>(await api.get("/api/sales/settings")).settings;
}

/** R27-C6: exemplo, trava e o que não muda, calculados no servidor. */
export async function getPriceTaxGuide(): Promise<PriceTaxGuide> {
  return unwrap<{ guide: PriceTaxGuide }>(await api.get("/api/sales/settings/price-tax")).guide;
}

export async function updateSalesSettings(body: SalesSettingsUpdate): Promise<SalesSettings> {
  return unwrap<{ settings: SalesSettings }>(await api.put("/api/sales/settings", body)).settings;
}

/* ------------------------------------------- regras puras -------------------------------------- */

/** Espaço comum no lugar do não separável do `Intl` (texto previsível para leitor de tela e testes). */
function plainSpaces(text: string): string {
  return text.replace(/[\u00a0\u202f]/gu, " ");
}

export function formatMoneyCents(cents: number): string {
  return plainSpaces(formatBRL(cents / 100));
}

/** "-10" | "5,25" — pontos-base no formato brasileiro, sem zeros à toa. */
export function bpToPercentText(bp: number): string {
  const sign = bp < 0 ? "-" : "";
  const abs = Math.abs(bp);
  const whole = Math.trunc(abs / 100);
  const fraction = abs % 100;
  const wholeText = whole.toLocaleString("pt-BR");
  if (fraction === 0) return `${sign}${wholeText}`;
  return `${sign}${wholeText},${String(fraction).padStart(2, "0").replace(/0$/u, "")}`;
}

export function formatPercent(bp: number): string {
  return `${bpToPercentText(bp)} %`;
}

function rangeMessage(range: { min: number; max: number }): string {
  return `Use de ${bpToPercentText(range.min)} % a ${bpToPercentText(range.max)} %.`;
}

/** Percentual digitado ("5,25", "-10") → pontos-base inteiros, dentro da faixa, ou a mensagem do problema. */
export function parsePercentToBp(text: string, range: { min: number; max: number }): { bp: number } | { error: string } {
  const raw = text.replace(/%/gu, "").replace(/\s/gu, "");
  if (!raw) return { error: "Digite o percentual." };
  const match = /^(-?)(\d{1,7})(?:[,.](\d+))?$/u.exec(raw);
  if (!match) return { error: "Digite um número (ex.: 5 ou 2,5)." };
  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > 2) return { error: "Use no máximo 2 casas decimais." };
  const magnitude = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  const bp = sign ? -magnitude : magnitude;
  if (bp < range.min || bp > range.max) return { error: rangeMessage(range) };
  return { bp: Object.is(bp, -0) ? 0 : bp };
}

/** Valor em reais digitado ("27,50", "1.234,5") → centavos inteiros, ou a mensagem do problema. */
export function parseMoneyToCents(text: string): { cents: number } | { error: string } {
  const raw = text.replace(/R\$/giu, "").replace(/\s/gu, "");
  if (!raw) return { error: "Digite o preço." };
  const match = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d+))?$/u.exec(raw) ?? /^(\d+)(?:\.(\d+))?$/u.exec(raw);
  if (!match) return { error: "Digite o preço em reais (ex.: 19,90)." };
  const [, whole, fraction = ""] = match;
  if (fraction.length > 2) return { error: "Use no máximo 2 casas decimais." };
  const cents = Number(whole.replace(/\./gu, "")) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > PRICING_LIMITS.maxPriceCents) return { error: "Preço acima do limite permitido." };
  return { cents };
}

/** Centavos → texto do campo ("25,00"). */
export function centsToInput(cents: number): string {
  const whole = Math.trunc(cents / 100);
  return `${whole},${String(cents % 100).padStart(2, "0")}`;
}

/** Valor de venda da prévia da comissão (R$ 1.000,00). */
export const COMMISSION_PREVIEW_SALE_CENTS = 100_000;

/**
 * "Numa venda de R$ 1.000,00 deste item, a comissão seria R$ 50,00." — mesmo arredondamento do
 * servidor para percentual em pontos-base (meio centavo para cima).
 */
export function commissionPreview(rule: { scope: CommissionRuleScope; percentBp: number; base: CommissionBase }): string {
  const cents = Math.floor((COMMISSION_PREVIEW_SALE_CENTS * rule.percentBp + 5_000) / 10_000);
  const where = rule.scope === "item" ? " deste item" : rule.scope === "categoria" ? " desta categoria" : "";
  const when = rule.base === "recebimento" ? ", paga à medida que o cliente pagar" : "";
  return `Numa venda de ${formatMoneyCents(COMMISSION_PREVIEW_SALE_CENTS)}${where}, a comissão seria ${formatMoneyCents(cents)}${when}.`;
}

/**
 * Próximos números digitados × os do servidor: só vão os que mudaram; menor que o atual não vai
 * (a numeração só avança — A3: `SEQUENCE_CANNOT_GO_BACK`).
 */
export function changedNextNumbers(
  current: Record<DocumentSequenceKind, number>,
  draft: Record<DocumentSequenceKind, string>,
): { changes: Partial<Record<DocumentSequenceKind, number>>; errors: Partial<Record<DocumentSequenceKind, string>> } {
  const changes: Partial<Record<DocumentSequenceKind, number>> = {};
  const errors: Partial<Record<DocumentSequenceKind, string>> = {};
  for (const kind of SEQUENCE_KINDS) {
    const text = draft[kind].trim();
    const value = /^\d+$/u.test(text) ? Number(text) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 1) {
      errors[kind] = "Digite um número inteiro maior que zero.";
    } else if (value < current[kind]) {
      errors[kind] = `A numeração só pode avançar. O próximo número já é ${current[kind]}.`;
    } else if (value !== current[kind]) {
      changes[kind] = value;
    }
  }
  return { changes, errors };
}

/* ------------------------------------------- erros --------------------------------------------- */

/** Campo da tela que recebe a mensagem de cada código da C3. */
const FIELD_BY_CODE: Record<string, string> = {
  PRICE_LIST_NAME_DUPLICATE: "name",
  PRICE_LIST_ITEM_DUPLICATE: "items",
  PRICE_LIST_TOO_MANY_ITEMS: "items",
  PRICING_ITEM_NOT_FOUND: "items",
  PRICING_VARIANT_NOT_FOUND: "items",
  PRICING_VALIDITY_INVALID: "validTo",
  SALESPERSON_USER_NOT_MEMBER: "userId",
  SALESPERSON_USER_DUPLICATE: "userId",
  COMMISSION_RULE_SALESPERSON_NOT_FOUND: "salespersonId",
  PRICING_CATEGORY_NOT_FOUND: "categoryId",
  SEQUENCE_CANNOT_GO_BACK: "nextNumbers",
};

const MESSAGE_BY_CODE: Record<string, string> = {
  SEQUENCE_CANNOT_GO_BACK: "A numeração só pode avançar. Atualize a página para ver o próximo número atual.",
};

const NOT_FOUND_CODES = new Set(["PRICE_LIST_NOT_FOUND", "SALESPERSON_NOT_FOUND", "COMMISSION_RULE_NOT_FOUND"]);

export interface PricingErrorInfo {
  serverCode: string | undefined;
  message: string;
  /** Campo da tela ligado ao erro, quando há. */
  field?: string;
  /** O registro sumiu (excluído, de outra empresa ou de outro vendedor): recarregar a lista. */
  notFound: boolean;
}

export function pricingErrorInfo(error: unknown): PricingErrorInfo {
  const apiError = ApiError.from(error);
  const serverCode = typeof apiError.details?.serverCode === "string" ? apiError.details.serverCode : undefined;
  const field = serverCode ? FIELD_BY_CODE[serverCode] : undefined;
  const message = (serverCode && MESSAGE_BY_CODE[serverCode])
    || (apiError.code === "forbidden" ? "O seu perfil de acesso não permite esta alteração. Peça a quem administra a empresa." : "")
    || (apiError.code === "network" || apiError.code === "timeout" ? "Sem conexão com o servidor. Confira a internet e tente de novo." : "")
    || apiError.message
    || "Não foi possível salvar. Tente de novo.";
  return {
    serverCode,
    message,
    ...(field ? { field } : {}),
    notFound: apiError.httpStatus === 404 || (serverCode !== undefined && NOT_FOUND_CODES.has(serverCode)),
  };
}
