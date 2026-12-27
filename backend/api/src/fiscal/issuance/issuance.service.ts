/**
 * F4-D4: emissão do documento fiscal v2 a partir da operação de origem (REQ-F4-001…005, 030, 031, 032; adendo DEC-69:
 * REQ-F4-102/103). Regras que não dependem de HTTP; quem pode o quê é decidido na rota (`plugins/fiscal-documents.ts`).
 *
 * Fluxo de `issue` (Plano D4):
 *   Preparo (FIX-O17, M-1: fora da transação da emissão; cada passo pega a conexão dele e a devolve): chave de
 *      idempotência (mesma chave + mesmo pedido = a mesma nota, sem gastar cota; outro pedido = 409) → lê a origem no
 *      servidor → "só os seus" → nota viva da origem? 409 com o id → compõe (perfil, regras, cálculo e corpo do provedor:
 *      C3/C4) → confere o `previewHash` (senão 409 FISCAL_PREVIEW_STALE) → escolhe o provedor (D5, com a guarda do
 *      certificado) → confere e gasta a cota.
 *   T1 (transação da empresa, só com a conexão dela): confere de novo a chave, a origem (igual à do preparo, senão 409
 *      FISCAL_PREVIEW_STALE), "só os seus", a nota viva e a última tentativa → grava o snapshot do cálculo (C1) → reserva a
 *      nota `enviando` com referência determinística por tentativa → trilha `fiscal.issue.reserve`. Falhou ou outro pedido
 *      com a mesma chave reservou primeiro → a cota do preparo volta.
 *   Fora de transação: chama o provedor (nunca segura conexão de banco durante a rede).
 *   T2: estado pelo resultado, com a prova do modelo conferida DE NOVO aqui (o banco confere uma terceira vez) →
 *      evento `emissao` → `fiscal_audit_events` → trilha `fiscal.issue.result`. "Não saiu" → `erro_envio` e a cota volta;
 *      "pode ter saído" (timeout, conexão caída, erro inesperado) → `situacao_incerta`, reconsulta antes de qualquer
 *      reenvio (o worker reconsulta; reenviar é tentativa nova, só depois de rejeição).
 *
 * Tentativa nova (`retryAfterRejection`): só da ÚLTIMA tentativa, e só se ela foi rejeitada, denegada ou não saiu.
 * Documento novo com `attempt + 1`, referência nova e `substitui_referencia` = a anterior (enviado ao provedor em
 * `replacesReference`, ONB-021, PEND-51).
 * K4I: se a última não saiu, o preparo pergunta ao emissor. Ele nunca a teve → a MESMA nota vai de novo, com a mesma referência e os dados atuais;
 * tem e recusou → tentativa nova; tem de outro jeito → nada é enviado e a nota volta à incerteza; não respondeu → nada é enviado. O emissor só aceita
 * substituir o que tem: `substitui_referencia` é a tentativa anterior mais próxima que ele conhece (`replacesReference` da nota é o histórico daqui).
 *
 * Reconsulta (`refresh`, worker): só consulta, nunca reenvia; transição pela máquina de estados (causa `consulta`; o
 * "documento não encontrado" inequívoco do emissor usa `consulta_nao_localizada`, A-02: a nota vira `erro_envio`, a cota
 * volta e a origem pode fazer a tentativa nova).
 * Relógio injetado (`clock`); nenhum `new Date()` solto.
 *
 * F4-E1: a reconsulta de nota em `cancelamento_pendente` só grava `cancelada` com a prova do EVENTO de cancelamento do
 * modelo (`events/cancellation-proof.ts`), com `cancelledAt` = registro do evento, evento `cancelamento` na linha do
 * tempo e os efeitos da porta `cancellation` (H4) na mesma transação. Depois de gravar `autorizada` ou `cancelada`, o
 * gancho `archive` (G1) guarda os arquivos, fora da transação. O pedido de cancelamento é de `events/cancellation.service.ts`.
 */

import { isDeepStrictEqual } from 'node:util';

import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { currentRecordGuard, withoutAuditOrigin } from '../../audit-trail/audit-origin.js';
import {
  FISCAL_MODEL_INFO,
  accessKeyMatchesModel,
  hasEngine,
  isFiscalDocumentModel,
  isNfseNacionalKeyShape,
} from '../../../../shared/src/fiscal-document-models.js';
import { cancellationProofFromOutcome } from '../events/cancellation-proof.js';
import { contingencyTransitionEvent, keepsProviderRequest, sameReferenceResendMessage, sameReferenceResendReason } from '../events/contingency.js';
import { capabilityErrorCode } from '../providers/capability-error-code.js';
import { isOpenNotasV2Error } from '../providers/open-notas/v2/errors-v2.js';
import { ProviderError, cancellationEventKey, isDocumentKind, isProviderError, mayHaveReachedProvider } from '../providers/index.js';
import { authorityFor, isLegallyValid } from '../providers/status-mapping.js';
import { AUTO_ISSUE_KEY_PREFIX } from '../origins/auto-issue.types.js';
import { FiscalIssuanceError } from './fiscal-document.types.js';
import { manualFiscalOriginReader } from './manual-origin.js';
import {
  ORIGIN_ID_PATTERN,
  PREVIEW_HASH_PATTERN,
  UUID_PATTERN,
  fiscalDocumentId,
  fiscalReference,
  fiscalRequestHash,
  idempotencyKeyHash,
  purposeForOrigin,
} from './reference.js';
import {
  PROVIDER_STATUS_FOUND_LATER,
  PROVIDER_STATUS_NOT_FOUND,
  PROVIDER_STATUS_OTHER_CONTENT,
  RECHECK_ALERT_AFTER_MS,
  RECHECK_STUCK_RESERVATION_MS,
  canTransition,
  isPendingFiscalStatus,
  isProviderNotFound,
  isProviderNotSent,
  isLiveFiscalStatus,
  isRetryableFiscalStatus,
  isSendInFlight,
  nextRecheckDelayMs,
} from './state-machine.js';

import type { FiscalDocumentRepository, FiscalIssuanceBackend } from './fiscal-document.repository.js';
import type {
  CanonicalFiscalStatus,
  FiscalActorContext,
  FiscalArchiveAfterTransitionPort,
  FiscalAuditEventInput,
  FiscalCancellationEffectsPort,
  FiscalCalculationSink,
  FiscalComposePreflight,
  FiscalDocumentComposer,
  FiscalDocumentComposition,
  FiscalDocumentContent,
  FiscalDocumentEvent,
  FiscalDocumentEventResult,
  FiscalDocumentList,
  FiscalDocumentListQuery,
  FiscalDocumentOutcomePatch,
  FiscalDocumentRow,
  FiscalDocumentType,
  FiscalDocumentV2,
  FiscalIssueQuotaPort,
  FiscalOriginReader,
  FiscalOriginSnapshot,
  FiscalProviderResolver,
  FiscalReturnEffectsPort,
  FiscalScope,
  ResolvedFiscalProvider,
} from './fiscal-document.types.js';
import type { CancellationEventProof } from '../events/cancellation-proof.js';
import type { ProviderRequestVault } from './provider-request-vault.js';
import type { FiscalOriginRef, ManualFiscalDraft } from './manual-origin.js';
import type { DocumentKind, FiscalProviderId, ProviderEventOutcome, ProviderOutcome } from '../providers/index.js';
import type { FiscalAccountingPort } from '../../accounting-events/fiscal-accounting.recorder.js';

export interface FiscalIssuanceLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface FiscalIssuanceServiceDeps<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  /** Padrão: só a origem manual (H1 liga venda, contrato e PDV). */
  origins?: FiscalOriginReader;
  composer: FiscalDocumentComposer;
  calculations: FiscalCalculationSink;
  providers: FiscalProviderResolver;
  quota?: FiscalIssueQuotaPort;
  clock: { now(): Date };
  logger?: FiscalIssuanceLogger;
  /**
   * F4-E1 + G1: gancho "depois da transição, arquivar" — chamado FORA da transação, depois de gravar `autorizada` (envio
   * ou reconsulta) e `cancelada` (reconsulta). Falha do arquivo nunca desfaz a nota (a rotina `arquivo-fiscal-pendente`
   * tenta de novo).
   */
  archive?: FiscalArchiveAfterTransitionPort;
  /** F4-E1 / ADR-0006 §2.4: efeitos do cancelamento homologado (H4 liga a reversão das retenções), na MESMA transação. */
  cancellation?: FiscalCancellationEffectsPort;
  /** F4-E4 / ADR-0006 §2.4: efeito da nota de devolução que entra em `autorizada` (H4 liga o financeiro), na MESMA transação. */
  returnEffects?: FiscalReturnEffectsPort;
  /**
   * F4-E5: cofre do corpo da 1ª transmissão (cifrado; só o reenvio com a mesma referência abre). Sem cofre, nada é guardado e a nota que não chegou
   * vai de novo com o corpo montado na hora.
   */
  requestVault?: ProviderRequestVault;
  /** F4-H3: AccountingEvent da nota autorizada (devolução inclusive) e cancelada, na MESMA transação da transição. */
  accounting?: FiscalAccountingPort;
}

export interface FiscalIssueInput {
  origin: FiscalOriginRef;
  type: FiscalDocumentType;
  establishmentId: string;
  previewHash: string;
  idempotencyKey: string;
  /** Emissão automática (H2): id da autorização permanente do dono. Nunca vem do corpo da rota manual. */
  standingApprovalId?: string;
}

export interface FiscalRetryInput {
  previewHash: string;
  idempotencyKey: string;
  /** Origem manual: os dados de novo (a operação manual não fica guardada fora da nota). */
  manual?: ManualFiscalDraft;
}

export type FiscalIssueResult = { document: FiscalDocumentV2; replayed: boolean };

/** O pedido de emissão (nova, tentativa nova ou reenvio), já validado. */
type IssuePlan = {
  origin: FiscalOriginRef; type: FiscalDocumentType; establishmentId: string; previewHash: string; keyHash: string; requestHash: string;
  standingApprovalId: string | null; retryOf: FiscalDocumentRow | null;
};
type ResendReason = NonNullable<ReturnType<typeof sameReferenceResendReason>>;
/** F4-E5: o reenvio com a mesma referência, com o emissor que emitiu e o corpo guardado (decididos no preparo). */
type ResendPlan = { reason: ResendReason; resolved: ResolvedFiscalProvider; document: Readonly<Record<string, unknown>>; /** K4I: vai com o conteúdo atual, e não com o guardado. */ refill?: true };
type ReservedIssue = {
  row: FiscalDocumentRow; resolved: ResolvedFiscalProvider; document: Readonly<Record<string, unknown>>;
  /** K4I: o conteúdo que a nota tinha antes do reenvio, se ele mudou. */
  previous?: FiscalDocumentContent;
};
/** FIX-O17 (M-1): o que o preparo leu e decidiu fora da transação; `route` = o emissor da tentativa nova (sem reenvio). */
type PreparedIssue = {
  origin: FiscalOriginSnapshot; latest: FiscalDocumentRow | null; knownAt: Date; composition: FiscalDocumentComposition;
  resend: ResendPlan | null; route: ResolvedFiscalProvider | null;
  /** K4I: a tentativa anterior mais próxima que o emissor conhece. */
  replaces: string | null;
};
export type FiscalRecheckReport = { processed: number; failed: number; alerted: number };
export type FiscalSystemAudit = (scope: FiscalScope, event: FiscalAuditEventInput, tx: unknown) => Promise<void>;

