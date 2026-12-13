/**
 * F4-I6 — cliente das rotas que a aba "Reforma Tributária" usa. Só rotas e campos que o servidor entrega:
 *
 *   POST /api/fiscal/preview             prévia de impostos (nada é gravado); aqui, sempre como simulação
 *   GET  /api/fiscal/operation-rules     regras de operação vigentes (o simulador escolhe uma)
 *   GET  /api/fiscal/v2/received/suppliers  IBS/CBS das recebidas com XML, somado por fornecedor pelo servidor (informativo)
 *   GET  /api/fiscal/v2/documents        notas emitidas (pelo cliente da lista, `../api`)
 *
 * O navegador NUNCA calcula imposto, alíquota nem soma: dinheiro vem em centavos inteiros (`*Cents`), alíquota em partes
 * por milhão (`*Ppm`) e a tela só formata: IBS/CBS por nota emitida e o total do período vêm da lista (`../api`); a soma
 * por fornecedor vem do servidor, lida do XML recebido.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { fiscalErrorInfo, unwrap, type FiscalEnvironment } from "../api";

/** Impostos da Reforma que o quadro mostra (o regime atual não entra aqui). */
export const REFORM_TAX_KINDS = ["cbs", "ibs_uf", "ibs_mun", "is"] as const;
export type ReformTaxKind = (typeof REFORM_TAX_KINDS)[number];

export const REFORM_TAX_LABELS: Record<ReformTaxKind, string> = {
  cbs: "CBS",
  ibs_uf: "IBS (UF)",
  ibs_mun: "IBS (município)",
  is: "Imposto Seletivo",
};

export const isReformTaxKind = (value: string): value is ReformTaxKind => (REFORM_TAX_KINDS as readonly string[]).includes(value);

/** Qual é o item simulado: mercadoria (NF-e) ou serviço (NFS-e). */
export type ReformaItemKind = "produto" | "servico";
export const SIMULATED_MODEL: Record<ReformaItemKind, "nfe" | "nfse"> = { produto: "nfe", servico: "nfse" };

export interface ReformaOperationRule {
  id: string;
  version: number;
  name: string;
  documentType: string;
  purpose: string;
}

export type ReformaRecipientKind = "pj" | "pf" | "exterior";

export interface ReformaDraftItem {
  itemId: string;
  description: string;
  ncm: string | null;
  cest: string | null;
  origin: number | null;
  nbs: string | null;
  lc116: string | null;
  cclasstrib: string | null;
  indOp: string | null;
  /** Texto decimal de até 4 casas (ponto). */
  quantity: string;
  unitCents: number;
  discountCents: number;
  selectiveTaxTrigger: boolean;
}

export interface ReformaSimulationInput {
  establishmentId: string;
  type: "nfe" | "nfse";
  factDate: string;
  draft: {
    operationRuleId: string;
    recipient: { kind: ReformaRecipientKind; uf: string; cityIbge: string | null; icmsTaxpayer: "1" | "2" | "9"; finalConsumer: boolean };
    items: ReformaDraftItem[];
  };
}

export interface ReformaRuleSource {
  kind: string;
  /** `oficial` | `configurada_empresa` | `pendente_fonte` | `tabela_oficial` | `desconhecida`. */
  status: string;
  act: string;
  article: string | null;
  url: string | null;
  documentSha256: string | null;
  validatedBy: string | null;
  /** Frase pronta para a tela ("Lei Complementar nº 214/2025, art. 18"). */
  label: string;
}

export interface ReformaTaxLine {
  taxKind: string;
  cst: string | null;
  baseCents: number;
  ratePpm: number;
  amountCents: number;
  ruleId: string;
  ruleVersion: number;
  rule: string;
  /** Só destaque (período de transição): não é cobrança nesta nota. */
  informative: boolean;
  withheld: boolean;
  source: ReformaRuleSource;
}

export interface ReformaPreview {
  previewHash: string;
  establishmentId: string;
  model: string;
  purpose: string;
  factDate: string;
  knownAt: string;
  items: Array<{ itemId: string; cfop: string | null; taxes: ReformaTaxLine[]; warnings: string[] }>;
  result: { totals: Partial<Record<ReformTaxKind, { baseCents: number; amountCents: number }>> & { documentCents?: number } };
  rules: Array<{ id: string; version: number }>;
  warnings: string[];
}

