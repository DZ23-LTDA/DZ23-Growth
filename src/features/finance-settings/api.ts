/**
 * F3-I7 — Configurações do financeiro, consumindo a API da B4 (categorias, centros de custo, padrões), da E7
 * (régua de cobrança), da E8 (alçadas do pagamento em lote) e da C3 (relatório do financeiro antigo).
 *
 *   GET|POST|PATCH /api/finance/categories[/:id]  · POST /api/finance/categories/:id/deactivate
 *   GET|POST|PATCH /api/finance/cost-centers[/:id] · POST /api/finance/cost-centers/:id/deactivate
 *   GET|PATCH      /api/finance/settings
 *   GET            /api/finance/bank-accounts
 *   GET|PUT        /api/finance/dunning-policy
 *   GET|PUT        /api/finance/approval-policies
 *   GET|POST       /api/finance/period-lock[/preview|/close|/reopen] · GET|POST /api/finance/late-facts[/:id/resolve]
 *   GET            /api/finance/cancelled-returns · POST /api/finance/cancelled-returns/fix
 *   GET            /api/legacy-migration-report
 *
 * Quem decide o acesso e as regras é o servidor; a tela só esconde e confere antes. Dinheiro sempre em centavos
 * inteiros (`*Cents`), percentuais em pontos-base (`*Bp`).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { DreGroup } from "../../../backend/shared/src/finance";

export type { DreGroup };

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const enc = (value: string) => encodeURIComponent(value);

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

/** Mensagem do servidor (já em português, com a próxima ação) ou uma genérica. */
export function errorMessage(error: unknown, fallback = "Não foi possível concluir. Confira a internet e tente de novo."): string {
  if (error instanceof ApiError && error.message) return error.message;
  return fallback;
}

/** FIX-REV-E: 409 porque a régua ou as faixas mudaram desde que a tela as leu. */
export function isChangedMeanwhile(error: unknown): boolean {
  const code = error instanceof ApiError ? (error.details as { serverCode?: unknown } | undefined)?.serverCode : undefined;
  return code === "DUNNING_POLICY_CHANGED" || code === "APPROVAL_POLICY_CHANGED";
}

/* ------------------------------------------------------------------------------------------------
 * Categorias e centros de custo
 * ---------------------------------------------------------------------------------------------- */

export type CategoryKind = "receita" | "despesa";

export interface FinanceCategory {
  id: string;
  parentId: string | null;
  name: string;
  kind: CategoryKind;
  dreGroup: DreGroup;
  /** Categoria de sistema: o razão, a cobrança e as comissões a procuram por esta chave. */
  systemKey: string | null;
  active: boolean;
  position: number;
}

export interface CategoryBody {
  name?: string;
  parentId?: string | null;
  kind?: CategoryKind;
  dreGroup?: DreGroup;
  position?: number;
  active?: boolean;
}

export async function listCategories(): Promise<FinanceCategory[]> {
  const data = unwrap<{ items?: FinanceCategory[] }>(await api.get("/api/finance/categories", OPTIONS));
  return data?.items ?? [];
}

export async function createCategory(body: CategoryBody & { name: string; idempotencyKey: string }): Promise<FinanceCategory> {
  const { idempotencyKey, ...rest } = body;
  return unwrap<{ category: FinanceCategory }>(await api.post("/api/finance/categories", { idempotencyKey, ...rest }, { ...OPTIONS, idempotencyKey })).category;
}

export async function updateCategory(id: string, body: CategoryBody): Promise<FinanceCategory> {
  return unwrap<{ category: FinanceCategory }>(await api.patch(`/api/finance/categories/${enc(id)}`, body, OPTIONS)).category;
}

export async function deactivateCategory(id: string): Promise<FinanceCategory> {
  return unwrap<{ category: FinanceCategory }>(await api.post(`/api/finance/categories/${enc(id)}/deactivate`, {}, OPTIONS)).category;
}

export interface FinanceCostCenter {
  id: string;
  name: string;
  code: string | null;
  active: boolean;
}

export async function listCostCenters(): Promise<FinanceCostCenter[]> {
  const data = unwrap<{ items?: FinanceCostCenter[] }>(await api.get("/api/finance/cost-centers", OPTIONS));
  return data?.items ?? [];
}

export async function createCostCenter(body: { name: string; code: string | null; idempotencyKey: string }): Promise<FinanceCostCenter> {
  const { idempotencyKey, ...rest } = body;
  return unwrap<{ costCenter: FinanceCostCenter }>(await api.post("/api/finance/cost-centers", { idempotencyKey, ...rest }, { ...OPTIONS, idempotencyKey })).costCenter;
}