const SYSTEM_ACTOR = 'sistema:reconsulta-fiscal';
const MAX_PROVIDER_STATUS = 100;
/**
 * K4H: entre reservar a nota e mandar. Depois de `RECHECK_STUCK_RESERVATION_MS` (5 min) a consulta pode liberar outra tentativa; o envio que ficou parado
 * tem de desistir bem antes, já contando os 15 s que o emissor tem para responder. Vale também para a tela.
 */
export const SEND_WITHIN_MS = 2 * 60_000;
/**
 * K4H: modelos em que falta a prova de que o emissor reconhece a referência repetida (a documentação da Focus só diz "referência única"). Uma IA não os
 * emite por ele. Pelo Open Notas, o emissor principal, a referência tem índice único em todos os modelos.
 */
export const UNPROVEN_REPEAT: Readonly<Partial<Record<FiscalProviderId, readonly DocumentKind[]>>> = { focus_nfe: ['dce', 'nfcom', 'nfgas'] };
function assertRepeatable(providerId: FiscalProviderId, type: DocumentKind): void {
  if (currentRecordGuard() && UNPROVEN_REPEAT[providerId]?.includes(type)) throw new FiscalIssuanceError('FISCAL_SCREEN_ONLY');
}
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_MESSAGE = 500;
const PROTOCOL = /^[0-9A-Za-z./-]{1,60}$/u;
const KEY44 = /^[0-9]{6}[A-Z0-9]{12}[0-9]{26}$/u;
/**
 * FIX-CODEX-O6 (C9): a devolução da cota em curso fica reservada por este tempo (outra rodada não a toma junto); a falha do
 * billing espera 5 min, dobrando até 6 h. Uma queda entre o billing devolver e a obrigação ser marcada repete a devolução
 * depois do prazo (o billing não tem chave de devolução): perder a devolução é o que nunca acontece.
 */
const QUOTA_REFUND_LEASE_MS = 10 * 60_000;
const QUOTA_REFUND_RETRY_BASE_MS = 5 * 60_000;
const QUOTA_REFUND_RETRY_MAX_MS = 6 * 60 * 60_000;
const AUTHORIZED_FAMILY: readonly CanonicalFiscalStatus[] = ['autorizada', 'cancelamento_pendente', 'cancelada'];
const REJECTION_FAMILY: readonly CanonicalFiscalStatus[] = ['rejeitada', 'denegada', 'erro_envio'];

/* ------------------------------------------------------------------------------------------------
 * Prova por modelo (catálogo da D1b) e normalização do resultado do provedor
 * ---------------------------------------------------------------------------------------------- */

type Proof = Pick<FiscalDocumentOutcomePatch, 'accessKey' | 'number' | 'series' | 'verificationCode' | 'protocol' | 'authorizedAt' | 'processedAt'
  | 'authorityStatusCode' | 'authorityEnvironment'>;

const EMPTY_PROOF: Proof = {
  accessKey: null, number: null, series: null, verificationCode: null, protocol: null, authorizedAt: null, processedAt: null,
  authorityStatusCode: null, authorityEnvironment: null,
};

function cleanText(value: unknown, max: number, pattern?: RegExp): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > max || (pattern && !pattern.test(trimmed))) return null;
  return trimmed;
}

