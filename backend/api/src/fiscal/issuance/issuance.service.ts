/**
 * F4-D4: emissão do documento fiscal v2 a partir da operação de origem (REQ-F4-001…005, 030, 031, 032; adendo DEC-69:
 * REQ-F4-102/103). Regras que não dependem de HTTP; quem pode o quê é decidido na rota (`plugins/fiscal-documents.ts`).
 *
 * Fluxo de `issue` (Plano D4):
 *   T1 (transação da empresa): chave de idempotência (mesma chave + mesmo pedido = a mesma nota, sem gastar cota;
 *      outro pedido = 409) → lê a origem no servidor → "só os seus" → nota viva da origem? 409 com o id → compõe
 *      (perfil, regras, cálculo e corpo do provedor: C3/C4) → confere o `previewHash` (senão 409 FISCAL_PREVIEW_STALE)
 *      → grava o snapshot do cálculo (C1) → escolhe o provedor (D5) → reserva a nota `enviando` com referência
 *      determinística por tentativa → gasta a cota → trilha `fiscal.issue.reserve`.
 *   Fora de transação: chama o provedor (nunca segura conexão de banco durante a rede).
 *   T2: estado pelo resultado, com a prova do modelo conferida DE NOVO aqui (o banco confere uma terceira vez) →
 *      evento `emissao` → `fiscal_audit_events` → trilha `fiscal.issue.result`. "Não saiu" → `erro_envio` e a cota volta;
 *      "pode ter saído" (timeout, conexão caída, erro inesperado) → `situacao_incerta`, reconsulta antes de qualquer
 *      reenvio (o worker reconsulta; reenviar é tentativa nova, só depois de rejeição).
 *
 * Tentativa nova (`retryAfterRejection`): só da ÚLTIMA tentativa, e só se ela foi rejeitada, denegada ou não saiu.
 * Documento novo com `attempt + 1`, referência nova e `substitui_referencia` = a anterior (enviado ao provedor em
 * `replacesReference`, ONB-021, PEND-51).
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

import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import {
  FISCAL_MODEL_INFO,
  accessKeyMatchesModel,
  hasEngine,
  isFiscalDocumentModel,
  isNfseNacionalKeyShape,
} from '../../../../shared/src/fiscal-document-models.js';
import { cancellationProofFromOutcome } from '../events/cancellation-proof.js';
import { contingencyTransitionEvent, keepsProviderRequest, sameReferenceResendMessage, sameReferenceResendReason } from '../events/contingency.js';
import { isDocumentKind, isProviderError, mayHaveReachedProvider } from '../providers/index.js';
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
  RECHECK_ALERT_AFTER_MS,
  RECHECK_STUCK_RESERVATION_MS,
  canTransition,
  isPendingFiscalStatus,
  isProviderNotFound,
  isProviderNotSent,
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
  FiscalDocumentComposer,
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
  FiscalProviderResolver,
  FiscalReturnEffectsPort,
  FiscalScope,
  ResolvedFiscalProvider,
} from './fiscal-document.types.js';
import type { CancellationEventProof } from '../events/cancellation-proof.js';
import type { ProviderRequestVault } from './provider-request-vault.js';
import type { FiscalOriginRef, ManualFiscalDraft } from './manual-origin.js';
import type { ProviderOutcome } from '../providers/index.js';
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
   * F4-E5: cofre do corpo da 1ª transmissão (cifrado; só o reenvio com a mesma referência abre). Sem cofre, nada é guardado e
   * a reemissão de uma nota que não chegou vira tentativa nova.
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
export type FiscalRecheckReport = { processed: number; failed: number; alerted: number };
export type FiscalSystemAudit = (scope: FiscalScope, event: FiscalAuditEventInput, tx: unknown) => Promise<void>;

const SYSTEM_ACTOR = 'sistema:reconsulta-fiscal';
const MAX_PROVIDER_STATUS = 100;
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

function environmentMatches(row: Pick<FiscalDocumentRow, 'environment'>, tpAmb: Proof['authorityEnvironment']): boolean {
  if (tpAmb === null) return true;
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
  if (outcome.environment !== row.environment || outcome.authority !== row.authority || !environmentMatches(row, proof.authorityEnvironment)) {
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
    sameReferenceResend: row.providerRequestStored === true && sameReferenceResendReason(row) !== null,
  };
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
    if ('replay' in previous) return this.replayOrConflict(previous.replay, requestHash);
    const row = previous.row;
    if (!isRetryableFiscalStatus(row.status)) throw new FiscalIssuanceError('FISCAL_RETRY_NOT_ALLOWED', undefined, { status: row.status });
    return this.reserveAndSend(ctx, {
      origin: { kind: row.origin.kind, id: row.origin.id, ...(input.manual ? { manual: input.manual } : {}) }, type: row.type,
      establishmentId: row.establishmentId, previewHash: input.previewHash, keyHash, requestHash, standingApprovalId: row.standingApprovalId, retryOf: row,
    });
  }

  private replayOrConflict(existing: FiscalDocumentRow, requestHash: string): FiscalIssueResult {
    if (existing.issueRequestHash !== requestHash) throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_CONFLICT');
    return { document: toFiscalDocumentView(existing), replayed: true };
  }

  private async reserveAndSend(ctx: FiscalActorContext, plan: {
    origin: FiscalOriginRef; type: FiscalDocumentType; establishmentId: string; previewHash: string; keyHash: string; requestHash: string;
    standingApprovalId: string | null; retryOf: FiscalDocumentRow | null;
  }): Promise<FiscalIssueResult> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    let consumed = false;
    let reserved: { row: FiscalDocumentRow; resolved: ResolvedFiscalProvider; document: Readonly<Record<string, unknown>> } | { replay: FiscalDocumentRow };
    // FIX-O15 (item 5 da auditoria): o que o compositor pergunta ao emissor (capacidades por HTTP) é lido ANTES da transação.
    const preflight = this.deps.composer.preflight ? await this.deps.composer.preflight(scope, { type: plan.type, establishmentId: plan.establishmentId }) : undefined;
    try {
      reserved = await this.deps.backend.transaction(scope, async (tx) => {
        const replay = await this.repository.findByIdempotencyKey(tx, scope, plan.keyHash);
        if (replay) return { replay };
        const origin = await this.origins.read(tx, scope, plan.origin, { actorId: ctx.actorId });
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
        const knownAt = this.now();
        const composition = await this.deps.composer.compose(tx, {
          scope, actorId: ctx.actorId, origin, type: plan.type, purpose, establishmentId: plan.establishmentId, knownAt, ...(preflight ? { preflight } : {}),
        });
        if (composition.previewHash !== plan.previewHash) throw new FiscalIssuanceError('FISCAL_PREVIEW_STALE');
        // F4-E5: a última tentativa não chegou (o emissor disse que não a tem): reenvia ESSA nota, mesma referência e corpo.
        const resend = latest ? await this.prepareSameReferenceResend(tx, ctx, latest, plan.previewHash) : null;
        if (resend) {
          await this.deps.quota?.consume(scope);
          consumed = true;
          await ctx.audit({
            action: 'fiscal.issue.resend', resource: 'fiscal_document', recordId: resend.row.id,
            summary: `Nota ${FISCAL_MODEL_INFO[resend.row.type].label} reenviada com a mesma referência (o emissor não a tinha recebido).`,
            before: { status: 'erro_envio' }, after: auditView(resend.row),
          }, tx);
          return resend;
        }
        const calculation = await this.deps.calculations.insert(tx, composition.calculation);
        const resolved = await this.deps.providers.forIssue(scope, { type: plan.type, establishmentId: plan.establishmentId, cityIbge: composition.cityIbge });
        await this.deps.quota?.assertAvailable(scope);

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
        await this.deps.quota?.consume(scope);
        consumed = true;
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
    if ('replay' in reserved) return this.replayOrConflict(reserved.replay, plan.requestHash);

    const { row, resolved } = reserved;
    const sent = await this.send(resolved, row, reserved.document);
    const updated = await this.deps.backend.transaction(scope, async (tx) => {
      // FIX-CODEX-O6 (C1): a nota mudou enquanto o POST estava em voo (reconsulta depois do prazo da reserva): o resultado do
      // POST é reconciliado com a nota como ela está agora, nunca descartado.
      const current = await this.repository.findById(tx, scope, row.id);
      if (!current) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
      const applied = current.rowVersion === row.rowVersion
        ? await this.applyResult(tx, ctx, row, sent, 'emissao')
        : await this.applyLateSendResult(tx, ctx, current, sent);
      await ctx.audit({
        action: 'fiscal.issue.result', resource: 'fiscal_document', recordId: row.id,
        summary: `Resultado do envio: ${applied.status}.`, before: { status: current.status }, after: { status: applied.status, rejection: applied.rejection },
      }, tx);
      return applied;
    });
    if (updated.status === 'erro_envio') await this.settleQuotaRefunds(scope, ctx.actorId, updated.id);
    if (updated.status === 'autorizada') await this.archiveAfter(ctx, updated.id);
    return { document: toFiscalDocumentView(updated), replayed: false };
  }

  /**
   * FIX-CODEX-O6 (C1): resultado de um POST que voltou depois de outra gravação na nota. Ainda `enviando` → vale como o
   * resultado do envio; pendente (`processando`, incerta, contingência) → a resposta do emissor conta como uma consulta da
   * mesma referência (a máquina de estados decide); final ou já autorizada → só fica registrado na linha do tempo e no log.
   */
  private async applyLateSendResult(tx: Tx, ctx: FiscalActorContext, current: FiscalDocumentRow, sent: SendResult): Promise<FiscalDocumentRow> {
    if (current.status === 'enviando' || (isPendingFiscalStatus(current.status) && current.status !== 'cancelamento_pendente')) {
      return this.applyResult(tx, ctx, current, sent, 'emissao');
    }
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
    return current;
  }

  /**
   * F4-E5: a nota `erro_envio` volta a `enviando` para ser reenviada com a MESMA referência e o MESMO corpo, só quando: o
   * emissor disse que não a tem (ou que a autoridade não a recebeu), a prévia confirmada é a mesma da nota, o corpo da 1ª
   * transmissão está guardado e a conexão do emissor é a mesma do envio. Fora disso, `null`: segue a tentativa nova.
   */
  private async prepareSameReferenceResend(
    tx: Tx, ctx: FiscalActorContext, latest: FiscalDocumentRow, previewHash: string,
  ): Promise<{ row: FiscalDocumentRow; resolved: ResolvedFiscalProvider; document: Readonly<Record<string, unknown>> } | null> {
    const reason = sameReferenceResendReason(latest);
    if (reason === null || latest.previewHash !== previewHash || latest.providerRequestStored !== true) return null;
    if (!canTransition(latest.status, 'enviando', 'reenvio_mesma_referencia')) return null;
    const sealed = this.deps.requestVault ? await this.repository.findProviderRequest(tx, ctx, latest.id) : null;
    const document = sealed && this.deps.requestVault ? this.deps.requestVault.open(ctx, latest.id, sealed) : null;
    if (!document) return null;
    const resolved = await this.deps.providers.forDocument(ctx, latest);
    const connectionRef = resolved.context.credential.connectionRef ?? null;
    if (latest.providerConnectionRef == null || connectionRef !== latest.providerConnectionRef) return null;
    await this.deps.quota?.assertAvailable(ctx);
    const at = this.now();
    const updated = await this.repository.applyOutcome(tx, ctx, latest.id, latest.rowVersion, {
      status: 'enviando', providerStatus: 'enviando', providerHttpStatus: 0, providerResponse: {}, ...EMPTY_PROOF, rejection: null,
      pendingSince: at.toISOString(), nextCheckAt: new Date(at.getTime() + RECHECK_STUCK_RESERVATION_MS).toISOString(), checkCount: 0, alertAt: null,
      lastCheckedAt: latest.recheck.lastCheckedAt,
    }, at);
    if (!updated) throw new FiscalIssuanceError('FISCAL_DOCUMENT_CONCURRENT_UPDATE');
    await this.repository.appendEvent(tx, ctx, {
      documentId: latest.id, kind: 'reenvio', result: 'processando', statusBefore: latest.status, statusAfter: 'enviando', protocol: null,
      providerStatus: null, httpStatus: null, errorCode: null, message: sameReferenceResendMessage(reason), actorId: ctx.actorId, actorKind: ctx.actorKind,
      occurredAt: at.toISOString(),
    });
    return { row: updated, resolved, document };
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
  private async send(resolved: ResolvedFiscalProvider, row: FiscalDocumentRow, document: Readonly<Record<string, unknown>>): Promise<SendResult> {
    // `replacesReference` (ONB-021, `substitui_referencia`): o adaptador v2 do open_notas_br (D3b) lê este campo.
    const request: Parameters<ResolvedFiscalProvider['client']['issue']>[1] & { replacesReference: string | null } = {
      type: row.type, reference: row.reference, document, replacesReference: row.replacesReference,
    };
    try {
      return { outcome: await resolved.client.issue(resolved.context, request), notReached: false };
    } catch (error) {
      return providerFailure(error);
    }
  }

  /** Grava o resultado (envio ou consulta) com a máquina de estados; transição proibida mantém o estado e registra. */
  private async applyResult(tx: Tx, ctx: FiscalActorContext, row: FiscalDocumentRow, sent: SendResult, kind: 'emissao' | 'consulta'): Promise<FiscalDocumentRow> {
    const at = this.now();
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

    if (sent.outcome) {
      const normalized = normalizeOutcome(row, sent.outcome);
      // F4-E1: `cancelada` só com a prova do EVENTO de cancelamento do modelo (conferida de novo aqui); sem ela,
      // `cancelamento_pendente` e a reconsulta continua (nunca `cancelledAt` sem protocolo).
      if (normalized.status === 'cancelada') {
        cancelProof = cancellationProofFromOutcome(row.type, sent.outcome);
        if (!cancelProof) normalized.status = 'cancelamento_pendente';
      }
      providerStatus = sent.outcome.providerStatus.slice(0, MAX_PROVIDER_STATUS);
      providerHttpStatus = Number.isSafeInteger(sent.outcome.httpStatus) ? sent.outcome.httpStatus : 0;
      providerResponse = boundedResponse(sent.outcome.raw);
      if (claim !== null && !sameConnection) {
        result = 'falha';
        errorCode = 'FISCAL_CONSULT_OTHER_CONNECTION';
        message = 'O emissor respondeu que não tem esta nota (ou que ela não saiu), mas a consulta não foi feita pela mesma conexão '
          + '(conta e credencial) usada no envio: a situação foi mantida. Confira na conta do emissor usada no envio.';
      } else if (canTransition(row.status, normalized.status, cause)) {
        status = normalized.status;
        proof = AUTHORIZED_FAMILY.includes(row.status) ? pickProof(row) : normalized.proof;
        rejection = normalized.rejection;
        result = eventResultOf(status);
        message = rejection?.message ?? null;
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
        providerStatus = sent.notReached ? 'nao_enviado' : 'sem_resposta';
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
      // F4-E5 (retenção LGPD): fora da incerteza (e fora do erro_envio que pede o reenvio), o corpo guardado sai junto.
      ...(row.providerRequestStored === true && !keepsProviderRequest({ status, providerStatus, providerResponse }) ? { clearProviderRequest: true } : {}),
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
  /** F4-FIX-DS-D (item 7): identidade da conexão usada na consulta. */
  connectionRef?: string | null;
};

/** "Nunca saiu" dito pelo emissor na consulta: não encontrado (404 inequívoco) ou `erro_envio` explícito do open_notas_br. */
function neverIssuedClaim(row: FiscalDocumentRow, outcome: ProviderOutcome): 'consulta_nao_localizada' | 'consulta_nao_enviada' | null {
  if (isProviderNotFound(outcome)) return 'consulta_nao_localizada';
  if (isProviderNotSent(row.providerId, outcome)) return 'consulta_nao_enviada';
  return null;
}

/** A consulta foi pela mesma conexão/credencial do envio? Sem a identidade de um dos lados, não se sabe: não. */
function isSameConnection(row: FiscalDocumentRow, sent: SendResult): boolean {
  const sentWith = row.providerConnectionRef ?? null;
  return sentWith !== null && typeof sent.connectionRef === 'string' && sent.connectionRef === sentWith;
}

function providerFailure(error: unknown): SendResult {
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