export async function updateCostCenter(id: string, body: { name?: string; code?: string | null }): Promise<FinanceCostCenter> {
  return unwrap<{ costCenter: FinanceCostCenter }>(await api.patch(`/api/finance/cost-centers/${enc(id)}`, body, OPTIONS)).costCenter;
}

export async function deactivateCostCenter(id: string): Promise<FinanceCostCenter> {
  return unwrap<{ costCenter: FinanceCostCenter }>(await api.post(`/api/finance/cost-centers/${enc(id)}/deactivate`, {}, OPTIONS)).costCenter;
}

export async function reactivateCostCenter(id: string): Promise<FinanceCostCenter> {
  return unwrap<{ costCenter: FinanceCostCenter }>(await api.patch(`/api/finance/cost-centers/${enc(id)}`, { active: true }, OPTIONS)).costCenter;
}

/* ------------------------------------------------------------------------------------------------
 * Padrões da empresa
 * ---------------------------------------------------------------------------------------------- */

export interface FinanceSettings {
  defaultFineBp: number;
  defaultInterestMonthlyBp: number;
  posCashAccountId: string | null;
  posCardAccountId: string | null;
  chargesAccountId: string | null;
  paymentBatchAccountId: string | null;
}

export type FinanceSettingsPatch = Partial<FinanceSettings>;

export async function getSettings(): Promise<FinanceSettings> {
  const data = unwrap<{ settings?: Partial<FinanceSettings> }>(await api.get("/api/finance/settings", OPTIONS));
  const s = data?.settings ?? {};
  return {
    defaultFineBp: s.defaultFineBp ?? 200,
    defaultInterestMonthlyBp: s.defaultInterestMonthlyBp ?? 100,
    posCashAccountId: s.posCashAccountId ?? null,
    posCardAccountId: s.posCardAccountId ?? null,
    chargesAccountId: s.chargesAccountId ?? null,
    paymentBatchAccountId: s.paymentBatchAccountId ?? null,
  };
}

export async function updateSettings(patch: FinanceSettingsPatch): Promise<void> {
  await api.patch("/api/finance/settings", patch, OPTIONS);
}

export interface BankAccountOption {
  id: string;
  name: string;
  kind: string;
  active: boolean;
}

export async function listBankAccountOptions(): Promise<BankAccountOption[]> {
  const data = unwrap<{ items?: BankAccountOption[] }>(await api.get("/api/finance/bank-accounts", OPTIONS));
  return data?.items ?? [];
}

/* ------------------------------------------------------------------------------------------------
 * Régua de cobrança
 * ---------------------------------------------------------------------------------------------- */

export const DUNNING_CHANNELS = ["email", "sms", "whatsapp"] as const;
export type DunningChannel = (typeof DUNNING_CHANNELS)[number];
export const DUNNING_TEMPLATE_KEYS = ["lembrete_antes", "vence_hoje", "atraso_leve", "atraso_medio", "atraso_final"] as const;
export type DunningTemplateKey = (typeof DUNNING_TEMPLATE_KEYS)[number];

export interface DunningStep {
  offsetDays: number;
  channels: DunningChannel[];
  templateKey: DunningTemplateKey;
  attachCharge: boolean;
}

export interface DunningPolicy {
  active: boolean;
  /** `HH:MM` no fuso da empresa. */
  quietStart: string;
  quietEnd: string;
  allowSunday: boolean;
  whatsappTemplateName: string | null;
  whatsappTemplateLanguage: string;
  steps: DunningStep[];
}

/** FIX-REV-E: `version` volta ao salvar; se a régua mudou desde esta leitura, o servidor recusa (409 DUNNING_POLICY_CHANGED). */
export type SavedDunningPolicy = DunningPolicy & { version?: string };

function toDunningPolicy(response: unknown): SavedDunningPolicy {
  const data = unwrap<{ policy: Partial<SavedDunningPolicy> & { steps?: DunningStep[] } }>(response);
  const p = data?.policy ?? {};
  return {
    ...(p.version ? { version: p.version } : {}),
    active: p.active ?? true,
    quietStart: p.quietStart ?? "08:00",
    quietEnd: p.quietEnd ?? "20:00",
    allowSunday: p.allowSunday ?? false,
    whatsappTemplateName: p.whatsappTemplateName ?? null,
    whatsappTemplateLanguage: p.whatsappTemplateLanguage ?? "pt_BR",
    steps: (p.steps ?? []).map((step) => ({
      offsetDays: step.offsetDays,
      channels: [...step.channels],
      templateKey: step.templateKey,
      attachCharge: step.attachCharge,
    })),
  };
}