function isoInstant(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * cStat, tpAmb e dhProc: bloco `prova` do `open_notas_br` v2; `status_sefaz`/`protocolo_nota_fiscal.ambiente` da Focus.
 * Data de processamento: `outcome.processedAt` (Focus, NFS-e Nacional) ou `prova.dhProc` (v2).
 */
export function proofFrom(outcome: ProviderOutcome): Proof {
  const raw = record(outcome.raw) ?? {};
  const prova = record(raw.prova) ?? {};
  const protocolBlock = record(raw.protocolo_nota_fiscal) ?? {};
  const cStat = cleanText(prova.cStat ?? raw.status_sefaz, 3, /^\d{3}$/u);
  const tpAmb = cleanText(prova.tpAmb ?? protocolBlock.ambiente, 1, /^[12]$/u);
  const key = cleanText(outcome.accessKey, 50);
  return {
    accessKey: key,
    number: cleanText(outcome.number ?? prova.nNFSe, 20),
    series: cleanText(outcome.series, 10),
    verificationCode: cleanText(outcome.verificationCode ?? prova.codigoVerificacao, 60),
    protocol: cleanText(outcome.protocol, 60, PROTOCOL),
    authorizedAt: isoInstant(outcome.authorizedAt ?? prova.dhRecbto),
    processedAt: isoInstant(outcome.processedAt ?? prova.dhProc),
    authorityStatusCode: cStat,
    authorityEnvironment: tpAmb === '1' || tpAmb === '2' ? tpAmb : null,
  };
}

/** A mesma prova que o gatilho do banco exige (`dz23_private.f4_fiscal_document_has_proof`). */
export function hasModelProof(type: FiscalDocumentType, proof: Proof): boolean {
  const info = FISCAL_MODEL_INFO[type];
  switch (info.proof) {
    case 'chave44_protocolo15':
    case 'chave44_protocolo16':
      return proof.accessKey !== null && KEY44.test(proof.accessKey) && accessKeyMatchesModel(proof.accessKey, type)
        && proof.protocol !== null && info.protocolDigits !== null && new RegExp(`^\\d{${info.protocolDigits}}$`, 'u').test(proof.protocol)
        && (proof.authorityStatusCode === null || info.authorizedStatusCodes.includes(proof.authorityStatusCode));
    case 'chave50_dhproc':
      return proof.accessKey !== null && isNfseNacionalKeyShape(proof.accessKey) && proof.number !== null && proof.processedAt !== null;
    case 'numero_codigo_verificacao':
      return proof.number !== null && proof.verificationCode !== null;
    case 'sem_motor':
      return false;
  }
}

const DECLARED_ENVIRONMENTS: ReadonlySet<string> = new Set(['simulacao', 'homologacao', 'producao']);

/**
 * O ambiente do resultado é o da nota? `tpAmb` da prova quando há. FIX-O16 (M-4): sem `tpAmb` (NFS-e municipal), vale o `ambiente`
 * que o emissor DECLARA no corpo (open_notas_br v2); declarado diferente = não confere. Sem nenhum dos dois (Focus: o host já é o
 * do ambiente), confere como antes. FIX-O18 (R1): declarado fora do conjunto (`'PRODUCAO'`, `''`, `null`, número) também não confere.
 */
function environmentMatches(row: Pick<FiscalDocumentRow, 'environment'>, tpAmb: Proof['authorityEnvironment'], raw: Record<string, unknown> | undefined): boolean {
  if (tpAmb === null) {
    // FIX-O18 (R1): `ambiente` presente (até `null` ou vazio) só confere se for um dos reconhecidos E o da nota — falha fechada.
    if (raw === undefined || !Object.hasOwn(raw, 'ambiente') || raw.ambiente === undefined) return true;
    const declared = raw.ambiente;
    return typeof declared === 'string' && DECLARED_ENVIRONMENTS.has(declared) && declared === row.environment;
  }
  return tpAmb === '1' ? row.environment === 'producao' : row.environment !== 'producao';
}

function boundedResponse(raw: Record<string, unknown>): Record<string, unknown> {
  try {
    const text = JSON.stringify(raw ?? {});
    return Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES ? { truncado: true, bytes: Buffer.byteLength(text, 'utf8') } : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    return { ilegivel: true };
  }
}

/** Estado e prova a gravar a partir do resultado do provedor; na dúvida, `situacao_incerta`. */
function normalizeOutcome(row: FiscalDocumentRow, outcome: ProviderOutcome): { status: CanonicalFiscalStatus; proof: Proof; rejection: FiscalDocumentRow['rejection'] } {
  let status: CanonicalFiscalStatus = outcome.status;
  const proof = proofFrom(outcome);
  // Ambiente e autoridade do resultado têm de ser os da nota: simulação nunca vira homologação nem produção.
  if (outcome.environment !== row.environment || outcome.authority !== row.authority || !environmentMatches(row, proof.authorityEnvironment, record(outcome.raw))) {
    status = 'situacao_incerta';
  }
  if (status === 'autorizada' && !hasModelProof(row.type, proof)) status = 'situacao_incerta';
  const keepProof = AUTHORIZED_FAMILY.includes(status);
  const rejection = REJECTION_FAMILY.includes(status) && outcome.rejection
    ? { code: outcome.rejection.code.slice(0, 60), message: outcome.rejection.message.slice(0, MAX_MESSAGE) }
    : REJECTION_FAMILY.includes(status) ? { code: outcome.providerStatus.slice(0, 60) || 'sem_codigo', message: 'O emissor recusou a nota sem informar o motivo.' } : null;
  return { status, proof: keepProof ? proof : EMPTY_PROOF, rejection };
}

function eventResultOf(status: CanonicalFiscalStatus): FiscalDocumentEventResult {
  if (status === 'autorizada') return 'sucesso';
  if (status === 'rejeitada' || status === 'denegada') return 'rejeitado';
  if (status === 'situacao_incerta') return 'situacao_incerta';
  if (status === 'erro_envio') return 'falha';
  if (status === 'cancelada') return 'registrado';
  return 'processando';
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export function toFiscalDocumentView(row: FiscalDocumentRow): FiscalDocumentV2 {
  const {
    tenantId: _tenant, companyId: _company, issueIdempotencyKeyHash: _key, issueRequestHash: _request, providerHttpStatus: _http,
    providerResponse: _response, rowVersion: _version, cancelIdempotencyKeyHash: _cancelKey, cancelRequestHash: _cancelRequest,
    providerConnectionRef: _connection, providerRequest: _body, providerRequestStored: _stored, ...view
  } = row;
  return {
    ...view, cancelledAt: row.cancelledAt ?? null,
    legallyValid: isLegallyValid({ status: row.status, environment: row.environment, authority: row.authority }),
    // F4-E5: emitir de novo reenvia ESTA nota (mesma referência e corpo) — a tela diz isso antes de confirmar.
    sameReferenceResend: sameReferenceResendReason(row) === 'nao_localizada' || (row.providerRequestStored === true && sameReferenceResendReason(row) !== null),
  };
}

function contentOf(row: FiscalDocumentContent): FiscalDocumentContent {
  return {
    calculationId: row.calculationId, previewHash: row.previewHash, factDate: row.factDate, totals: row.totals, recipientPartyId: row.recipientPartyId,
    referencedDocumentId: row.referencedDocumentId, standingApprovalId: row.standingApprovalId, originOwnerId: row.originOwnerId,
    providerConnectionRef: row.providerConnectionRef ?? null,
  };
}

/** O emissor que vai receber a tentativa nova é o mesmo que recebeu (ou deveria ter recebido) esta? */
function sameIssuer(row: FiscalDocumentRow, route: ResolvedFiscalProvider, establishmentId: string): boolean {
  return row.providerId === route.providerId && row.environment === route.environment && row.establishmentId === establishmentId;
}

export class FiscalIssuanceService<Tx = unknown> {
  private readonly repository: FiscalDocumentRepository<Tx>;
  private readonly origins: FiscalOriginReader;

  constructor(private readonly deps: FiscalIssuanceServiceDeps<Tx>) {
    this.repository = deps.backend.repository;
    this.origins = deps.origins ?? manualFiscalOriginReader();
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  /* ---------------------------------------------- emissão ---------------------------------------------- */

  async issue(ctx: FiscalActorContext, input: FiscalIssueInput): Promise<FiscalIssueResult> {
    assertType(input.type);
    assertCommon(input.previewHash, input.idempotencyKey);
    assertKeyNotReserved(input.idempotencyKey, ctx.actorKind === 'sistema' && input.standingApprovalId !== undefined);
    if (!UUID_PATTERN.test(input.establishmentId)) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
    if (!ORIGIN_ID_PATTERN.test(input.origin.id)) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND');
    if (input.standingApprovalId !== undefined && !UUID_PATTERN.test(input.standingApprovalId)) {
      throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_CONFLICT', 'Autorização permanente inválida.');
    }
    const requestHash = fiscalRequestHash('issue', {
      origin: { kind: input.origin.kind, id: input.origin.id }, type: input.type, establishmentId: input.establishmentId.toLowerCase(),
      previewHash: input.previewHash, standingApprovalId: input.standingApprovalId ?? null,
    });
    return this.reserveAndSend(ctx, {
      origin: input.origin, type: input.type, establishmentId: input.establishmentId.toLowerCase(), previewHash: input.previewHash,
      keyHash: idempotencyKeyHash(input.idempotencyKey), requestHash, standingApprovalId: input.standingApprovalId ?? null, retryOf: null,
    });
  }

  async retryAfterRejection(ctx: FiscalActorContext, documentId: string, input: FiscalRetryInput): Promise<FiscalIssueResult> {
    assertCommon(input.previewHash, input.idempotencyKey);
    assertKeyNotReserved(input.idempotencyKey, false);
    const requestHash = fiscalRequestHash('retry', { documentId: documentId.toLowerCase(), previewHash: input.previewHash });
    const keyHash = idempotencyKeyHash(input.idempotencyKey);
    const previous = await this.deps.backend.transaction(ctx, async (tx) => {
      const replay = await this.repository.findByIdempotencyKey(tx, ctx, keyHash);
      if (replay) return { replay } as const;
      const row = await this.repository.findById(tx, ctx, documentId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      return { row } as const;
    });
    if ('replay' in previous) return this.replayOrConflict(ctx, previous.replay, requestHash);
    const row = previous.row;
    if (!isRetryableFiscalStatus(row.status)) throw new FiscalIssuanceError('FISCAL_RETRY_NOT_ALLOWED', undefined, { status: row.status });
    return this.reserveAndSend(ctx, {
      origin: { kind: row.origin.kind, id: row.origin.id, ...(input.manual ? { manual: input.manual } : {}) }, type: row.type,
      establishmentId: row.establishmentId, previewHash: input.previewHash, keyHash, requestHash, standingApprovalId: row.standingApprovalId, retryOf: row,
    });
  }

  /**
   * Replay pela chave de idempotência. FIX-O16 (M-2): a nota gravada só volta a quem pode vê-la — em "só os seus", o dono da
   * origem; outra pessoa recebe ACCESS_OWN_ONLY (como na emissão), antes de qualquer outra conferência.
   */
  private replayOrConflict(ctx: FiscalActorContext, existing: FiscalDocumentRow, requestHash: string): FiscalIssueResult {
    if (ctx.ownOnly && existing.originOwnerId !== ctx.actorId) {
      throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'fiscal', action: 'create' }));
    }
    if (existing.issueRequestHash !== requestHash) throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_CONFLICT');
    return { document: toFiscalDocumentView(existing), replayed: true };
  }

  private async reserveAndSend(ctx: FiscalActorContext, plan: IssuePlan): Promise<FiscalIssueResult> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    let consumed = false;
    let reserved: ReservedIssue | { replay: FiscalDocumentRow };
    // FIX-O16 (item 2): replay idempotente primeiro (como `retryAfterRejection`): a mesma chave devolve o resultado gravado SEM
    // perguntar ao emissor — nem uma ida HTTP, nem um "indisponível" que transformasse o replay legítimo em erro.
    const earlier = await this.deps.backend.transaction(scope, (tx) => this.repository.findByIdempotencyKey(tx, scope, plan.keyHash));
    if (earlier) return this.replayOrConflict(ctx, earlier, plan.requestHash);
    // FIX-O17 (M-1): tudo o que abre conexão própria (cálculo da prévia, emissor + guarda do certificado, cota) é feito no preparo,
    // FORA da transação da emissão; a transação só confere o estado do banco e grava. A transação abaixo confere a chave de novo
    // (corrida entre dois pedidos com a mesma chave).
    const prepared = await this.prepareIssue(ctx, scope, plan);
    try {
      await this.deps.quota?.consume(scope);
      consumed = true;
      reserved = await this.deps.backend.transaction(scope, async (tx) => {
        const replay = await this.repository.findByIdempotencyKey(tx, scope, plan.keyHash);
        if (replay) return { replay };
        // A origem de novo, na transação (a venda volta a ter a trava compartilhada; a devolução trava a original e confere o saldo).
        const origin = await this.origins.read(tx, scope, plan.origin, { actorId: ctx.actorId });
        const { purpose, key, latest } = await this.checkOrigin(tx, ctx, scope, plan, origin);
        // A decisão do preparo só vale para a MESMA operação e a MESMA última tentativa: mudou no meio, nada é gravado.
        if (!isDeepStrictEqual(origin, prepared.origin)) throw new FiscalIssuanceError('FISCAL_PREVIEW_STALE');
        if ((latest?.id ?? null) !== (prepared.latest?.id ?? null) || (latest?.rowVersion ?? null) !== (prepared.latest?.rowVersion ?? null)) {
          // FIX-O18: outra emissão da origem confirmou entre o "nota viva?" e a "última tentativa" (comandos diferentes da mesma
          // transação): é a nota viva — a resposta é a de sempre, com o id dela.
          if (latest && isLiveFiscalStatus(latest.status)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_ALREADY_ISSUED', undefined, { documentId: latest.id });
          throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
        }
        const { composition, knownAt } = prepared;
        // F4-E5: a última tentativa não chegou (o emissor disse que não a tem): reenvia ESSA nota, mesma referência e corpo.
        if (latest && prepared.resend) {
          const resend = await this.applySameReferenceResend(tx, ctx, latest, prepared.resend, plan, prepared);
          await ctx.audit({
            action: 'fiscal.issue.resend', resource: 'fiscal_document', recordId: resend.row.id,
            summary: `Nota ${FISCAL_MODEL_INFO[resend.row.type].label} reenviada com a mesma referência (o emissor não a tinha recebido).`,
            before: { status: 'erro_envio' }, after: auditView(resend.row),
          }, tx);
          return resend;
        }
        const resolved = prepared.route!;
        const calculation = await this.deps.calculations.insert(tx, composition.calculation);

        const attempt = (latest?.attempt ?? 0) + 1;
        const replaces = latest && isRetryableFiscalStatus(latest.status) ? latest : null;
        const reference = fiscalReference({ companyId: scope.companyId, originKind: origin.kind, originId: origin.id, type: plan.type, purpose, attempt });
        const at = knownAt.toISOString();
        // F4-E5: o corpo exato desta transmissão, CIFRADO (o reenvio com a mesma referência manda o mesmo).
        const sealedRequest = this.deps.requestVault?.seal(scope, fiscalDocumentId(scope.companyId, reference), composition.document) ?? null;
        const row: FiscalDocumentRow = {
          id: fiscalDocumentId(scope.companyId, reference),
          tenantId: scope.tenantId, companyId: scope.companyId, establishmentId: plan.establishmentId,
          providerId: resolved.providerId, environment: resolved.environment, authority: authorityFor(plan.type, resolved.environment),
          type: plan.type, purpose, origin: { kind: origin.kind, id: origin.id }, originOwnerId: origin.ownerUserId,
          attempt, reference, replacesReference: replaces?.reference ?? null, replacesDocumentId: replaces?.id ?? null,
          status: 'enviando', providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, ...EMPTY_PROOF,
          factDate: origin.factDate, calculationId: calculation.id, previewHash: plan.previewHash, totals: { ...composition.totals },
          recipientPartyId: origin.recipientPartyId, referencedDocumentId: origin.referencedDocumentId, standingApprovalId: plan.standingApprovalId,
          rejection: null,
          recheck: { pendingSince: at, nextCheckAt: new Date(knownAt.getTime() + RECHECK_STUCK_RESERVATION_MS).toISOString(), checkCount: 0, alertAt: null, lastCheckedAt: null },
          issueIdempotencyKeyHash: plan.keyHash, issueRequestHash: plan.requestHash, rowVersion: 0, createdBy: ctx.actorId, createdAt: at, updatedAt: at,
          // F4-FIX-DS-D (item 7): a conexão/credencial do envio (a consulta só tira da incerteza pela mesma).
          providerConnectionRef: resolved.context.credential.connectionRef ?? null,
          providerRequest: sealedRequest,
          providerRequestStored: sealedRequest !== null,
        };
        if (!(await this.repository.insertReservation(tx, row))) {
          const concurrent = await this.repository.findByIdempotencyKey(tx, scope, plan.keyHash);
          if (concurrent) return { replay: concurrent };
          const winner = await this.repository.findLiveByOrigin(tx, scope, key);
          if (winner) throw new FiscalIssuanceError('FISCAL_DOCUMENT_ALREADY_ISSUED', undefined, { documentId: winner.id });
          throw new FiscalIssuanceError('FISCAL_RETRY_SUPERSEDED');
        }
        // F4-E5 (retenção LGPD): a tentativa substituída não será mais reenviada — o corpo guardado dela sai agora.
        if (replaces?.providerRequestStored === true) await this.repository.clearProviderRequest(tx, scope, replaces.id, replaces.rowVersion, knownAt);
        await ctx.audit({
          action: 'fiscal.issue.reserve', resource: 'fiscal_document', recordId: row.id,
          summary: `Nota ${FISCAL_MODEL_INFO[row.type].label} reservada para envio (tentativa ${row.attempt}).`,
          after: auditView(row),
        }, tx);
        return { row, resolved, document: composition.document };
      });
    } catch (error) {
      if (consumed) await this.refund(scope, 'fiscal_quota_refund_after_reservation_failure');
      throw error;
    }
    if ('replay' in reserved) {
      // Outro pedido com a mesma chave reservou primeiro (clique duplo): a cota gasta no preparo volta.
      await this.refund(scope, 'fiscal_quota_refund_after_concurrent_replay');
      return this.replayOrConflict(ctx, reserved.replay, plan.requestHash);
    }

    const { row, resolved } = reserved;
    const { previous } = reserved;
    const sent = await this.send(resolved, row, reserved.document, prepared.replaces);
    let [reopened, unsettled] = [false, false];
    const updated = await this.deps.backend.transaction(scope, async (tx) => {
      // FIX-CODEX-O6 (C1): a nota mudou enquanto o POST estava em voo (reconsulta depois do prazo da reserva): o resultado do
      // POST é reconciliado com a nota como ela está agora, nunca descartado.
      const current = await this.repository.findById(tx, scope, row.id);
      if (!current) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      // Ficou parado e não saiu, e a nota já seguiu por outro caminho: o que ela é agora não é resultado deste pedido.
      if (sent.expired && current.rowVersion !== row.rowVersion && current.status !== 'erro_envio') throw new FiscalIssuanceError('FISCAL_RETRY_SUPERSEDED', undefined, { documentId: current.id });
      let applied: FiscalDocumentRow;
      if (current.rowVersion === row.rowVersion) applied = await this.applyResult(tx, ctx, row, sent, 'emissao', previous);
      else ({ row: applied, unsettled } = await this.applyLateSendResult(tx, ctx, current, row, sent));
      reopened = current.status === 'erro_envio' && applied.status === 'situacao_incerta';
      await ctx.audit({
        action: 'fiscal.issue.result', resource: 'fiscal_document', recordId: row.id,
        summary: `Resultado do envio: ${applied.status}.`, before: { status: current.status }, after: { status: applied.status, rejection: applied.rejection },
      }, tx);
      return applied;
    });
    // A resposta já está na linha do tempo da nota. Quem pediu recebe dúvida: dizer "não saiu" seria falso.
    if (unsettled) throw new FiscalIssuanceError('FISCAL_PROVIDER_UNAVAILABLE', 'O emissor respondeu depois do prazo, quando esta nota já tinha outra situação no DZ23. Não emita de novo: confira a nota no emissor.', { documentId: updated.id });
    if (reopened) await this.consumeAgain(scope, updated.id);
    if (updated.status === 'erro_envio') await this.settleQuotaRefunds(scope, ctx.actorId, updated.id);
    if (updated.status === 'autorizada') await this.archiveAfter(ctx, updated.id);
    return { document: toFiscalDocumentView(updated), replayed: false };
  }

  /**
   * FIX-CODEX-O6 (C1): resultado de um POST que voltou depois de outra gravação na nota. Ainda `enviando` → vale como o
   * resultado do envio; pendente (`processando`, incerta, contingência) → a resposta do emissor conta como uma consulta da
   * mesma referência (a máquina de estados decide); final ou já autorizada → só fica registrado na linha do tempo e no log.
   *
   * K4I: a nota pode ter voltado a `enviando` pelo reenvio de outra pessoa: a falha deste envio não diz nada sobre o dela. Se o conteúdo mudou no meio, o
   * emissor ficou com o deste envio, e a nota volta a ele. Dada como não enviada, e o emissor a tem: volta à incerteza e a reconsulta termina.
   * `unsettled`: o emissor a tem, mas a nota já terminou de outro jeito aqui.
   */
  private async applyLateSendResult(
    tx: Tx, ctx: FiscalActorContext, current: FiscalDocumentRow, row: FiscalDocumentRow, sent: SendResult,
  ): Promise<{ row: FiscalDocumentRow; unsettled: boolean }> {
    const received = sent.outcome !== undefined && sent.outcome.status !== 'erro_envio';
    const has = received && !REJECTION_FAMILY.includes(sent.outcome!.status);
    const content = current.calculationId === row.calculationId ? undefined : contentOf(row);
    const pending = current.status !== 'enviando' && current.status !== 'cancelamento_pendente' && isPendingFiscalStatus(current.status);
    if (received && content && (pending || current.status === 'enviando')) return { row: await this.reopen(tx, ctx, current, 'emissao', sent.outcome!, content), unsettled: false };
    if (pending || (received && current.status === 'enviando')) return { row: await this.applyResult(tx, ctx, current, sent, 'emissao'), unsettled: false };
    if (has && current.status === 'erro_envio' && !await this.liveNoteOf(tx, ctx, current)) return { row: await this.reopen(tx, ctx, current, 'emissao', sent.outcome!, content), unsettled: false };
    const said = sent.outcome?.status ?? (sent.notReached ? 'nao_enviada' : 'sem_resposta');
    this.deps.logger?.error({ event: 'fiscal.issue.late_send_result', documentId: current.id, status: current.status, providerSaid: said },
      'o resultado do envio chegou depois de a nota mudar de situação; a nota foi mantida e a resposta ficou registrada');
    await this.repository.appendEvent(tx, ctx, {
      documentId: current.id, kind: 'emissao', result: 'falha', statusBefore: current.status, statusAfter: current.status, protocol: null,
      providerStatus: sent.outcome ? sent.outcome.providerStatus.slice(0, MAX_PROVIDER_STATUS) : null,
      httpStatus: sent.outcome && Number.isSafeInteger(sent.outcome.httpStatus) ? sent.outcome.httpStatus : null,
      errorCode: 'FISCAL_LATE_SEND_RESULT',
      message: `O resultado do envio ("${said}") chegou depois de a nota mudar para "${current.status}": a situação foi mantida. Confira a nota no emissor.`,
      actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: this.now().toISOString(),
    });
    await this.repository.recordProviderCall(tx, ctx, {
      documentId: current.id, providerId: current.providerId, type: current.type, reference: current.reference, operation: 'issue',
      outcome: sent.outcome ? 'success' : 'failure', httpStatus: sent.outcome ? sent.outcome.httpStatus : null, errorCode: 'FISCAL_LATE_SEND_RESULT',
      actorId: ctx.actorId, requestId: ctx.requestId ?? null,
    });
    return { row: current, unsettled: has && REJECTION_FAMILY.includes(current.status) };
  }

  private async liveNoteOf(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow): Promise<FiscalDocumentRow | null> {
    return this.repository.findLiveByOrigin(tx, scope, { originKind: row.origin.kind, originId: row.origin.id, type: row.type, purpose: row.purpose });
  }

  /** K4I: o emissor tem a nota: ela fica incerta e a reconsulta diz o fim. `content` = o que ele recebeu, quando não é o que está gravado. */
  private async reopen(
    tx: Tx, ctx: FiscalActorContext, row: FiscalDocumentRow, kind: 'emissao' | 'consulta', said: ProviderOutcome, content?: FiscalDocumentContent,
  ): Promise<FiscalDocumentRow> {
    const at = this.now();
    const providerStatus = content ? PROVIDER_STATUS_OTHER_CONTENT : PROVIDER_STATUS_FOUND_LATER;
    const httpStatus = Number.isSafeInteger(said.httpStatus) ? said.httpStatus : 0;
    const updated = await this.repository.applyOutcome(tx, ctx, row.id, row.rowVersion, {
      status: 'situacao_incerta', providerStatus, providerHttpStatus: httpStatus, providerResponse: boundedResponse(said.raw), ...EMPTY_PROOF, rejection: null,
      pendingSince: at.toISOString(), nextCheckAt: new Date(at.getTime() + nextRecheckDelayMs(0)).toISOString(), checkCount: 0, alertAt: null,
      lastCheckedAt: row.recheck.lastCheckedAt, ...(content ? { content, clearProviderRequest: true } : {}),
    }, at);
    if (!updated) throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
    await this.repository.appendEvent(tx, ctx, {
      documentId: row.id, kind, result: 'situacao_incerta', statusBefore: row.status, statusAfter: 'situacao_incerta', protocol: null, providerStatus, httpStatus,
      errorCode: null, message: 'O emissor tem esta nota. O DZ23 consulta de novo até confirmar a situação dela; não emita outra.',
      actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
    });
    await this.repository.recordProviderCall(tx, ctx, {
      documentId: row.id, providerId: row.providerId, type: row.type, reference: row.reference, operation: kind === 'emissao' ? 'issue' : 'consult',
      outcome: 'success', httpStatus, errorCode: null, actorId: ctx.actorId, requestId: ctx.requestId ?? null,
    });
    return updated;
  }

  /** K4I: a cota da nota dada como não enviada já tinha voltado. Ela existe no emissor, então conta de novo; sem cota, a nota não deixa de existir. */
  private async consumeAgain(scope: FiscalScope, documentId: string): Promise<void> {
    await this.deps.quota?.consume(scope).catch((error: unknown) => {
      this.deps.logger?.error({ event: 'fiscal_quota_consume_after_found', documentId, code: (error as { code?: string }).code ?? null },
        'a nota existe no emissor, mas a cota dela não foi contada');
    });
  }

  /**
   * FIX-O17 (M-1): o preparo da emissão, FORA da transação dela. Cada passo pega a conexão dele e a devolve antes do próximo: a
   * origem numa transação curta; o cálculo da prévia (perfil, regras, tabelas), o emissor com a guarda do certificado e a cota
   * pelas conexões deles. Antes, tudo isso rodava com a transação da emissão aberta: duas emissões ao mesmo tempo num pool
   * pequeno (o do worker tem 2) seguravam uma conexão cada e esperavam a segunda até o tempo esgotar.
   *
   * As recusas saem na ordem: leitura da origem, dono, nota viva, tentativa substituída, capacidades do emissor (FIX-O21: antes vinham
   * primeiro), cálculo, prévia velha, emissor/certificado, cota; a guarda do certificado continua falha fechada (lança aqui, nada é reservado nem gasto). A transação da emissão
   * confere de novo o que é do banco — chave, origem, dono, nota viva e última tentativa — e só grava se nada mudou.
   */
  private async prepareIssue(ctx: FiscalActorContext, scope: FiscalScope, plan: IssuePlan): Promise<PreparedIssue> {
    const read = await this.deps.backend.transaction(scope, async (tx) => {
      const origin = await this.origins.read(tx, scope, plan.origin, { actorId: ctx.actorId });
      const { purpose, latest } = await this.checkOrigin(tx, ctx, scope, plan, origin);
      const sealed = latest && this.deps.requestVault && this.resendCandidate(latest, plan.previewHash) !== null
        ? await this.repository.findProviderRequest(tx, ctx, latest.id) : null;
      return { origin, purpose, latest, sealed };
    });
    // FIX-O15 (item 5): o que o compositor pergunta ao emissor (capacidades por HTTP) é lido FORA de transação. FIX-O21 (V3): depois
    // da leitura da origem e do "só os seus" — quem não é o dono recebe o 403 sem nenhuma chamada ao emissor.
    const preflight: FiscalComposePreflight | undefined = this.deps.composer.preflight
      ? await this.deps.composer.preflight(scope, { type: plan.type, establishmentId: plan.establishmentId }) : undefined;
    const knownAt = this.now();
    // Sem transação aberta: quem lê o banco no cálculo usa a conexão dele (a leitura com `tx` cai na do próprio serviço).
    const composition = await this.deps.composer.compose(undefined, {
      scope, actorId: ctx.actorId, origin: read.origin, type: plan.type, purpose: read.purpose, establishmentId: plan.establishmentId, knownAt,
      ...(preflight ? { preflight } : {}),
    });
    if (composition.previewHash !== plan.previewHash) throw new FiscalIssuanceError('FISCAL_PREVIEW_STALE');
    const base = { origin: read.origin, latest: read.latest, knownAt, composition };
    // F4-E5: a última tentativa não chegou (o emissor disse que não a tem): reenvia ESSA nota, mesma referência e corpo.
    const resend = read.latest ? await this.planSameReferenceResend(ctx, read.latest, read.sealed, plan.previewHash) : null;
    if (resend) assertRepeatable(resend.resolved.providerId, plan.type);
    if (resend) return { ...base, resend, route: null, replaces: await this.replacedBy(ctx, read.latest!.replacesDocumentId, resend.resolved, plan.establishmentId) };
    const route = await this.deps.providers.forIssue(scope, { type: plan.type, establishmentId: plan.establishmentId, cityIbge: composition.cityIbge });
    assertRepeatable(route.providerId, plan.type);
    if (read.latest?.status === 'erro_envio' && sameIssuer(read.latest, route, plan.establishmentId)) {
      const said = await this.askIssuer(route, read.latest);
      if (isProviderNotFound(said)) {
        const latest = await this.confirmNeverReceived(ctx, read.latest, said);
        await this.deps.quota?.assertAvailable(scope);
        return {
          ...base, latest, resend: { reason: 'nao_localizada', resolved: route, document: composition.document, refill: true }, route: null,
          replaces: await this.replacedBy(ctx, latest.replacesDocumentId, route, plan.establishmentId),
        };
      }
      if (!endedAtIssuer(route.providerId, said)) await this.refuseFound(ctx, read.latest, said, route);
      await this.deps.quota?.assertAvailable(scope);
      return { ...base, resend: null, route, replaces: said.status === 'denegada' ? null : read.latest.reference };
    }
    const replaces = await this.replacedBy(ctx, read.latest?.id ?? null, route, plan.establishmentId);
    await this.deps.quota?.assertAvailable(scope);
    return { ...base, resend: null, route, replaces };
  }

  /** K4I: só pergunta. Sem resposta que decida, nada é enviado. Perguntar não é a saída da ação de uma IA: o que ela ainda não mandou não vira "pode ter ido". */
  private async askIssuer(route: ResolvedFiscalProvider, row: FiscalDocumentRow): Promise<ProviderOutcome> {
    let said: ProviderOutcome;
    try {
      said = await withoutAuditOrigin(() => route.client.consult(route.context, { type: row.type, reference: row.reference }));
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.issue.last_attempt_unconfirmed', documentId: row.id, code: capabilityErrorCode(error) }, 'o emissor não disse se recebeu a tentativa anterior; nada foi enviado');
      if (isProviderError(error) && error.code === 'FISCAL_PROVIDER_NOT_CONNECTED') throw error;
      throw new FiscalIssuanceError('FISCAL_LAST_ATTEMPT_UNCONFIRMED', undefined, { documentId: row.id });
    }
    // Resposta de erro (4xx, 5xx, 404 sem a garantia de que nada foi processado) não diz se ele a tem.
    const answered = said.httpStatus >= 200 && said.httpStatus < 300 && (said.status !== 'erro_envio' || isProviderNotSent(route.providerId, said));
    if (!isProviderNotFound(said) && !answered) throw new FiscalIssuanceError('FISCAL_LAST_ATTEMPT_UNCONFIRMED', undefined, { documentId: row.id });
    return said;
  }

  /**
   * K4I: a tentativa anterior mais próxima que ESTE emissor conhece, subindo de `id`; `null` = nenhuma. Ele recusa a que diz substituir o que nunca viu. A
   * Focus não tem substituição: vale o histórico daqui.
   */
  private async replacedBy(ctx: FiscalActorContext, id: string | null, route: ResolvedFiscalProvider, establishmentId: string): Promise<string | null> {
    for (let next = id; next !== null;) {
      const wanted = next;
      const row = await this.deps.backend.transaction(ctx, (tx) => this.repository.findById(tx, ctx, wanted));
      // Cancelada não se substitui: a nota seguinte é outra.
      if (!row || !isRetryableFiscalStatus(row.status)) return null;
      if (route.providerId !== 'open_notas_br') return row.reference;
      // Uso denegado consumiu o número (MOC 7.0, 5.1.6): o emissor não o substitui, e a próxima é outro documento.
      if (row.status === 'denegada') return null;
      if (sameIssuer(row, route, establishmentId)) {
        const refusedHere = row.status !== 'erro_envio' && row.providerConnectionRef != null && row.providerConnectionRef === route.context.credential.connectionRef;
        if (refusedHere) return row.reference;
        const said = await this.askIssuer(route, row);
        if (endedAtIssuer(route.providerId, said)) return said.status === 'denegada' ? null : row.reference;
        if (!isProviderNotFound(said)) await this.refuseFound(ctx, row, said, route);
      }
      next = row.replacesDocumentId;
    }
    return null;
  }

  /** K4I: o "não tenho" do emissor fica gravado antes do reenvio (o gatilho do banco o exige). Se outra pessoa chegou antes, vale o que ela gravou. */
  private async confirmNeverReceived(ctx: FiscalActorContext, row: FiscalDocumentRow, said: ProviderOutcome): Promise<FiscalDocumentRow> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const current = await this.repository.findById(tx, ctx, row.id);
      if (!current) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      if (isLiveFiscalStatus(current.status)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_ALREADY_ISSUED', undefined, { documentId: current.id });
      if (current.status !== 'erro_envio') throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
      if (current.providerStatus === PROVIDER_STATUS_NOT_FOUND) return current;
      const at = this.now();
      const rejection = { code: PROVIDER_STATUS_NOT_FOUND, message: (said.rejection?.message ?? 'O emissor não tem esta nota: o envio não chegou.').slice(0, MAX_MESSAGE) };
      const updated = await this.repository.applyOutcome(tx, ctx, current.id, current.rowVersion, {
        status: 'erro_envio', providerStatus: PROVIDER_STATUS_NOT_FOUND, providerHttpStatus: 404, providerResponse: boundedResponse(said.raw), ...EMPTY_PROOF, rejection,
        pendingSince: null, nextCheckAt: null, checkCount: current.recheck.checkCount, alertAt: null, lastCheckedAt: at.toISOString(),
      }, at);
      if (!updated) throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
      await this.repository.appendEvent(tx, ctx, {
        documentId: row.id, kind: 'consulta', result: 'falha', statusBefore: 'erro_envio', statusAfter: 'erro_envio', protocol: null, providerStatus: PROVIDER_STATUS_NOT_FOUND,
        httpStatus: 404, errorCode: null, message: rejection.message, actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
      });
      await this.repository.recordProviderCall(tx, ctx, {
        documentId: row.id, providerId: row.providerId, type: row.type, reference: row.reference, operation: 'consult', outcome: 'success', httpStatus: 404, errorCode: null,
        actorId: ctx.actorId, requestId: ctx.requestId ?? null,
      });
      return updated;
    });
  }

  /** K4I: o emissor tem a nota que aqui não valia. Ela volta a contar, com o que ele respondeu, e quem pediu recebe a que já existe. */
  private async refuseFound(ctx: FiscalActorContext, row: FiscalDocumentRow, said: ProviderOutcome, route: ResolvedFiscalProvider): Promise<never> {
    // Recusada numa conta e de pé noutra: não há como dizer qual vale. Quem confere é a pessoa.
    if (row.status !== 'erro_envio') throw new FiscalIssuanceError('FISCAL_LAST_ATTEMPT_UNCONFIRMED', 'O emissor tem uma tentativa anterior desta nota numa situação diferente da que está no DZ23. Nada foi enviado. Confira a nota no emissor.', { documentId: row.id });
    const updated = await this.deps.backend.transaction(ctx, async (tx) => {
      const live = await this.liveNoteOf(tx, ctx, row);
      if (live) return live;
      const current = await this.repository.findById(tx, ctx, row.id);
      if (!current || current.rowVersion !== row.rowVersion) throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
      const open = await this.reopen(tx, ctx, current, 'consulta', said);
      const applied = await this.applyResult(tx, ctx, open, { outcome: said, notReached: false, connectionRef: route.context.credential.connectionRef ?? null }, 'consulta');
      await ctx.audit({
        action: 'fiscal.issue.refresh', resource: 'fiscal_document', recordId: row.id, summary: `O emissor tem a nota dada como não enviada: ${row.status} → ${applied.status}.`,
        before: { status: row.status }, after: { status: applied.status },
      }, tx);
      return applied;
    });
    if (updated.id === row.id) {
      await this.consumeAgain({ tenantId: ctx.tenantId, companyId: ctx.companyId }, row.id);
      if (updated.status === 'autorizada') await this.archiveAfter(ctx, updated.id);
    }
    throw new FiscalIssuanceError('FISCAL_DOCUMENT_ALREADY_ISSUED', undefined, { documentId: updated.id });
  }

  /** "Só os seus", nota viva da origem e tentativa substituída — no preparo e de novo na transação da emissão. */
  private async checkOrigin(tx: Tx, ctx: FiscalActorContext, scope: FiscalScope, plan: IssuePlan, origin: FiscalOriginSnapshot) {
    if (ctx.ownOnly && origin.ownerUserId !== ctx.actorId) {
      throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'fiscal', action: 'create' }));
    }
    const purpose = purposeForOrigin(origin.kind);
    const key = { originKind: origin.kind, originId: origin.id, type: plan.type, purpose };
    const live = await this.repository.findLiveByOrigin(tx, scope, key);
    if (live) throw new FiscalIssuanceError('FISCAL_DOCUMENT_ALREADY_ISSUED', undefined, { documentId: live.id });
    const latest = await this.repository.findLatestAttempt(tx, scope, key);
    if (plan.retryOf && latest && latest.id !== plan.retryOf.id) {
      throw new FiscalIssuanceError('FISCAL_RETRY_SUPERSEDED', undefined, { documentId: latest.id });
    }
    return { purpose, key, latest };
  }

  /**
   * F4-E5: a nota `erro_envio` volta a `enviando` para ser reenviada com a MESMA referência e o MESMO corpo, só quando: o
   * emissor disse que não a tem (ou que a autoridade não a recebeu), a prévia confirmada é a mesma da nota, o corpo da 1ª
   * transmissão está guardado e a conexão do emissor é a mesma do envio. Fora disso, `null`: o preparo pergunta ao emissor (K4I).
   */
  private resendCandidate(latest: FiscalDocumentRow, previewHash: string): ResendReason | null {
    const reason = sameReferenceResendReason(latest);
    if (reason === null || latest.previewHash !== previewHash || latest.providerRequestStored !== true) return null;
    return canTransition(latest.status, 'enviando', 'reenvio_mesma_referencia') ? reason : null;
  }

  /** FIX-O17 (M-1): o emissor que emitiu a nota e a cota, conferidos no preparo (fora da transação). */
  private async planSameReferenceResend(
    ctx: FiscalActorContext, latest: FiscalDocumentRow, sealed: Record<string, unknown> | null, previewHash: string,
  ): Promise<ResendPlan | null> {
    const reason = this.resendCandidate(latest, previewHash);
    if (reason === null) return null;
    const document = sealed && this.deps.requestVault ? this.deps.requestVault.open(ctx, latest.id, sealed) : null;
    if (!document) return null;
    const resolved = await this.deps.providers.forDocument(ctx, latest);
    const connectionRef = resolved.context.credential.connectionRef ?? null;
    if (latest.providerConnectionRef == null || connectionRef !== latest.providerConnectionRef) return null;
    await this.deps.quota?.assertAvailable(ctx);
    return { reason, resolved, document };
  }

  /** Na transação da emissão: a nota volta a `enviando` (a versão tem de ser a do preparo) e o reenvio entra na linha do tempo. */
  private async applySameReferenceResend(
    tx: Tx, ctx: FiscalActorContext, latest: FiscalDocumentRow, plan: ResendPlan, issue: IssuePlan, prepared: PreparedIssue,
  ): Promise<ReservedIssue> {
    const at = this.now();
    let refill: Pick<FiscalDocumentOutcomePatch, 'content' | 'providerRequest'> = {};
    if (plan.refill) {
      const { origin, composition } = prepared;
      const calculation = await this.deps.calculations.insert(tx, composition.calculation);
      refill = {
        content: {
          calculationId: calculation.id, previewHash: issue.previewHash, factDate: origin.factDate, totals: { ...composition.totals }, recipientPartyId: origin.recipientPartyId,
          referencedDocumentId: origin.referencedDocumentId, standingApprovalId: issue.standingApprovalId, originOwnerId: origin.ownerUserId,
          providerConnectionRef: plan.resolved.context.credential.connectionRef ?? null,
        },
        providerRequest: this.deps.requestVault?.seal(ctx, latest.id, plan.document) ?? null,
      };
    }
    const updated = await this.repository.applyOutcome(tx, ctx, latest.id, latest.rowVersion, {
      status: 'enviando', providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, ...EMPTY_PROOF, rejection: null,
      pendingSince: at.toISOString(), nextCheckAt: new Date(at.getTime() + RECHECK_STUCK_RESERVATION_MS).toISOString(), checkCount: 0, alertAt: null,
      lastCheckedAt: latest.recheck.lastCheckedAt, ...refill,
    }, at);
    if (!updated) throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
    await this.repository.appendEvent(tx, ctx, {
      documentId: latest.id, kind: 'reenvio', result: 'processando', statusBefore: latest.status, statusAfter: 'enviando', protocol: null,
      providerStatus: null, httpStatus: null, errorCode: null, message: sameReferenceResendMessage(plan.reason, plan.refill), actorId: ctx.actorId, actorKind: ctx.actorKind,
      occurredAt: at.toISOString(),
    });
    return { row: updated, resolved: plan.resolved, document: plan.document, ...(plan.refill ? { previous: contentOf(latest) } : {}) };
  }

  /** F4-E1 + G1: arquiva o que faltar (XML autorizado, PDF, XML do evento). Nunca lança: a rotina tenta de novo. */
  private async archiveAfter(ctx: FiscalActorContext, documentId: string): Promise<void> {
    if (!this.deps.archive) return;
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    try {
      await this.deps.archive.archiveAfterTransition(scope, documentId, { audit: (_scope, event, tx) => ctx.audit(event, tx) });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.archive.after_transition_failed', documentId, code: (error as { code?: string }).code ?? null },
        'arquivo fiscal não guardado agora; a rotina tenta de novo');
    }
  }

  private async refund(scope: FiscalScope, event: string): Promise<void> {
    await this.deps.quota?.refund(scope).catch((error: unknown) => {
      this.deps.logger?.error({ event, code: (error as { code?: string }).code, errorName: error instanceof Error ? error.name : typeof error },
        'não foi possível devolver a cota de notas');
    });
  }

  /**
   * FIX-CODEX-O6 (C9): cumpre as obrigações de devolver a cota (da nota, logo depois do commit; ou todas as vencidas, pela
   * rotina). Cada uma é reservada numa transação, devolvida no billing e marcada noutra; falha do billing → nova tentativa com
   * recuo. Nunca lança. Devolve quantas foram devolvidas.
   */
  private async settleQuotaRefunds(scope: FiscalScope, actorId: string, documentId?: string): Promise<number> {
    const quota = this.deps.quota;
    if (!quota) return 0;
    let refunded = 0;
    try {
      const now = this.now();
      const claimed = await this.deps.backend.transaction(scope, (tx) => this.repository.claimQuotaRefunds(tx, scope, {
        now, leaseUntil: new Date(now.getTime() + QUOTA_REFUND_LEASE_MS), limit: 25, actorId, ...(documentId !== undefined ? { documentId } : {}),
      }));
      for (const item of claimed) {
        try {
          await quota.refund(scope);
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          const errorCode = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/u.test(code) ? code : 'FISCAL_QUOTA_REFUND_FAILED';
          const delay = Math.min(QUOTA_REFUND_RETRY_BASE_MS * 2 ** Math.max(0, item.attempts - 1), QUOTA_REFUND_RETRY_MAX_MS);
          this.deps.logger?.error({ event: 'fiscal_quota_refund_failed', documentId: item.documentId, attempts: item.attempts, code: errorCode },
            'não foi possível devolver a cota de notas agora; a rotina tenta de novo');
          await this.deps.backend.transaction(scope, (tx) => this.repository.finishQuotaRefund(tx, scope, item.id, {
            errorCode, nextAttemptAt: new Date(this.now().getTime() + delay), actorId, at: this.now(),
          }));
          continue;
        }
        await this.deps.backend.transaction(scope, (tx) => this.repository.finishQuotaRefund(tx, scope, item.id, { refundedAt: this.now(), actorId, at: this.now() }));
        refunded += 1;
      }
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal_quota_refund_settle_failed', documentId: documentId ?? null, code: (error as { code?: string }).code ?? null },
        'a devolução da cota de notas ficou para a próxima rodada');
    }
    return refunded;
  }

  /** Chama o provedor; nunca lança. `notReached` só quando é certo que não saiu (regra de NOT_ISSUED_CODES). */
  private async send(resolved: ResolvedFiscalProvider, row: FiscalDocumentRow, document: Readonly<Record<string, unknown>>, replacesReference: string | null): Promise<SendResult> {
    const stopped = new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'A nota ficou parada antes do envio e não saiu do DZ23. Emita de novo: o DZ23 confere com o emissor antes de mandar, e ela não sai em dobro.' });
    const beforeSend = () => { if (this.now().getTime() - Date.parse(row.updatedAt) > SEND_WITHIN_MS) throw stopped; };
    try {
      beforeSend();
      // `replacesReference` (ONB-021, `substitui_referencia`): o adaptador v2 do open_notas_br (D3b) lê este campo.
      return { outcome: await resolved.client.issue(resolved.context, { type: row.type, reference: row.reference, document, replacesReference, beforeSend }), notReached: false };
    } catch (error) {
      return error === stopped ? { error: stopped, notReached: true, expired: true } : providerFailure(error);
    }
  }

  /** Grava o resultado (envio ou consulta) com a máquina de estados; transição proibida mantém o estado e registra. */
  private async applyResult(tx: Tx, ctx: FiscalActorContext, row: FiscalDocumentRow, sent: SendResult, kind: 'emissao' | 'consulta', previous?: FiscalDocumentContent): Promise<FiscalDocumentRow> {
    const at = this.now();
    const conflict = kind === 'emissao' && sent.conflict === true;
    // A-02 + F4-FIX-DS-D (itens 7 e 8): só o "não encontrado" inequívoco ou o "não saiu" explícito do emissor tiram a nota
    // da incerteza para `erro_envio` — e só se a consulta foi feita pela MESMA conexão/credencial do envio.
    const claim = kind === 'consulta' && sent.outcome ? neverIssuedClaim(row, sent.outcome) : null;
    const sameConnection = claim !== null && isSameConnection(row, sent);
    // FIX-CODEX-O6 (C1): o POST que volta depois, com a nota já fora de `enviando`, vale como resposta da mesma referência.
    const sendResult = kind === 'emissao' && row.status === 'enviando';
    const cause = sendResult ? 'resultado_envio' : kind === 'emissao' ? 'consulta' : claim !== null && sameConnection ? claim : 'consulta';
    let status = row.status;
    let proof: Proof = pickProof(row);
    let rejection = row.rejection;
    let providerStatus = row.providerStatus;
    let providerHttpStatus = row.providerHttpStatus;
    let providerResponse = row.providerResponse;
    let errorCode: string | null = null;
    let message: string | null = null;
    let result: FiscalDocumentEventResult;
    let cancelProof: CancellationEventProof | null = null;
    let cancelRejected: ProviderEventOutcome | null = null;

    if (sent.outcome) {
      const normalized = normalizeOutcome(row, sent.outcome);
      // F4-E1: `cancelada` só com a prova do EVENTO de cancelamento do modelo (conferida de novo aqui); sem ela,
      // `cancelamento_pendente` e a reconsulta continua (nunca `cancelledAt` sem protocolo).
      if (normalized.status === 'cancelada') {
        cancelProof = cancellationProofFromOutcome(row.type, sent.outcome);
        if (!cancelProof) normalized.status = 'cancelamento_pendente';
      }
      // FIX-O16 (I-3): de `cancelamento_pendente`, o documento "autorizado" só volta a autorizada com a recusa EXPLÍCITA do evento
      // (causa `resultado_cancelamento`, pedido limpo); sem ela, a nota fica pendente e a reconsulta continua.
      if (row.status === 'cancelamento_pendente' && normalized.status === 'autorizada') {
        if (sent.cancelEvent?.status === 'rejeitado') cancelRejected = sent.cancelEvent;
        else {
          normalized.status = 'cancelamento_pendente';
          message = 'O emissor ainda mostra a nota autorizada, sem resposta do evento de cancelamento: o cancelamento continua pendente e o DZ23 consulta de novo.';
        }
      }
      providerStatus = sent.outcome.providerStatus.slice(0, MAX_PROVIDER_STATUS);
      providerHttpStatus = Number.isSafeInteger(sent.outcome.httpStatus) ? sent.outcome.httpStatus : 0;
      providerResponse = boundedResponse(sent.outcome.raw);
      if (claim !== null && !sameConnection) {
        result = 'falha';
        errorCode = 'FISCAL_CONSULT_OTHER_CONNECTION';
        message = 'O emissor respondeu que não tem esta nota (ou que ela não saiu), mas a consulta não foi feita pela mesma conexão '
          + '(conta e credencial) usada no envio: a situação foi mantida. Confira na conta do emissor usada no envio.';
      } else if (canTransition(row.status, normalized.status, cancelRejected ? 'resultado_cancelamento' : cause)) {
        status = normalized.status;
        proof = AUTHORIZED_FAMILY.includes(row.status) ? pickProof(row) : normalized.proof;
        rejection = normalized.rejection;
        result = eventResultOf(status);
        message = rejection?.message ?? message;
      } else {
        result = 'falha';
        errorCode = 'FISCAL_TRANSITION_FORBIDDEN';
        message = `O emissor respondeu "${normalized.status}", mas a nota está "${row.status}": a situação foi mantida.`;
      }
    } else if (sent.error) {
      errorCode = sent.error.code;
      message = sent.error.message.slice(0, MAX_MESSAGE);
      if (sendResult) {
        status = sent.notReached ? 'erro_envio' : 'situacao_incerta';
        rejection = sent.notReached ? { code: sent.error.code, message: sent.error.message.slice(0, MAX_MESSAGE) } : null;
        providerStatus = conflict ? PROVIDER_STATUS_OTHER_CONTENT : sent.notReached ? 'nao_enviado' : 'sem_resposta';
        result = sent.notReached ? 'falha' : 'situacao_incerta';
      } else {
        result = 'falha';
      }
    } else {
      result = 'falha';
    }

    const checked = kind === 'consulta';
    const schedule = scheduleFor(row, status, at, checked);
    const alerted = schedule.alertAt !== null && row.recheck.alertAt === null;
    const becameCancelled = status === 'cancelada' && row.status !== 'cancelada' && cancelProof !== null;
    const cancelledAt = becameCancelled ? (cancelProof?.registeredAt ?? at.toISOString()) : null;
    const patch: FiscalDocumentOutcomePatch = {
      status, providerStatus, providerHttpStatus, providerResponse, ...proof, rejection,
      pendingSince: schedule.pendingSince, nextCheckAt: schedule.nextCheckAt, checkCount: schedule.checkCount, alertAt: schedule.alertAt,
      lastCheckedAt: schedule.lastCheckedAt,
      ...(becameCancelled ? { cancelledAt } : {}),
      // FIX-O16 (I-3): recusa explícita do evento: o pedido sai, e um novo cancelamento (mesma chave inclusive) vai ao emissor.
      ...(cancelRejected && status === 'autorizada' ? { cancelRequest: null } : {}),
      // F4-E5 (retenção LGPD): fora da incerteza (e fora do erro_envio que pede o reenvio), o corpo guardado sai junto.
      ...(row.providerRequestStored === true && !keepsProviderRequest({ status, providerStatus, providerResponse }) ? { clearProviderRequest: true } : {}),
      // K4I: ele ficou com o que foi mandado antes do reenvio.
      ...(conflict && sendResult && previous ? { content: previous, clearProviderRequest: true } : {}),
    };
    const updated = await this.repository.applyOutcome(tx, ctx, row.id, row.rowVersion, patch, at);
    if (!updated) throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
    // FIX-CODEX-O6 (C9): a cota gasta por esta tentativa volta — a obrigação é gravada NESTA transação (queda ou falha do
    // billing depois do commit não a perde; `settleQuotaRefunds` e a rotina de reconsulta a cumprem).
    if (status === 'erro_envio' && row.status !== 'erro_envio' && this.deps.quota) {
      await this.repository.recordQuotaRefund(tx, ctx, {
        documentId: row.id, consumptionKey: row.recheck.pendingSince ?? row.updatedAt, reason: cause === 'consulta_nao_localizada' ? 'nao_localizada' : 'nao_enviada', at,
        actorId: ctx.actorId,
      });
    }
    await this.repository.appendEvent(tx, ctx, {
      documentId: row.id, kind, result: alerted ? 'alerta' : result, statusBefore: row.status, statusAfter: status, protocol: proof.protocol,
      providerStatus: providerStatus || null, httpStatus: sent.outcome ? providerHttpStatus : null, errorCode,
      message: alerted ? 'Sem resposta definitiva do emissor em 72 horas. A reconsulta automática parou; confira com o suporte do emissor.' : message,
      actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
    });
    // F4-E5: entrada e saída da contingência INFORMADA pelo emissor, uma vez cada, na linha do tempo.
    const contingency = contingencyTransitionEvent(row.status, status, sent.outcome ?? null);
    if (contingency) {
      await this.repository.appendEvent(tx, ctx, {
        documentId: row.id, kind: 'contingencia', result: contingency.result, statusBefore: row.status, statusAfter: status,
        protocol: status === 'autorizada' ? proof.protocol : null, providerStatus: providerStatus || null, httpStatus: sent.outcome ? providerHttpStatus : null,
        errorCode: null, message: contingency.message, actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
      });
    }
    await this.repository.recordProviderCall(tx, ctx, {
      documentId: row.id, providerId: row.providerId, type: row.type, reference: row.reference, operation: kind === 'emissao' ? 'issue' : 'consult',
      outcome: sent.outcome ? 'success' : 'failure', httpStatus: sent.outcome ? providerHttpStatus : null, errorCode, actorId: ctx.actorId,
      requestId: ctx.requestId ?? null,
    });
    if (cancelRejected && status === 'autorizada') {
      const code = (cancelRejected.rejection?.code ?? 'rejeitado').slice(0, 60);
      const reason = (cancelRejected.rejection?.message ?? 'A autoridade recusou o cancelamento.').slice(0, MAX_MESSAGE);
      await this.repository.appendEvent(tx, ctx, {
        documentId: row.id, kind: 'cancelamento', result: 'rejeitado', statusBefore: row.status, statusAfter: 'autorizada', protocol: null,
        providerStatus: providerStatus || null, httpStatus: providerHttpStatus, errorCode: code,
        message: `A autoridade recusou o cancelamento: ${reason} A nota continua autorizada.`, actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
      });
    }
    if (becameCancelled && cancelledAt !== null) {
      // F4-E1: o evento de cancelamento homologado na linha do tempo (o XML dele é guardado pela G1) e os efeitos
      // (H4: retenções revertidas; o título NÃO é cancelado — ADR-0006 §2.4) na MESMA transação.
      await this.repository.appendEvent(tx, ctx, {
        documentId: row.id, kind: 'cancelamento', result: 'sucesso', statusBefore: row.status, statusAfter: 'cancelada', protocol: cancelProof?.protocol ?? null,
        providerStatus: providerStatus || null, httpStatus: providerHttpStatus, errorCode: null,
        message: 'Cancelamento homologado (protocolo do evento recebido na reconsulta).', actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
      });
      await this.deps.cancellation?.onCancelled(tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, { fiscalDocumentId: row.id, reason: 'nota_cancelada', protocol: cancelProof?.protocol ?? null, cancelledAt });
    }
    // F4-E4: devolução que ACABA de ser autorizada (nunca a volta de cancelamento_pendente) avisa a F3 na mesma transação.
    if (updated.status === 'autorizada' && !AUTHORIZED_FAMILY.includes(row.status) && updated.purpose === 'devolucao') {
      await this.deps.returnEffects?.onReturnAuthorized(tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, toFiscalDocumentView(updated));
    }
    // F4-H3: o fato fiscal vira AccountingEvent na MESMA transação (autorizada — a devolução também — e cancelada).
    if (updated.status === 'autorizada' && !AUTHORIZED_FAMILY.includes(row.status)) {
      await this.deps.accounting?.onDocumentAuthorized(tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, updated, ctx);
    }
    if (becameCancelled) {
      await this.deps.accounting?.onDocumentCancelled(tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }, { ...updated, cancelledAt: updated.cancelledAt ?? cancelledAt }, ctx);
    }
    return updated;
  }

  /* ---------------------------------------------- reconsulta ---------------------------------------------- */

  /** Reconsulta pedida na tela (fiscal: editar). Só consulta; nota final volta como está. */
  async refresh(ctx: FiscalActorContext, documentId: string): Promise<FiscalDocumentV2> {
    const row = await this.deps.backend.transaction(ctx, (tx) => this.repository.findById(tx, ctx, documentId, ctx.ownOnly ? ctx.actorId : undefined));
    if (!row) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
    if (!isPendingFiscalStatus(row.status)) return toFiscalDocumentView(row);
    const { updated, sent } = await this.consultAndApply(ctx, row);
    if (sent.error && sent.error.code === 'FISCAL_PROVIDER_NOT_CONNECTED') throw sent.error;
    if (sent.error) throw new FiscalIssuanceError('FISCAL_PROVIDER_UNAVAILABLE', undefined, { providerCode: sent.error.code });
    return toFiscalDocumentView(updated);
  }

  /** Worker `reconsulta-fiscal`: notas pendentes vencidas da empresa, uma consulta por vez. */
  async recheckDue(scope: FiscalScope, options: { audit: FiscalSystemAudit; limit?: number }): Promise<FiscalRecheckReport> {
    const ctx: FiscalActorContext = {
      ...scope, actorId: SYSTEM_ACTOR, actorKind: 'sistema', ownOnly: false, audit: (event, tx) => options.audit(scope, event, tx),
    };
    const due = await this.deps.backend.transaction(scope, (tx) => this.repository.dueForRecheck(tx, scope, this.now(), options.limit ?? 25));
    const report: FiscalRecheckReport = { processed: 0, failed: 0, alerted: 0 };
    // FIX-CODEX-O6 (C9): devoluções de cota que ficaram para trás (queda ou billing fora do ar depois do commit).
    await this.settleQuotaRefunds(scope, SYSTEM_ACTOR);
    for (const row of due) {
      try {
        const { updated, sent } = await this.consultAndApply(ctx, row);
        if (sent.error) report.failed += 1;
        else report.processed += 1;
        if (updated.recheck.alertAt !== null && row.recheck.alertAt === null) report.alerted += 1;
      } catch (error) {
        report.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.recheck_failed', documentId: row.id, code: (error as { code?: string }).code }, 'reconsulta da nota falhou');
      }
    }
    return report;
  }

  private async consultAndApply(ctx: FiscalActorContext, row: FiscalDocumentRow): Promise<{ updated: FiscalDocumentRow; sent: SendResult }> {
    // FIX-CODEX-O6 (C1): com o POST possivelmente em voo, nada é perguntado nem gravado: a resposta do POST é quem decide; a
    // rotina reconsulta a mesma referência depois do prazo da reserva.
    if (isSendInFlight(row, this.now())) return { updated: row, sent: { notReached: false } };
    let sent: SendResult;
    try {
      const resolved = await this.deps.providers.forDocument(ctx, row);
      sent = {
        outcome: await resolved.client.consult(resolved.context, { type: row.type, reference: row.reference }), notReached: false,
        connectionRef: resolved.context.credential.connectionRef ?? null,
      };
      // FIX-O16 (I-3): o documento ainda "autorizado" não tira a nota do cancelamento pendente; só a recusa EXPLÍCITA do evento.
      if (row.status === 'cancelamento_pendente' && sent.outcome?.status === 'autorizada' && resolved.client.cancellationEvent) {
        // Sem resposta do evento: fica pendente (falha fechada). FIX-O18 (R4): avisa no log, só com o código. FIX-O21 (V1): com a chave
        // do evento do PEDIDO ATUAL (reconstruída do pedido gravado na nota): recusa de um pedido antigo não devolve a nota a
        // autorizada; sem o pedido gravado não há chave, e nenhuma recusa vale (fica pendente).
        const eventKey = row.cancelRequestHash ? cancellationEventKey(row.cancelRequestHash, row.recheck.pendingSince) : undefined;
        sent.cancelEvent = await resolved.client.cancellationEvent(resolved.context, {
          type: row.type, reference: row.reference, ...(eventKey === undefined ? {} : { eventKey }),
        }).catch((error: unknown) => {
          this.deps.logger?.error({ event: 'fiscal.recheck.cancellation_event_unavailable', documentId: row.id, code: capabilityErrorCode(error) },
            'aviso: não foi possível ler o evento de cancelamento no emissor agora; a nota continua com o cancelamento pendente');
          return null;
        });
      }
    } catch (error) {
      sent = providerFailure(error);
    }
    const updated = await this.deps.backend.transaction(ctx, async (tx) => {
      const current = await this.repository.findById(tx, ctx, row.id);
      if (!current) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      // Outra reconsulta gravou antes: vale a dela (nada de atropelar).
      if (current.rowVersion !== row.rowVersion) return current;
      const applied = await this.applyResult(tx, ctx, current, sent, 'consulta');
      const changed = applied.status !== current.status;
      const alerted = applied.recheck.alertAt !== null && current.recheck.alertAt === null;
      if (ctx.actorKind === 'pessoa' || changed || alerted) {
        await ctx.audit({
          action: alerted ? 'fiscal.issue.recheck_alert' : 'fiscal.issue.refresh', resource: 'fiscal_document', recordId: row.id,
          summary: alerted ? 'Nota sem resposta definitiva do emissor em 72 horas.' : `Reconsulta: ${current.status} → ${applied.status}.`,
          before: { status: current.status }, after: { status: applied.status },
        }, tx);
      }
      return applied;
    });
    if (updated.status !== row.status && (updated.status === 'autorizada' || updated.status === 'cancelada')) await this.archiveAfter(ctx, updated.id);
    // A-02: o emissor não tem a nota (nunca chegou): como no "não saiu" do envio, a cota volta (obrigação gravada na transação, C9).
    if (updated.status === 'erro_envio' && row.status !== 'erro_envio') await this.settleQuotaRefunds({ tenantId: ctx.tenantId, companyId: ctx.companyId }, ctx.actorId, updated.id);
    return { updated, sent };
  }

  /* ---------------------------------------------- leitura ---------------------------------------------- */

  async list(ctx: FiscalActorContext, query: FiscalDocumentListQuery): Promise<FiscalDocumentList> {
    const result = await this.deps.backend.transaction(ctx, (tx) => this.repository.list(tx, ctx, query, ctx.ownOnly ? ctx.actorId : undefined));
    return { items: result.rows.map(toFiscalDocumentView), total: result.total, counters: result.counters };
  }

  async get(ctx: FiscalActorContext, id: string): Promise<FiscalDocumentV2 & { timeline: FiscalDocumentEvent[] }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.repository.findById(tx, ctx, id, ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      return { ...toFiscalDocumentView(row), timeline: await this.repository.listEvents(tx, ctx, row.id) };
    });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Auxiliares
 * ---------------------------------------------------------------------------------------------- */

