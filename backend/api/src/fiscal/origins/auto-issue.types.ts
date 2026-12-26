/**
 * F4-H2 (REQ-F4-051): emissão automática ao receber, ligada pelo dono — tipos, erros e regras puras.
 *
 * - Por ESTABELECIMENTO, desligada por padrão (sem linha = desligada). Ligar exige `fiscal_setup` aprovar, a prévia do
 *   escopo (texto mostrado ao dono + `previewHash`) e a confirmação. Cada ligação grava UMA autorização permanente
 *   (`fiscal_standing_approvals`, só-inserção); desligar ou mudar o escopo grava a revogação (também só-inserção).
 * - Escopo = gatilho (`ao_receber` | `ao_confirmar_venda`) + modelos (NF-e, NFS-e, NFS-e Nacional). A emissão só acontece com a
 *   autorização vigente (não revogada) cujo escopo é IGUAL ao da configuração; cada nota automática grava o id dela.
 * - Pendência "Nota não emitida automaticamente: <motivo>": lacuna, aviso do cálculo, recusa do emissor, autorização que não
 *   confere. Estorno do recebimento: pendência "avalie cancelar ou devolver" (nunca cancela sozinho).
 */

import { createHash } from 'node:crypto';

import { EVENT_WATERMARK_ALERT_MS } from '../../accounting-events/event-cursor.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';

import type { AccountingEventWatermark } from '../../accounting-events/event-cursor.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export const AUTO_ISSUE_TRIGGERS = ['ao_receber', 'ao_confirmar_venda'] as const;
export type AutoIssueTrigger = (typeof AUTO_ISSUE_TRIGGERS)[number];

/** Modelos que a venda e o ciclo do contrato emitem sozinhos (NFC-e fica no caixa, com a pessoa). */
export const AUTO_ISSUE_MODELS = ['nfe', 'nfse', 'nfse_nacional'] as const;
export type AutoIssueModel = (typeof AUTO_ISSUE_MODELS)[number];

export const AUTO_ISSUE_TRIGGER_LABELS: Readonly<Record<AutoIssueTrigger, string>> = Object.freeze({
  ao_receber: 'ao receber o pagamento (na primeira baixa de cada venda)',
  ao_confirmar_venda: 'ao confirmar a venda (quando a venda vira conta a receber)',
});

export const AUTO_ISSUE_MODEL_LABELS: Readonly<Record<AutoIssueModel, string>> = Object.freeze({
  nfe: 'NF-e (produtos)',
  nfse: 'NFS-e municipal (serviços)',
  nfse_nacional: 'NFS-e Nacional (serviços)',
});

/** Consumidor do cursor `accounting_event_cursors` (ADR-0003). */
export const AUTO_ISSUE_CONSUMER = 'fiscal';
/** Cursor próprio da conferência dos recebimentos sem nota (vai no máximo até o cursor `fiscal`; ver `auto-issue.review.ts`). */
export const AUTO_ISSUE_REVIEW_CONSUMER = 'fiscal-conferencia';
export type AutoIssueCursorConsumer = typeof AUTO_ISSUE_CONSUMER | typeof AUTO_ISSUE_REVIEW_CONSUMER;
/** Eventos conferidos por rodada e empresa (o resto fica para a próxima). */
export const AUTO_ISSUE_REVIEW_PAGE = 200;
export const AUTO_ISSUE_ACTOR = 'sistema:emissao-automatica';
/** Prefixo da chave de idempotência da nota automática: `auto:<id do evento>:<grupo>`. */
export const AUTO_ISSUE_KEY_PREFIX = 'auto:';
/**
 * Folga antes de ler um evento. FIX-O16 (M-3): NÃO é ela que impede pular evento (uma transação mais longa que a folga ainda
 * confirmaria um `seq` menor depois); quem impede é o limite seguro (`AutoIssueWatermark`). A folga só adia a leitura.
 */
export const AUTO_ISSUE_EVENT_GRACE_MS = 2 * 60_000;
export const AUTO_ISSUE_PAGE = 100;
/** FIX-O16 (M-3): rodadas seguidas com erro inesperado no MESMO evento antes de virar pendência e o cursor seguir. */
export const AUTO_ISSUE_MAX_ATTEMPTS = 3;
/** FIX-O16 (M-3): espera do limite seguro (transação aberta no banco) a partir da qual o log avisa a operação. */
export const AUTO_ISSUE_WATERMARK_ALERT_MS = EVENT_WATERMARK_ALERT_MS;

/**
 * FIX-O16 (M-3): retrato do banco para o limite seguro do cursor. FIX-O17: o mesmo de todo consumidor do log contábil
 * (`accounting-events/event-cursor.ts`).
 */
export type AutoIssueWatermark = AccountingEventWatermark;
export const AUTO_ISSUE_PENDING_PREFIX = 'Nota não emitida automaticamente: ';

export interface AutoIssueScope {
  trigger: AutoIssueTrigger;
  /** Ordenados e sem repetição. */
  models: AutoIssueModel[];
}

