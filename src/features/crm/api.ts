/**
 * F2-G10 — cliente da API do funil (CRM, F2-C7) e as regras puras do quadro.
 *
 * Dinheiro em centavos inteiros (`valueCents`), probabilidade da etapa em pontos-base
 * (`probabilityBp`, 6000 = 60 %), datas em `AAAA-MM-DD`. Quem decide o acesso é o servidor: o
 * vendedor "só os seus" recebe só as próprias oportunidades e 403 `ACCESS_OWN_ONLY` se tentar
 * mexer na de um colega. Todas as chamadas pulam o tratador global de erros: a tela mostra a
 * mensagem do servidor no lugar certo (campo, diálogo ou aviso).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

export type CrmStageKind = "aberta" | "ganha" | "perdida";
export type CrmOpportunityStatus = "aberta" | "ganha" | "perdida";

export interface CrmStage {
  id: string;
  pipelineId: string;
  name: string;
  position: number;
  probabilityBp: number;
  kind: CrmStageKind;
  createdAt: string;
  updatedAt: string;
}

export interface CrmPipeline {
  id: string;
  name: string;
  isDefault: boolean;
  position: number;
  /** Etapas ativas na ordem do quadro. */
  stages: CrmStage[];
  createdAt: string;
  updatedAt: string;
}