export async function getDunningPolicy(): Promise<SavedDunningPolicy> {
  return toDunningPolicy(await api.get("/api/finance/dunning-policy", OPTIONS));
}

/** Devolve a régua gravada (com a versão nova). */
export async function putDunningPolicy(policy: SavedDunningPolicy): Promise<SavedDunningPolicy> {
  return toDunningPolicy(await api.put("/api/finance/dunning-policy", policy, OPTIONS));
}

/* ------------------------------------------------------------------------------------------------
 * Alçadas do pagamento em lote
 * ---------------------------------------------------------------------------------------------- */

export interface ApprovalPolicy {
  minCents: number;
  maxCents: number | null;
  requiredApprovals: number;
}

export interface ApprovalPolicies {
  policies: ApprovalPolicy[];
  /** `true` enquanto a empresa não gravou as suas faixas (vale o padrão do DZ23). */
  isDefault: boolean;
  /** FIX-REV-E: volta ao salvar; se as faixas mudaram desde esta leitura, o servidor recusa (409 APPROVAL_POLICY_CHANGED). */
  version?: string;
}

function toApprovalPolicies(response: unknown): ApprovalPolicies {
  const data = unwrap<{ policies?: ApprovalPolicy[]; isDefault?: boolean; version?: string }>(response);
  return {
    ...(data?.version ? { version: data.version } : {}),
    policies: (data?.policies ?? []).map((p) => ({ minCents: p.minCents, maxCents: p.maxCents ?? null, requiredApprovals: p.requiredApprovals })),
    isDefault: data?.isDefault ?? false,
  };
}

export async function getApprovalPolicies(): Promise<ApprovalPolicies> {
  return toApprovalPolicies(await api.get("/api/finance/approval-policies", OPTIONS));
}

/** Devolve as faixas gravadas (com a versão nova). */
export async function putApprovalPolicies(policies: ApprovalPolicy[], version?: string): Promise<ApprovalPolicies> {
  return toApprovalPolicies(await api.put("/api/finance/approval-policies", { policies, ...(version ? { version } : {}) }, OPTIONS));
}

/* ------------------------------------------------------------------------------------------------
 * Fechar o mês (R27 DIN-1)
 * ---------------------------------------------------------------------------------------------- */

export type PeriodAction = "fechar" | "reabrir";
/** Meses oferecidos pelo servidor: `month` = fim do mês; `closedThrough` = até onde fica fechado depois. */
export interface PeriodOption { month: string; closedThrough: string }
export interface PeriodEvent { id: string; action: PeriodAction; toThrough: string | null; reason: string | null; createdAt: string }
export interface PeriodState { closedThrough: string | null; closeOptions: PeriodOption[]; reopenOptions: PeriodOption[]; history: PeriodEvent[] }
export interface PeriodPreview {
  previewHash: string;
  summary: { entries: number; cashInCents: number; cashOutCents: number; openLateFacts: number; pendingStatementLines: number };
}
export interface LateFact {
  id: string;
  /** `credito_usado` e `estorno_pendente`: nota de devolução cancelada que o sistema não conseguiu desfazer por inteiro. */
  kind: "fato_atrasado" | "credito_usado" | "estorno_pendente";
  subjectKind: "titulo" | "baixa" | "transferencia" | "linha_extrato"; description: string | null; factDate: string; postedOn: string | null; amountCents: number;
  /** Quem cuida do título; `sistema:…` quando o fato veio sem pessoa. */
  ownerId: string;
}
/** `closedThrough` nulo: nenhum mês continua fechado. */
export interface PeriodChange { closedThrough: string | null; previewHash: string; idempotencyKey: string; reason?: string }

export async function getPeriodLock(): Promise<PeriodState> {
  return unwrap<PeriodState>(await api.get("/api/finance/period-lock", OPTIONS));
}
export async function previewPeriod(action: PeriodAction, closedThrough: string | null): Promise<PeriodPreview> {
  return unwrap<{ preview: PeriodPreview }>(await api.post("/api/finance/period-lock/preview", { action, closedThrough }, OPTIONS)).preview;
}
export async function changePeriod(action: PeriodAction, body: PeriodChange): Promise<void> {
  await api.post(action === "fechar" ? "/api/finance/period-lock/close" : "/api/finance/period-lock/reopen", body, OPTIONS);
}
export async function listLateFacts(page: number, pageSize: number): Promise<{ items: LateFact[]; total: number }> {
  return unwrap<{ items: LateFact[]; total: number }>(await api.get(`/api/finance/late-facts?status=aberta&page=${page}&pageSize=${pageSize}`, OPTIONS));
}
export async function resolveLateFact(id: string, note: string): Promise<void> {
  await api.post(`/api/finance/late-facts/${enc(id)}/resolve`, { note }, OPTIONS);
}
/** A prévia ficou velha: algo foi lançado (ou o fechamento mudou) desde que a tela a leu. */
export function isPeriodChanged(error: unknown): boolean {
  return error instanceof ApiError && (error.details as { serverCode?: unknown } | undefined)?.serverCode === "FINANCE_PERIOD_CHANGED";
}