export async function simulateReformTaxes(input: ReformaSimulationInput): Promise<ReformaPreview> {
  const body = { establishmentId: input.establishmentId, type: input.type, purpose: "normal", factDate: input.factDate, draft: input.draft };
  return unwrap<{ preview: ReformaPreview }>(await api.post("/api/fiscal/preview", body, { skipGlobalErrorHandler: true })).preview;
}

/**
 * F4-J2: o servidor exige a data (`on`, AAAA-MM-DD) e recusava a lista sem ela ("Request validation failed"), deixando o
 * simulador fechado. Vale a data de hoje em Brasília, como nas configurações fiscais; o cálculo usa a data do fato gerador.
 */
export async function listOperationRules(on: string): Promise<ReformaOperationRule[]> {
  const data = unwrap<{ items?: ReformaOperationRule[] }>(await api.get("/api/fiscal/operation-rules", { query: { on }, skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

/** Soma por fornecedor (CNPJ do emitente), só de recebidas autorizadas com XML guardado; IBS/CBS lidos do XML pelo servidor. */
export interface SupplierTotal {
  issuerCnpj: string;
  issuerName: string | null;
  documents: number;
  totalCents: number;
  ibsCents: number;
  cbsCents: number;
  /** Notas com XML que o servidor ainda não leu para o IBS/CBS (fora da soma). */
  unreadDocuments: number;
}

export interface SupplierTotals {
  items: SupplierTotal[];
  totals: Omit<SupplierTotal, "issuerCnpj" | "issuerName">;
  /** O ÚNICO ambiente somado (o servidor nunca mistura ambientes); `null`/ausente = sem recebida ou não informado. */
  environment?: FiscalEnvironment | null;
  /** Ambientes com recebida no período que ficaram fora da soma. */
  otherEnvironments?: FiscalEnvironment[];
  informative: boolean;
}

export interface SupplierTotalsParams {
  from?: string;
  to?: string;
}

const NO_TOTALS: SupplierTotals["totals"] = { documents: 0, totalCents: 0, ibsCents: 0, cbsCents: 0, unreadDocuments: 0 };

export async function listSupplierTotals(params: SupplierTotalsParams): Promise<SupplierTotals> {
  const query: Record<string, string> = {};
  if (params.from) query.from = params.from;
  if (params.to) query.to = params.to;
  const data = unwrap<Partial<SupplierTotals>>(await api.get("/api/fiscal/v2/received/suppliers", { query, skipGlobalErrorHandler: true }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    totals: { ...NO_TOTALS, ...(data?.totals ?? {}) },
    environment: data?.environment ?? null,
    otherEnvironments: Array.isArray(data?.otherEnvironments) ? data.otherEnvironments : [],
    informative: data?.informative !== false,
  };
}
/** O que falta para calcular, como o servidor lista em `details.gaps` (422 TAX_CALCULATION_GAPS). */
export interface ReformaGap {
  code: string;
  itemId: string | null;
  taxKind: string | null;
  message: string;
}

export interface ReformaErrorInfo {
  message: string;
  forbidden: boolean;
  gaps: ReformaGap[];
  /** Há regra sem ato oficial publicado (`TAX_RULE_PENDING_OFFICIAL_SOURCE`): o cálculo recusa. */
  pendingSource: boolean;
}

export const PENDING_SOURCE_GAP = "TAX_RULE_PENDING_OFFICIAL_SOURCE";

function parseGaps(raw: unknown): ReformaGap[] {
  if (!Array.isArray(raw)) return [];
  const gaps: ReformaGap[] = [];
  for (const entry of raw as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const gap = entry as Record<string, unknown>;
    if (typeof gap.message !== "string" || typeof gap.code !== "string") continue;
    gaps.push({
      code: gap.code,
      itemId: typeof gap.itemId === "string" ? gap.itemId : null,
      taxKind: typeof gap.taxKind === "string" ? gap.taxKind : null,
      message: gap.message,
    });
  }
  return gaps;
}

export function reformaErrorInfo(error: unknown): ReformaErrorInfo {
  const base = fiscalErrorInfo(error);
  const gaps = error instanceof ApiError ? parseGaps(error.details?.gaps) : [];
  return { ...base, gaps, pendingSource: gaps.some((gap) => gap.code === PENDING_SOURCE_GAP) };
}