type SendResult = {
  outcome?: ProviderOutcome; error?: { code: string; message: string; statusCode?: number } & Error; notReached: boolean;
  /** Ficou parado antes do envio, e por isso não saiu. */
  expired?: true;
  /** K4I: o emissor já tem esta referência com outro conteúdo. */
  conflict?: true;
  /** F4-FIX-DS-D (item 7): identidade da conexão usada na consulta. */
  connectionRef?: string | null;
  /**
   * FIX-O16 (I-3): nota em `cancelamento_pendente` e a consulta do DOCUMENTO diz "autorizada": a situação do EVENTO de cancelamento
   * (`client.cancellationEvent`). `undefined`/`null` = sem informação explícita (a nota fica pendente).
   */
  cancelEvent?: ProviderEventOutcome | null;
};

/** "Nunca saiu" dito pelo emissor na consulta: não encontrado (404 inequívoco) ou `erro_envio` explícito do open_notas_br. */
function neverIssuedClaim(row: FiscalDocumentRow, outcome: ProviderOutcome): 'consulta_nao_localizada' | 'consulta_nao_enviada' | null {
  if (isProviderNotFound(outcome)) return 'consulta_nao_localizada';
  if (isProviderNotSent(row.providerId, outcome)) return 'consulta_nao_enviada';
  return null;
}