export interface AutoIssueSettingsRow {
  establishmentId: string;
  enabled: boolean;
  trigger: AutoIssueTrigger | null;
  models: AutoIssueModel[] | null;
  standingApprovalId: string | null;
  previewHash: string | null;
  enabledBy: string | null;
  enabledAt: string | null;
  rowVersion: number;
  updatedBy: string;
  updatedAt: string;
}

export interface StandingApprovalRow {
  id: string;
  establishmentId: string;
  trigger: AutoIssueTrigger;
  models: AutoIssueModel[];
  scopeSha256: string;
  shownText: string;
  previewHash: string;
  requestSha256: string;
  approvedBy: string;
  approvedAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: AutoIssueRevokeReason | null;
}

export const AUTO_ISSUE_REVOKE_REASONS = ['desligada', 'escopo_alterado'] as const;
export type AutoIssueRevokeReason = (typeof AUTO_ISSUE_REVOKE_REASONS)[number];

export const AUTO_ISSUE_PENDING_KINDS = ['nao_emitida', 'estorno_avaliar'] as const;
export type AutoIssuePendingKind = (typeof AUTO_ISSUE_PENDING_KINDS)[number];

export const AUTO_ISSUE_PENDING_STATUSES = ['aberta', 'resolvida'] as const;
export type AutoIssuePendingStatus = (typeof AUTO_ISSUE_PENDING_STATUSES)[number];

export interface AutoIssuePendingRow {
  id: string;
  establishmentId: string | null;
  eventId: string;
  eventSeq: string;
  dedupeKey: string;
  kind: AutoIssuePendingKind;
  reasonCode: string;
  message: string;
  originKind: 'venda' | 'contrato_ciclo' | null;
  originId: string | null;
  salesDocumentId: string | null;
  fiscalDocumentId: string | null;
  standingApprovalId: string | null;
  status: AutoIssuePendingStatus;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdBy: string;
  createdAt: string;
}

export type NewAutoIssuePending = Omit<AutoIssuePendingRow, 'status' | 'resolution' | 'resolvedBy' | 'resolvedAt' | 'createdAt'>;

/** Evento já passado pelo cursor `fiscal`, como a conferência o vê. */
export interface AutoIssueReviewEvent extends AutoIssueEvent {
  /** A baixa foi estornada, ou o evento já tem pendência: nada a conferir. */
  settled: boolean;
}

/** O mínimo do evento contábil que o consumidor usa (sem dado pessoal; só ids). */
export interface AutoIssueEvent {
  seq: string;
  id: string;
  type: 'finance.settlement.created' | 'finance.settlement.reversed' | 'finance.document.created';
  recordedAt: string;
  /** Título do financeiro (`refs.documentId`). */
  financeDocumentId: string | null;
}

export const AUTO_ISSUE_EVENT_TYPES = ['finance.settlement.created', 'finance.settlement.reversed', 'finance.document.created'] as const;

/** Eventos que pedem nota (o estorno não). */
export const AUTO_ISSUE_REVIEW_EVENT_TYPES = ['finance.settlement.created', 'finance.document.created'] as const;

export interface FinanceDocumentOrigin {
  origin: string;
  originRef: string | null;
}

/* ------------------------------------------------------------------------------------------------
 * Escopo, texto e hash (puros)
 * ---------------------------------------------------------------------------------------------- */

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Escopo normalizado; `null` = fora do formato. */
export function normalizeAutoIssueScope(raw: { trigger?: unknown; models?: unknown }): AutoIssueScope | null {
  if (typeof raw.trigger !== 'string' || !(AUTO_ISSUE_TRIGGERS as readonly string[]).includes(raw.trigger)) return null;
  if (!Array.isArray(raw.models) || raw.models.length === 0 || raw.models.length > AUTO_ISSUE_MODELS.length) return null;
  if (raw.models.some((model) => typeof model !== 'string' || !(AUTO_ISSUE_MODELS as readonly string[]).includes(model))) return null;
  const models = AUTO_ISSUE_MODELS.filter((model) => (raw.models as string[]).includes(model));
  if (models.length !== raw.models.length) return null;
  // NFS-e municipal e Nacional são o MESMO grupo de itens: escolher as duas deixaria a emissão sem saber qual usar.
  if (models.includes('nfse') && models.includes('nfse_nacional')) return null;
  return { trigger: raw.trigger as AutoIssueTrigger, models: [...models] };
}

export function autoIssueScopeSha256(scope: AutoIssueScope): string {
  return sha256(canonicalJson({ v: 1, trigger: scope.trigger, models: [...scope.models].sort() }));
}

export function sameAutoIssueScope(a: AutoIssueScope, b: AutoIssueScope): boolean {
  return autoIssueScopeSha256(a) === autoIssueScopeSha256(b);
}