/** Centavos por tipo de acerto das notas de devolução canceladas. */
export interface CancelledReturnTotals { reversedCents: number; cancelledCreditCents: number; usedCreditCents: number; blockedCents: number }
export interface CancelledReturn {
  fiscalDocumentId: string; number: string | null; series: string | null; documentCents: number; cancelledOn: string | null; totals: CancelledReturnTotals;
}
export interface CancelledReturnsPreview { items: CancelledReturn[]; totals: CancelledReturnTotals; more: boolean; previewHash: string }

export async function getCancelledReturns(): Promise<CancelledReturnsPreview> {
  return unwrap<CancelledReturnsPreview>(await api.get("/api/finance/cancelled-returns", OPTIONS));
}
export async function fixCancelledReturns(previewHash: string): Promise<{ notes: number; totals: CancelledReturnTotals }> {
  return unwrap<{ notes: number; totals: CancelledReturnTotals }>(await api.post("/api/finance/cancelled-returns/fix", { previewHash }, OPTIONS));
}

/** R27 (PEND-146): venda já confirmada cobrada sem o IPI e o ICMS-ST da nota. */
export interface UncollectedTax {
  saleId: string; number: number; issueDate: string; customerName: string;
  chargedCents: number; noteCents: number; differenceCents: number; receivedCents: number; noteIssued: boolean;
}
export interface UncollectedTaxesPreview { items: UncollectedTax[]; totals: { sales: number; differenceCents: number }; next: string | null; previewHash: string }
/** A página com o que cobrar e o `after` com que ela foi pedida (volta na cobrança). */
export type UncollectedTaxesPage = UncollectedTaxesPreview & { after: string | null };

/** O servidor confere 50 vendas por vez; página sem diferença segue para a próxima. */
export async function findUncollectedTaxes(from: string | null): Promise<UncollectedTaxesPage> {
  let after = from;
  for (;;) {
    const page = unwrap<UncollectedTaxesPreview>(await api.get(`/api/sales/uncollected-taxes${after ? `?after=${enc(after)}` : ""}`, OPTIONS));
    if (page.items.length > 0 || page.next === null) return { ...page, after };
    after = page.next;
  }
}
export async function chargeUncollectedTaxes(body: { previewHash: string; after: string | null; saleIds: string[]; dueDate: string }): Promise<{ sales: number; differenceCents: number }> {
  return unwrap<{ sales: number; differenceCents: number }>(await api.post("/api/sales/uncollected-taxes/charge", body, OPTIONS));
}

/* ------------------------------------------------------------------------------------------------
 * Relatório do financeiro antigo (C3)
 * ---------------------------------------------------------------------------------------------- */

export interface LegacyItem {
  resource: string;
  id: string;
  reason: string;
  label: string | null;
  /** Código do motivo, quando o servidor manda (F3-J2): 'aviso' = veio para o sistema novo, mas confira. */
  code?: string;
}

export interface LegacyReport {
  notMigratedCount: number;
  items: LegacyItem[];
  generatedAt: string | null;
}

export async function getLegacyReport(): Promise<LegacyReport> {
  const data = unwrap<Partial<LegacyReport>>(await api.get("/api/legacy-migration-report", { ...OPTIONS, retry: false }));
  const items = Array.isArray(data?.items) ? data.items : [];
  return {
    notMigratedCount: typeof data?.notMigratedCount === "number" ? data.notMigratedCount : items.length,
    items: items
      .filter((i): i is LegacyItem => Boolean(i) && typeof i.id === "string" && typeof i.resource === "string" && typeof i.reason === "string")
      .map((i) => ({
        resource: i.resource, id: i.id, reason: i.reason, label: typeof i.label === "string" && i.label.trim() ? i.label : null,
        ...(typeof i.code === "string" && i.code ? { code: i.code } : {}),
      })),
    generatedAt: typeof data?.generatedAt === "string" ? data.generatedAt : null,
  };
}