/** K4I: o emissor a tem e ela terminou sem nota (recusada ou não transmitida): é o que ele aceita substituir. */
function endedAtIssuer(providerId: FiscalProviderId, said: ProviderOutcome): boolean {
  return said.status === 'rejeitada' || said.status === 'denegada' || isProviderNotSent(providerId, said);
}

/** A consulta foi pela mesma conexão/credencial do envio? Sem a identidade de um dos lados, não se sabe: não. */
function isSameConnection(row: FiscalDocumentRow, sent: SendResult): boolean {
  const sentWith = row.providerConnectionRef ?? null;
  return sentWith !== null && typeof sent.connectionRef === 'string' && sent.connectionRef === sentWith;
}

function providerFailure(error: unknown): SendResult {
  // K4I: ter a referência com outro conteúdo é ter a nota: nunca "não saiu".
  if (isOpenNotasV2Error(error) && error.providerCode === 'IDEMPOTENCIA_CONFLITO') return { error, notReached: false, conflict: true };
  if (isProviderError(error)) return { error, notReached: !mayHaveReachedProvider(error.code) };
  // Erro inesperado do adaptador (bug, resposta ilegível): trata como "pode ter saído".
  const wrapped = Object.assign(new Error('Falha inesperada ao falar com o emissor fiscal.'), { code: 'FISCAL_PROVIDER_UNEXPECTED_ERROR' });
  return { error: wrapped, notReached: false };
}

