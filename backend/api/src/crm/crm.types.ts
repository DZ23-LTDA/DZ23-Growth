/**
 * F2-C7: tipos do funil (CRM). Valor em centavos inteiros na API e no domínio (`numeric(14,2)` no
 * banco); probabilidade da etapa em pontos-base (1000 = 10 %).
 */
export const CRM_STAGE_KINDS = ['aberta', 'ganha', 'perdida'] as const;
export const CRM_OPPORTUNITY_STATUSES = ['aberta', 'ganha', 'perdida'] as const;

export type CrmStageKind = (typeof CRM_STAGE_KINDS)[number];
export type CrmOpportunityStatus = (typeof CRM_OPPORTUNITY_STATUSES)[number];
export type CrmScope = { tenantId: string; companyId: string };

/** As colunas do Kanban de hoje (`CrmKanbanPage`) viram as etapas do funil padrão. */
export const CRM_DEFAULT_STAGES: ReadonlyArray<{ name: string; kind: CrmStageKind; probabilityBp: number }> = Object.freeze([
  { name: 'Novo lead', kind: 'aberta', probabilityBp: 1000 },
  { name: 'Qualificado', kind: 'aberta', probabilityBp: 3000 },
  { name: 'Proposta', kind: 'aberta', probabilityBp: 6000 },
  { name: 'Fechado ganho', kind: 'ganha', probabilityBp: 10000 },
  { name: 'Perdido', kind: 'perdida', probabilityBp: 0 },
]);

export const CRM_DEFAULT_PIPELINE_NAME = 'Funil de vendas';
/** Etapa para onde a oportunidade vai quando o orçamento sai pelo funil. */
export const CRM_PROPOSAL_STAGE_NAME = 'Proposta';

export const CRM_LIMITS = Object.freeze({
  maxNameLength: 120,
  maxTitleLength: 200,
  maxTextLength: 5000,
  maxReasonLength: 1000,
  maxStagesPerPipeline: 30,
  maxPipelines: 50,
  /** `numeric(14,2)`: até 999.999.999.999,99. */
  maxValueCents: 99_999_999_999_999,
});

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
  /** Etapas ativas na ordem do Kanban. */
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
  /** Usuário do vendedor, senão quem criou ("só os seus"). */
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