/** O texto que o dono lê antes de confirmar (a tela mostra como veio). */
export function autoIssueShownText(scope: AutoIssueScope, establishment: { name: string; cnpj: string }): string[] {
  const models = scope.models.map((model) => AUTO_ISSUE_MODEL_LABELS[model]).join(', ');
  return [
    `A partir desta confirmação, o DZ23 emite sozinho, sem pedir confirmação nota a nota, as notas de ${models} do estabelecimento `
      + `${establishment.name} (CNPJ ${establishment.cnpj}).`,
    `Quando: ${AUTO_ISSUE_TRIGGER_LABELS[scope.trigger]}. Vale só para vendas e recebimentos registrados depois desta confirmação; nada do histórico é emitido.`,
    'Cada nota sai com o mesmo cálculo da prévia manual, no ambiente que estiver ligado para o estabelecimento, e guarda o registro desta autorização.',
    'Se faltar dado (cliente, produto, regra de operação), se o cálculo usar regra da empresa ainda não validada pelo contador ou se o emissor '
      + 'recusar, a nota NÃO sai: vira a pendência "Nota não emitida automaticamente" com o motivo, para você emitir à mão. Os avisos gerais do '
      + 'cálculo ficam registrados no cálculo de cada nota.',
    'Recebimento estornado não cancela nota: vira pendência para você avaliar cancelar ou devolver.',
    'Mudar os modelos ou o momento da emissão pede nova confirmação. Desligar vale na hora.',
  ];
}

/** `previewHash` da prévia de ligar: estabelecimento + escopo + o texto exato mostrado. */
export function autoIssuePreviewHash(establishmentId: string, scope: AutoIssueScope, text: readonly string[]): string {
  return sha256(canonicalJson({ v: 1, establishmentId: establishmentId.toLowerCase(), trigger: scope.trigger, models: [...scope.models].sort(), text: [...text] }));
}

export function autoIssueKey(eventId: string, group: 'produto' | 'servico'): string {
  return `${AUTO_ISSUE_KEY_PREFIX}${eventId.toLowerCase()}:${group}`;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  AUTO_ISSUE_SCOPE_INVALID: {
    status: 400,
    message: 'Escopo inválido: escolha o momento (ao receber ou ao confirmar a venda) e ao menos um modelo (NF-e, NFS-e municipal ou NFS-e Nacional; '
      + 'só um dos dois tipos de NFS-e).',
  },
  AUTO_ISSUE_CONFIRMATION_REQUIRED: {
    status: 422,
    message: 'Ligar a emissão automática exige a sua confirmação expressa depois de ler a prévia. Leia o texto e confirme.',
  },
  FISCAL_PREVIEW_STALE: {
    status: 409,
    message: 'O que você confirmou não é mais o que está na prévia (o escopo ou o estabelecimento mudou). Abra a prévia de novo e confirme.',
  },
  FISCAL_ESTABLISHMENT_NOT_FOUND: {
    status: 404,
    message: 'Estabelecimento não encontrado nesta empresa. Confira a lista em Configurações fiscais.',
  },
  FISCAL_ESTABLISHMENT_INACTIVE: {
    status: 409,
    message: 'Este estabelecimento está desativado. Reative-o em Configurações fiscais antes de ligar a emissão automática.',
  },
  AUTO_ISSUE_HEAD_OFFICE_ONLY: {
    status: 409,
    message: 'Por enquanto a emissão automática só pode ser ligada na matriz: a venda ainda não registra o estabelecimento que vende, então a nota '
      + 'automática sai sempre pela matriz. Ligue a emissão automática na matriz (Configurações fiscais) ou emita as notas desta filial à mão.',
  },
  FISCAL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave já foi usada com outro pedido. Atualize a tela e confirme de novo (uma chave nova é gerada).',
  },
  AUTO_ISSUE_CONCURRENT_UPDATE: {
    status: 409,
    message: 'A configuração mudou enquanto você confirmava. Atualize a tela e confirme de novo.',
  },
  AUTO_ISSUE_PENDING_NOT_FOUND: {
    status: 404,
    message: 'Pendência não encontrada nesta empresa. Atualize a lista.',
  },
  AUTO_ISSUE_PENDING_ALREADY_RESOLVED: {
    status: 409,
    message: 'Esta pendência já foi resolvida. Atualize a lista.',
  },
} as const;

export type AutoIssueErrorCode = keyof typeof ERRORS;
export const AUTO_ISSUE_ERROR_CODES = Object.keys(ERRORS) as AutoIssueErrorCode[];
export const autoIssueErrorStatus = (code: AutoIssueErrorCode): number => ERRORS[code].status;

export class AutoIssueError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: AutoIssueErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code].message);
    this.name = 'AutoIssueError';
    this.statusCode = ERRORS[code].status;
  }
}

export type AutoIssueAuditEvent = {
  action: string;
  resource: 'fiscal_auto_issue_settings' | 'fiscal_auto_issue_pendings';
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
};

/** Trilha na MESMA transação (o plugin liga a requisição; o worker, a trilha do sistema). */
export type AutoIssueAudit = (scope: FiscalScope, event: AutoIssueAuditEvent, tx: unknown) => Promise<void>;