function pickProof(row: FiscalDocumentRow): Proof {
  return {
    accessKey: row.accessKey, number: row.number, series: row.series, verificationCode: row.verificationCode, protocol: row.protocol,
    authorizedAt: row.authorizedAt, processedAt: row.processedAt, authorityStatusCode: row.authorityStatusCode, authorityEnvironment: row.authorityEnvironment,
  };
}

/** Agenda da reconsulta: 1, 2, 5, 15, 60 min e de hora em hora; alerta e para em 72 h do início da pendência. */
function scheduleFor(row: FiscalDocumentRow, status: CanonicalFiscalStatus, at: Date, checked: boolean) {
  const lastCheckedAt = checked ? at.toISOString() : row.recheck.lastCheckedAt;
  if (!isPendingFiscalStatus(status)) {
    return { pendingSince: null, nextCheckAt: null, checkCount: row.recheck.checkCount, alertAt: null, lastCheckedAt };
  }
  const entering = !isPendingFiscalStatus(row.status);
  const pendingSince = entering || row.recheck.pendingSince === null ? at.toISOString() : row.recheck.pendingSince;
  const base = entering ? 0 : row.recheck.checkCount;
  const checkCount = checked ? base + 1 : base;
  if (row.recheck.alertAt !== null) return { pendingSince, nextCheckAt: null, checkCount, alertAt: row.recheck.alertAt, lastCheckedAt };
  if (checked && at.getTime() - Date.parse(pendingSince) >= RECHECK_ALERT_AFTER_MS) {
    return { pendingSince, nextCheckAt: null, checkCount, alertAt: at.toISOString(), lastCheckedAt };
  }
  return { pendingSince, nextCheckAt: new Date(at.getTime() + nextRecheckDelayMs(checkCount)).toISOString(), checkCount, alertAt: null, lastCheckedAt };
}