export interface CrmStageHistoryEntry {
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

/* ------------------------------------------------------------------------------------------------
 * Gravação (repositório)
 * ---------------------------------------------------------------------------------------------- */

export interface NewCrmStage { id: string; pipelineId: string; name: string; position: number; probabilityBp: number; kind: CrmStageKind }
export interface NewCrmPipeline { id: string; name: string; isDefault: boolean; position: number; stages: NewCrmStage[] }

export interface NewCrmOpportunity {
  id: string;
  pipelineId: string;
  stageId: string;
  partyId?: string;
  contactName?: string;
  title: string;
  valueCents: number;
  expectedCloseDate?: string;
  salespersonId?: string;
  ownerId: string;
  status: CrmOpportunityStatus;
  lostReason?: string;
  position: number;
  notes?: string;
  wonAt?: string;
  lostAt?: string;
}

type Nullable<T> = { [K in keyof T]?: T[K] | null };

/** Campo ausente mantém; `null` limpa (só os opcionais). */
export type CrmOpportunityPatch =
  Partial<Pick<NewCrmOpportunity, 'pipelineId' | 'stageId' | 'title' | 'valueCents' | 'ownerId' | 'status' | 'position'>>
  & Nullable<Pick<NewCrmOpportunity, 'partyId' | 'contactName' | 'expectedCloseDate' | 'salespersonId' | 'lostReason' | 'notes' | 'wonAt' | 'lostAt'>>
  & { quoteId?: string; deleted?: true };

export interface NewCrmHistoryEntry {
  opportunityId: string;
  fromStageId?: string;
  toStageId: string;
  fromStatus?: CrmOpportunityStatus;
  toStatus: CrmOpportunityStatus;
  reason?: string;
}

export interface CrmOpportunityQuery {
  pipelineId?: string;
  stageId?: string;
  salespersonId?: string;
  status?: CrmOpportunityStatus;
  partyId?: string;
  /** Texto (título, contato, pessoa), sem acento. */
  search?: string;
  /** "Só os seus": só destes donos (lista vazia = nada). */
  ownerIds?: readonly string[];
  page?: number;
  pageSize?: number;
}

export interface CrmOpportunityPage { items: CrmOpportunity[]; total: number }

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export type CrmErrorCode =
  | 'CRM_INVALID'
  | 'CRM_PATCH_EMPTY'
  | 'CRM_PIPELINE_NOT_FOUND'
  | 'CRM_STAGE_NOT_FOUND'
  | 'CRM_STAGE_INVALID'
  | 'CRM_NAME_DUPLICATE'
  | 'CRM_ID_DUPLICATE'
  | 'CRM_PIPELINE_NOT_EMPTY'
  | 'CRM_PIPELINE_IS_DEFAULT'
  | 'CRM_PIPELINE_LIMIT'
  | 'CRM_STAGE_LIMIT'
  | 'CRM_STAGE_KIND_REQUIRED'
  | 'CRM_STAGE_ORDER_MISMATCH'
  | 'STAGE_NOT_EMPTY'
  | 'OPPORTUNITY_NOT_FOUND'
  | 'OPPORTUNITY_PARTY_NOT_FOUND'
  | 'OPPORTUNITY_PARTY_REQUIRED'
  | 'OPPORTUNITY_SALESPERSON_NOT_FOUND'
  | 'OPPORTUNITY_LOST_REASON_REQUIRED'
  | 'OPPORTUNITY_CLOSED'
  | 'OPPORTUNITY_QUOTE_ITEMS_REQUIRED'
  | 'OPPORTUNITY_QUOTE_UNAVAILABLE';

const CRM_ERRORS: Record<CrmErrorCode, { status: number; message: string }> = {
  CRM_INVALID: { status: 400, message: 'Dados do funil inválidos: confira nome, título, valor (em centavos, sem negativo), datas (AAAA-MM-DD) e o tamanho dos textos.' },
  CRM_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
  CRM_PIPELINE_NOT_FOUND: { status: 404, message: 'Funil não encontrado nesta empresa. Atualize a tela e tente de novo.' },
  CRM_STAGE_NOT_FOUND: { status: 404, message: 'Etapa não encontrada nesta empresa. Atualize a tela e tente de novo.' },
  CRM_STAGE_INVALID: { status: 422, message: 'Etapa inexistente ou de outro funil. Escolha uma etapa do funil da oportunidade.' },
  CRM_NAME_DUPLICATE: { status: 409, message: 'Já existe um funil com esse nome. Escolha outro nome.' },
  CRM_ID_DUPLICATE: { status: 409, message: 'Já existe um registro com esse identificador. Gere outro.' },
  CRM_PIPELINE_NOT_EMPTY: { status: 409, message: 'Este funil ainda tem oportunidades. Mova ou exclua as oportunidades antes de excluir o funil.' },
  CRM_PIPELINE_IS_DEFAULT: { status: 409, message: 'O funil padrão não pode ser excluído. Renomeie ou ajuste as etapas dele.' },
  CRM_PIPELINE_LIMIT: { status: 409, message: 'A empresa já tem o máximo de 50 funis. Exclua um funil sem uso antes de criar outro.' },
  CRM_STAGE_LIMIT: { status: 409, message: 'O funil já tem o máximo de 30 etapas. Exclua uma etapa sem uso antes de criar outra.' },
  CRM_STAGE_KIND_REQUIRED: { status: 409, message: 'O funil precisa de ao menos uma etapa aberta, uma de ganho e uma de perda. Crie outra etapa desse tipo antes de excluir esta.' },
  CRM_STAGE_ORDER_MISMATCH: { status: 422, message: 'A nova ordem precisa trazer todas as etapas do funil, uma vez cada. Atualize a tela e tente de novo.' },
  STAGE_NOT_EMPTY: { status: 409, message: 'Esta etapa ainda tem oportunidades. Mova as oportunidades para outra etapa antes de excluir.' },
  OPPORTUNITY_NOT_FOUND: { status: 404, message: 'Oportunidade não encontrada. Atualize o funil e tente de novo.' },
  OPPORTUNITY_PARTY_NOT_FOUND: { status: 422, message: 'Cliente não encontrado nesta empresa. Escolha um cliente da lista.' },
  OPPORTUNITY_PARTY_REQUIRED: { status: 422, message: 'Vincule um cliente à oportunidade antes de gerar o orçamento.' },
  OPPORTUNITY_SALESPERSON_NOT_FOUND: { status: 422, message: 'Vendedor não encontrado ou inativo nesta empresa. Escolha um vendedor da lista.' },
  OPPORTUNITY_LOST_REASON_REQUIRED: { status: 422, message: 'Informe o motivo da perda (ex.: preço, prazo, concorrente).' },
  OPPORTUNITY_CLOSED: { status: 409, message: 'Esta oportunidade já foi fechada (ganha ou perdida). Reabra movendo para uma etapa aberta.' },
  OPPORTUNITY_QUOTE_ITEMS_REQUIRED: { status: 422, message: 'Inclua ao menos um produto ou serviço do catálogo para gerar o orçamento.' },
  OPPORTUNITY_QUOTE_UNAVAILABLE: { status: 409, message: 'O orçamento vinculado a esta oportunidade não está disponível para você. Peça a quem é dono do orçamento.' },
};

/** `{ code, message }` (+ `details`) com status HTTP; o tratador de erros da API devolve como veio. */
export class CrmApiError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: CrmErrorCode, readonly details: Record<string, unknown> = {}) {
    super(CRM_ERRORS[code].message);
    this.name = 'CrmApiError';
    this.statusCode = CRM_ERRORS[code].status;
  }
}