export interface CrmOpportunity {
  id: string;
  pipelineId: string;
  stageId: string;
  partyId?: string;
  contactName?: string;
  title: string;
  valueCents: number;
  expectedCloseDate?: string;
  salespersonId?: string;
  /** Dono ("só os seus"): o usuário do vendedor, senão quem criou. */
  ownerId: string;
  status: CrmOpportunityStatus;
  lostReason?: string;
  quoteId?: string;
  position: number;
  notes?: string;
  wonAt?: string;
  lostAt?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CrmHistoryEntry {
  id: string;
  opportunityId: string;
  fromStageId?: string;
  toStageId: string;
  fromStatus?: CrmOpportunityStatus;
  toStatus: CrmOpportunityStatus;
  reason?: string;
  createdAt: string;
  createdBy?: string;
}

export interface OpportunityBody {
  title: string;
  pipelineId?: string;
  stageId?: string;
  partyId?: string;
  contactName?: string;
  valueCents?: number;
  expectedCloseDate?: string;
  salespersonId?: string;
  notes?: string;
}

/** PATCH: campo ausente mantém; `null` limpa. */
export interface OpportunityPatch {
  title?: string;
  valueCents?: number;
  partyId?: string | null;
  contactName?: string | null;
  expectedCloseDate?: string | null;
  salespersonId?: string | null;
  notes?: string | null;
}

export interface QuoteItemBody {
  itemId: string;
  variantId?: string;
  quantity: string;
}

export interface QuoteBody {
  idempotencyKey: string;
  items: QuoteItemBody[];
}

/** Resumo do orçamento criado pelo funil (o documento inteiro vem da C4; a tela usa id e número). */
export interface CreatedQuote {
  id: string;
  number: number;
}

export interface QuoteResult {
  opportunity: CrmOpportunity;
  quote: CreatedQuote;
}

export interface NamedOption {
  id: string;
  name: string;
}

/** Limites do zod da C7 (a tela barra antes; o servidor continua decidindo). */
export const CRM_FORM_LIMITS = Object.freeze({
  maxName: 120,
  maxTitle: 200,
  maxNotes: 5000,
  maxReason: 1000,
  maxValueCents: 99_999_999_999_999,
  /** Máximo da página da C7: o quadro carrega até 500 cartões por funil. */
  pageSize: 500,
});

const QUIET = { skipGlobalErrorHandler: true } as const;

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/* ------------------------------------------ Funis ------------------------------------------ */

/** Lista os funis; o padrão (5 etapas de hoje) nasce na primeira leitura da empresa. */
export async function listPipelines(): Promise<CrmPipeline[]> {
  const data = unwrap<{ items?: CrmPipeline[] }>(await api.get("/api/crm/pipelines", QUIET));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function createPipeline(body: { name: string }): Promise<CrmPipeline> {
  return unwrap<CrmPipeline>(await api.post("/api/crm/pipelines", body, QUIET));
}

export async function updatePipeline(id: string, body: { name: string }): Promise<CrmPipeline> {
  return unwrap<CrmPipeline>(await api.patch(`/api/crm/pipelines/${enc(id)}`, body, QUIET));
}

export async function deletePipeline(id: string): Promise<void> {
  await api.delete(`/api/crm/pipelines/${enc(id)}`, QUIET);
}

/** Nova ordem: todas as etapas do funil, uma vez cada (senão 422 `CRM_STAGE_ORDER_MISMATCH`). */
export async function reorderStages(pipelineId: string, positions: string[]): Promise<CrmPipeline> {
  return unwrap<CrmPipeline>(await api.post(`/api/crm/pipelines/${enc(pipelineId)}/reorder-stages`, { positions }, QUIET));
}

/* ------------------------------------------ Etapas ----------------------------------------- */

export async function createStage(body: { pipelineId: string; name: string; kind: CrmStageKind; probabilityBp?: number; position?: number }): Promise<CrmStage> {
  return unwrap<CrmStage>(await api.post("/api/crm/stages", body, QUIET));
}

export async function updateStage(id: string, body: { name?: string; probabilityBp?: number }): Promise<CrmStage> {
  return unwrap<CrmStage>(await api.patch(`/api/crm/stages/${enc(id)}`, body, QUIET));
}

export async function deleteStage(id: string): Promise<void> {
  await api.delete(`/api/crm/stages/${enc(id)}`, QUIET);
}

/* -------------------------------------- Oportunidades -------------------------------------- */

export interface OpportunityFilters {
  pipelineId: string;
  q?: string;
  salespersonId?: string;
  status?: CrmOpportunityStatus;
}

export interface OpportunityPage {
  items: CrmOpportunity[];
  total: number;
}

export async function listOpportunities(filters: OpportunityFilters): Promise<OpportunityPage> {
  const query: Record<string, string | number> = { pipelineId: filters.pipelineId };
  if (filters.q && filters.q.trim()) query.q = filters.q.trim();
  if (filters.salespersonId) query.salespersonId = filters.salespersonId;
  if (filters.status) query.status = filters.status;
  query.pageSize = CRM_FORM_LIMITS.pageSize;
  const data = unwrap<{ items?: CrmOpportunity[]; total?: number }>(await api.get("/api/crm/opportunities", { query, ...QUIET }));
  const items = Array.isArray(data?.items) ? data.items : [];
  return { items, total: typeof data?.total === "number" ? data.total : items.length };
}

export async function getOpportunity(id: string): Promise<{ opportunity: CrmOpportunity; history: CrmHistoryEntry[] }> {
  const data = unwrap<{ opportunity: CrmOpportunity; history?: CrmHistoryEntry[] }>(await api.get(`/api/crm/opportunities/${enc(id)}`, QUIET));
  return { opportunity: data.opportunity, history: Array.isArray(data.history) ? data.history : [] };
}

export async function createOpportunity(body: OpportunityBody, idempotencyKey: string): Promise<CrmOpportunity> {
  return unwrap<CrmOpportunity>(await api.post("/api/crm/opportunities", { ...body, idempotencyKey }, { idempotencyKey, ...QUIET }));
}

export async function updateOpportunity(id: string, patch: OpportunityPatch): Promise<CrmOpportunity> {
  return unwrap<CrmOpportunity>(await api.patch(`/api/crm/opportunities/${enc(id)}`, patch, QUIET));
}

export async function deleteOpportunity(id: string): Promise<void> {
  await api.delete(`/api/crm/opportunities/${enc(id)}`, QUIET);
}

/** Move para a etapa; etapa de perda exige `lostReason` (422 `OPPORTUNITY_LOST_REASON_REQUIRED`). */
export async function moveOpportunity(id: string, body: { stageId: string; position?: number; lostReason?: string }): Promise<CrmOpportunity> {
  return unwrap<CrmOpportunity>(await api.post(`/api/crm/opportunities/${enc(id)}/move`, body, QUIET));
}

export async function winOpportunity(id: string): Promise<CrmOpportunity> {
  return unwrap<CrmOpportunity>(await api.post(`/api/crm/opportunities/${enc(id)}/win`, {}, QUIET));
}

export async function loseOpportunity(id: string, reason: string): Promise<CrmOpportunity> {
  return unwrap<CrmOpportunity>(await api.post(`/api/crm/opportunities/${enc(id)}/lose`, { reason: reason.trim() }, QUIET));
}

/**
 * Orçamento (origem `funil`) com o cliente e o vendedor da oportunidade. A C7 exige cliente
 * vinculado e ao menos um item; repetir devolve o mesmo orçamento (a chave é fixa por oportunidade
 * no servidor; a da tela evita a segunda gravação se a resposta se perder).
 */
export async function quoteOpportunity(id: string, body: QuoteBody): Promise<QuoteResult> {
  const data = unwrap<{ opportunity: CrmOpportunity; quote: CreatedQuote }>(
    await api.post(`/api/crm/opportunities/${enc(id)}/quote`, body, { idempotencyKey: body.idempotencyKey, ...QUIET }),
  );
  return { opportunity: data.opportunity, quote: { id: data.quote.id, number: data.quote.number } };
}

/* ------------------------------ Nomes de cliente e vendedor -------------------------------- */

/** Clientes para escolher na oportunidade (`/api/parties?role=customer`, F2-B3). */
export async function searchCustomers(q: string): Promise<NamedOption[]> {
  const data = unwrap<{ items?: Array<{ id: string; name: string; tradeName?: string }> }>(
    await api.get("/api/parties", { query: { role: "customer", q: q.trim(), active: "true", page: 1, pageSize: 10 }, ...QUIET }),
  );
  return (Array.isArray(data?.items) ? data.items : []).map((party) => ({ id: party.id, name: party.tradeName || party.name }));
}

/** Nome do cliente do cartão (a C7 devolve só o id). */
export async function getPartyName(id: string): Promise<string> {
  const party = unwrap<{ name?: string; tradeName?: string }>(await api.get(`/api/parties/${enc(id)}`, QUIET));
  return party?.tradeName || party?.name || "";
}

export async function listSalespeopleOptions(): Promise<NamedOption[]> {
  const data = unwrap<{ items?: Array<{ id: string; name: string; active?: boolean }> }>(await api.get("/api/salespeople", QUIET));
  return (Array.isArray(data?.items) ? data.items : []).map((person) => ({ id: person.id, name: person.name }));
}

/* ------------------------------------- Regras puras ---------------------------------------- */

export interface FunnelColumn {
  stage: CrmStage;
  items: CrmOpportunity[];
  totalCents: number;
  /** Valor × chance da etapa (meio centavo para cima, como o servidor arredonda pontos-base). */
  weightedCents: number;
}

export function weightedCents(totalCents: number, probabilityBp: number): number {
  return Math.floor((totalCents * probabilityBp + 5_000) / 10_000);
}

/** Colunas na ordem das etapas, cartões na ordem de `position`. */
export function groupByStage(pipeline: CrmPipeline, opportunities: readonly CrmOpportunity[]): FunnelColumn[] {
  const stages = [...pipeline.stages].sort((a, b) => a.position - b.position);
  return stages.map((stage) => {
    const items = opportunities
      .filter((item) => item.stageId === stage.id)
      .sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
    const totalCents = items.reduce((sum, item) => sum + item.valueCents, 0);
    return { stage, items, totalCents, weightedCents: weightedCents(totalCents, stage.probabilityBp) };
  });
}

/**
 * Posição otimista (antes da resposta): tira o cartão da etapa de origem, coloca na de destino no
 * índice pedido e renumera as duas etapas. O servidor faz o mesmo e a resposta substitui isto.
 */
export function placeOptimistically(opportunities: readonly CrmOpportunity[], id: string, stageId: string, position: number): CrmOpportunity[] {
  const moving = opportunities.find((item) => item.id === id);
  if (!moving) return [...opportunities];
  const sortByPosition = (a: CrmOpportunity, b: CrmOpportunity) => a.position - b.position;
  const source = opportunities.filter((item) => item.stageId === moving.stageId && item.id !== id).sort(sortByPosition);
  const target = opportunities.filter((item) => item.stageId === stageId && item.id !== id).sort(sortByPosition);
  const index = Math.max(0, Math.min(position, target.length));
  const order = [...target];
  order.splice(index, 0, { ...moving, stageId });
  const placed = new Map<string, CrmOpportunity>();
  source.forEach((item, at) => placed.set(item.id, { ...item, position: at }));
  order.forEach((item, at) => placed.set(item.id, { ...item, position: at }));
  return opportunities.map((item) => placed.get(item.id) ?? item);
}

/** "2,5" → "2.5" (string decimal da API, até 4 casas); zero, negativo ou texto → `null`. */
export function normalizeQuantity(text: string): string | null {
  const raw = text.trim().replace(",", ".");
  if (!/^\d{1,10}(\.\d{1,4})?$/u.test(raw)) return null;
  if (Number(raw) <= 0) return null;
  return raw.replace(/^0+(?=\d)/u, "");
}

/** "60 %". */
export function formatProbability(bp: number): string {
  const whole = Math.trunc(bp / 100);
  const fraction = bp % 100;
  return fraction === 0 ? `${whole} %` : `${whole},${String(fraction).padStart(2, "0").replace(/0$/u, "")} %`;
}

/* ------------------------------------------ Erros ------------------------------------------ */

const MESSAGE_BY_CODE: Record<string, string> = {
  ACCESS_OWN_ONLY: "Esta oportunidade é de outro vendedor. Você só pode mexer nas suas.",
  OPPORTUNITY_PARTY_REQUIRED: "Vincule um cliente à oportunidade antes de gerar o orçamento.",
  OPPORTUNITY_PARTY_NOT_FOUND: "Cliente não encontrado nesta empresa. Escolha um cliente da lista.",
  OPPORTUNITY_SALESPERSON_NOT_FOUND: "Vendedor não encontrado ou inativo nesta empresa. Escolha um vendedor da lista.",
  OPPORTUNITY_LOST_REASON_REQUIRED: "Informe o motivo da perda (ex.: preço, prazo, concorrente).",
  OPPORTUNITY_QUOTE_ITEMS_REQUIRED: "Inclua ao menos um produto ou serviço do catálogo para gerar o orçamento.",
  OPPORTUNITY_CLOSED: "Esta oportunidade já foi fechada (ganha ou perdida). Para reabrir, mova para uma etapa aberta.",
  OPPORTUNITY_QUOTE_UNAVAILABLE: "O orçamento vinculado a esta oportunidade não está disponível para você. Peça a quem é dono do orçamento.",
  OPPORTUNITY_NOT_FOUND: "Oportunidade não encontrada. O funil foi atualizado.",
  STAGE_NOT_EMPTY: "Esta etapa ainda tem oportunidades. Mova as oportunidades para outra etapa antes de excluir.",
  CRM_STAGE_KIND_REQUIRED: "O funil precisa de ao menos uma etapa aberta, uma de ganho e uma de perda. Crie outra etapa desse tipo antes de excluir esta.",
  CRM_STAGE_LIMIT: "O funil já tem o máximo de 30 etapas. Exclua uma etapa sem uso antes de criar outra.",
  CRM_NAME_DUPLICATE: "Já existe um funil com esse nome. Escolha outro nome.",
  CRM_PIPELINE_NOT_EMPTY: "Este funil ainda tem oportunidades. Mova ou exclua as oportunidades antes de excluir o funil.",
  CRM_PIPELINE_IS_DEFAULT: "O funil padrão não pode ser excluído. Renomeie ou ajuste as etapas dele.",
  CRM_STAGE_INVALID: "Etapa inexistente ou de outro funil. Atualize a tela e tente de novo.",
  CRM_STAGE_ORDER_MISMATCH: "As etapas mudaram enquanto você editava. Atualize a tela e tente de novo.",
};

const FIELD_BY_CODE: Record<string, string> = {
  OPPORTUNITY_PARTY_REQUIRED: "partyId",
  OPPORTUNITY_PARTY_NOT_FOUND: "partyId",
  OPPORTUNITY_SALESPERSON_NOT_FOUND: "salespersonId",
  OPPORTUNITY_LOST_REASON_REQUIRED: "reason",
  OPPORTUNITY_QUOTE_ITEMS_REQUIRED: "items",
};

export interface CrmErrorInfo {
  serverCode?: string;
  message: string;
  field?: string;
  notFound: boolean;
}

export function crmErrorInfo(error: unknown): CrmErrorInfo {
  const apiError = ApiError.from(error);
  const serverCode = typeof apiError.details?.serverCode === "string" ? apiError.details.serverCode : undefined;
  const field = serverCode ? FIELD_BY_CODE[serverCode] : undefined;
  const message = (serverCode && MESSAGE_BY_CODE[serverCode])
    || (apiError.code === "forbidden" ? "O seu perfil de acesso não permite esta ação. Peça a quem administra a empresa." : "")
    || (apiError.code === "network" || apiError.code === "timeout" ? "Sem conexão com o servidor. Confira a internet e tente de novo." : "")
    || apiError.message
    || "Não foi possível concluir. Tente de novo.";
  return { ...(serverCode ? { serverCode } : {}), message, ...(field ? { field } : {}), notFound: apiError.httpStatus === 404 };
}