function assertType(type: unknown): asserts type is FiscalDocumentType {
  if (isDocumentKind(type)) return;
  if (isFiscalDocumentModel(type) && !hasEngine(type)) throw new FiscalIssuanceError('FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE', undefined, { type });
  throw new FiscalIssuanceError('FISCAL_DOCUMENT_TYPE_INVALID');
}

function assertCommon(previewHash: string, idempotencyKey: string): void {
  if (typeof previewHash !== 'string' || !PREVIEW_HASH_PATTERN.test(previewHash)) throw new FiscalIssuanceError('FISCAL_PREVIEW_STALE');
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 16 || idempotencyKey.length > 128) {
    throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_CONFLICT', 'Chave de envio inválida: use de 16 a 128 caracteres.');
  }
}

/**
 * F4-PEND-SRV (item 6): o prefixo `auto:` (AUTO_ISSUE_KEY_PREFIX) é do consumidor da emissão automática — o sistema, com a
 * autorização permanente do dono. Emissão de pessoa (venda, contrato, PDV, manual) e nova tentativa recusam antes de tudo.
 */
function assertKeyNotReserved(idempotencyKey: string, automatic: boolean): void {
  if (!automatic && idempotencyKey.trim().toLowerCase().startsWith(AUTO_ISSUE_KEY_PREFIX)) throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_KEY_RESERVED');
}

/** Trilha sem dado de cliente nem segredo: só o que identifica a nota. */
function auditView(row: FiscalDocumentRow): Record<string, unknown> {
  return {
    type: row.type, purpose: row.purpose, origin: row.origin, attempt: row.attempt, reference: row.reference, replacesReference: row.replacesReference,
    establishmentId: row.establishmentId, providerId: row.providerId, environment: row.environment, calculationId: row.calculationId,
    totals: row.totals, standingApprovalId: row.standingApprovalId,
  };
}
