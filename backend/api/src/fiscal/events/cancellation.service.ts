/**
 * F4-E1: cancelamento do documento fiscal v2 só com o protocolo do EVENTO (REQ-F4-006, REQ-F4-031; adendo DEC-69:
 * REQ-F4-110 prazo do CT-e). Corrige o defeito herdado do caminho antigo (`fiscal-focus.service.ts:356-372`, que grava
 * `cancelledAt = now` com qualquer 2xx; o corte do caminho antigo é da L1).
 *
 * Ação sensível (regra 6): pessoa com `fiscal: excluir` (a rota decide antes do corpo), prévia (`preview`) e confirmação
 * vinculada ao `previewHash`, justificativa do leiaute (xJust, 15–255 caracteres), chave de idempotência.
 *
 * `cancel`:
 *   T1 (empresa): idempotência (mesma chave + mesmo pedido = o mesmo resultado, sem falar de novo com o emissor; outra chave
 *      com outro pedido numa nota já em cancelamento, ou a mesma chave com outro pedido / em outra nota → 409
 *      FISCAL_CANCEL_IDEMPOTENCY_CONFLICT) → só de `autorizada` (senão 409 FISCAL_CANCEL_NOT_ALLOWED; MDF-e encerrado também)
 *      → prazo da fonte (`event-deadlines.ts`; vencido → 409 FISCAL_CANCEL_DEADLINE_PASSED com prazo, fonte e orientação;
 *      sem fonte → não bloqueia) → `previewHash` (senão 409 FISCAL_CANCEL_PREVIEW_STALE).
 *   Provedor e ambiente QUE EMITIRAM (`forDocument`, D5) e capacidade de cancelar o modelo.
 *   T2: `autorizada` → `cancelamento_pendente` com os hashes do pedido e a reconsulta agendada; trilha `fiscal.cancel.request`.
 *       F7-FILA-EXTERNA: na mesma transação o pedido entra na fila (`event-sends.ts`). Quem tem a vez manda: a tela, ou a rotina `eventos-de-nota` quando
 *       quem pediu foi uma IA, quando o processo caiu ou quando o emissor não respondeu. Da segunda vez em diante consulta a nota antes.
 *   Fora de transação: `cancel` no provedor (nunca segura conexão durante a rede).
 *   T3: pelo resultado —
 *     - evento registrado + nota cancelada + PROVA DO EVENTO do modelo (`cancellation-proof.ts`) → `cancelada`, com
 *       `cancelledAt` = registro do evento, evento `cancelamento` com o protocolo, efeitos (H4: retenções revertidas; o
 *       título NÃO é cancelado — ADR-0006 §2.4) na mesma transação; depois, o gancho de arquivo (G1) guarda o XML do evento;
 *     - recusa da autoridade → volta a `autorizada`, evento `cancelamento` `rejeitado` com o motivo → 422 FISCAL_CANCEL_REJECTED;
 *     - não chegou ao emissor → volta a `autorizada` e limpa o pedido (a mesma chave pode tentar de novo) → 503;
 *     - qualquer outra coisa (2xx sem protocolo, processando, tempo esgotado) → fica `cancelamento_pendente` e o worker
 *       `reconsulta-fiscal` (D4) conclui com a prova do evento.
 * Trilha `fiscal.cancel.*` na mesma transação. Relógio injetado. Nada de justificativa ou chave em claro na trilha.
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { toFiscalDocumentView } from '../issuance/issuance.service.js';
import { PREVIEW_HASH_PATTERN, UUID_PATTERN, idempotencyKeyHash, sha256Hex } from '../issuance/reference.js';
import { RECHECK_STUCK_RESERVATION_MS, canTransition, nextRecheckDelayMs } from '../issuance/state-machine.js';
import { cancellationEventKey, isProviderError, mayHaveReachedProvider } from '../providers/index.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { cancellationProofFromEvent, cancellationProofFromOutcome } from './cancellation-proof.js';
import { CANCELAMENTO_PRAZOS, MDFE_CLOSED_SOURCE, evaluateCancellationDeadline } from './event-deadlines.js';
import { askLater, assertEventRepeatable, lateFor } from './event-sends.js';

import type { FiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import type {
  CanonicalFiscalStatus,
  FiscalActorContext,
  FiscalArchiveAfterTransitionPort,
  FiscalCancellationEffectsPort,
  FiscalDocumentEventResult,
  FiscalDocumentOutcomePatch,
  FiscalDocumentRow,
  FiscalDocumentV2,
  FiscalProviderResolver,
  FiscalScope,
  ResolvedFiscalProvider,
} from '../issuance/fiscal-document.types.js';
import type { ProviderEventOutcome } from '../providers/index.js';
import type { CancellationEventProof } from './cancellation-proof.js';
import type { CancellationRule, DeadlineRules } from './event-deadlines.js';
import type { FiscalEventQueue, FiscalEventTurn } from './event-sends.js';
import type { OutsideOutcome } from '../../outside-sends/outside-sends.js';
import type { FiscalAccountingPort } from '../../accounting-events/fiscal-accounting.recorder.js';

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_DOCUMENT_NOT_FOUND: { status: 404, message: 'Nota fiscal não encontrada nesta empresa. Confira a lista de notas.' },
  FISCAL_CANCEL_NOT_ALLOWED: {
    status: 409,
    message: 'Só dá para cancelar uma nota autorizada. Nota rejeitada, em processamento ou já cancelada não é cancelada de novo.',
  },
  FISCAL_CANCEL_DEADLINE_PASSED: {
    status: 409,
    message: 'O prazo legal para cancelar esta nota já passou. Siga a orientação indicada (devolução, estorno ou encerramento, conforme o modelo).',
  },
  FISCAL_CANCEL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta nota já tem um pedido de cancelamento com outros dados (ou esta chave já foi usada em outro pedido). Atualize a tela e confira a situação da nota.',
  },
  FISCAL_CANCEL_PREVIEW_STALE: {
    status: 409,
    message: 'A nota mudou depois da prévia do cancelamento. Abra a prévia de novo, confira o prazo e confirme.',
  },
  FISCAL_CANCEL_JUSTIFICATION_INVALID: {
    status: 400,
    message: 'A justificativa do cancelamento precisa ter de 15 a 255 caracteres, sem caracteres de controle.',
  },
  FISCAL_CANCEL_KEY_INVALID: { status: 400, message: 'Chave de envio inválida: use de 16 a 128 caracteres.' },
  FISCAL_CANCEL_CAPABILITY_UNAVAILABLE: {
    status: 409,
    message: 'O emissor que autorizou esta nota não faz cancelamento deste modelo. Nada foi enviado.',
  },
  FISCAL_CANCEL_CONCURRENT_UPDATE: { status: 409, message: 'A nota mudou enquanto o DZ23 pedia o cancelamento. Atualize a tela para ver a situação mais recente.' },
  FISCAL_CANCEL_REJECTED: { status: 422, message: 'A autoridade recusou o cancelamento. A nota continua autorizada.' },
  FISCAL_CANCEL_NOT_SENT: {
    status: 503,
    message: 'O pedido de cancelamento não chegou à autoridade (o emissor não recebeu ou recusou antes de transmitir). A nota continua autorizada; confira a conexão fiscal e tente de novo.',
  },
} as const;

export type FiscalCancellationErrorCode = keyof typeof ERRORS;
export const FISCAL_CANCELLATION_ERROR_CODES = Object.keys(ERRORS) as FiscalCancellationErrorCode[];

export function fiscalCancellationErrorStatus(code: FiscalCancellationErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalCancellationError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalCancellationErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalCancellationError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export interface FiscalCancellationPreview {
  allowed: boolean;
  /** Por que não dá (quando `allowed` é false). */
  reason?: string;
  code?: FiscalCancellationErrorCode;
  /** Último instante para pedir (ISO); `null` = sem prazo com fonte (o DZ23 não bloqueia). */
  deadline: string | null;
  /** Ato/manual de onde veio o prazo. */
  deadlineSource: string;
  /** Explicação para a tela quando não há prazo conferido ("o prazo depende da prefeitura"). */
  deadlineNote: string | null;
  consequences: string[];
  /** F4-SRV-TELAS (C5): o cancelamento homologado pode ser desfeito? Nunca (o evento registrado na autoridade é final). */
  reversible: false;
  /** Frase para a tela, com o que fazer se a venda continuar valendo. */
  reversibility: string;
  previewHash: string;
}

export interface FiscalCancelInput {
  justification: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface FiscalCancellationLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface FiscalCancellationServiceDeps<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  /** Roteador da D5: o cancelamento vai SEMPRE ao provedor e ambiente que emitiram. */
  providers: FiscalProviderResolver;
  clock: { now(): Date };
  rules?: DeadlineRules;
  /** G1: guarda o XML do evento depois de `cancelada` (fora da transação; nunca lança). */
  archive?: FiscalArchiveAfterTransitionPort;
  /** H4 (ADR-0006 §2.4): reversão das retenções na mesma transação. Cancelar a nota NÃO cancela o título. */
  effects?: FiscalCancellationEffectsPort;
  /** F4-H3: estorno do AccountingEvent da nota cancelada, na MESMA transação. */
  accounting?: FiscalAccountingPort;
  logger?: FiscalCancellationLogger;
  /** A fila do que sai (com Postgres, sempre). Sem ela, o pedido é mandado direto, sem rotina que retome. */
  queue?: FiscalEventQueue<Tx>;
}

/** Interface do plano (F4-E1). */
export interface FiscalCancellationServicePort {
  preview(ctx: FiscalActorContext, documentId: string): Promise<FiscalCancellationPreview>;
  cancel(ctx: FiscalActorContext, documentId: string, input: FiscalCancelInput): Promise<FiscalCancelResult>;
}

/** `cancellationAlreadyRequested`: já havia um pedido de cancelamento em conferência. Esta chamada não mandou nada. */
export type FiscalCancelResult = FiscalDocumentV2 & { cancellationAlreadyRequested?: true };

const JUSTIFICATION_MIN = 15;
const JUSTIFICATION_MAX = 255;
// eslint-disable-next-line no-control-regex -- recusa caracteres de controle na justificativa (xJust do leiaute).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const MAX_MESSAGE = 500;

const CONSEQUENCES: readonly string[] = Object.freeze([
  'A nota só passa a "cancelada" quando o emissor devolver o protocolo do evento de cancelamento. Até lá ela aparece como "cancelamento pendente" e o DZ23 consulta de novo sozinho.',
  'O título no financeiro não é cancelado: a venda pode ser faturada de novo. Avalie o título à parte.',
  'As retenções desta nota são desfeitas quando o cancelamento for homologado.',
  'O XML do evento de cancelamento fica guardado junto da nota.',
]);

/** F4-SRV-TELAS (C5): o evento de cancelamento registrado é definitivo; não há evento que o desfaça. */
const IRREVERSIBLE = 'O cancelamento não pode ser desfeito depois de homologado. Se a venda continuar valendo, será preciso emitir uma nota nova.';

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

type Evaluation =
  | { allowed: true; deadline: string | null; rule: CancellationRule }
  | { allowed: false; code: FiscalCancellationErrorCode; reason: string; details: Record<string, unknown>; deadline: string | null; rule: CancellationRule };

export class FiscalCancellationService<Tx = unknown> implements FiscalCancellationServicePort {
  constructor(private readonly deps: FiscalCancellationServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  /* ---------------------------------------------- prévia ---------------------------------------------- */

  async preview(ctx: FiscalActorContext, documentId: string): Promise<FiscalCancellationPreview> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.find(tx, ctx, documentId);
      const evaluation = await this.evaluate(tx, ctx, row);
      return {
        allowed: evaluation.allowed,
        ...(evaluation.allowed ? {} : { reason: evaluation.reason, code: evaluation.code }),
        deadline: evaluation.deadline,
        deadlineSource: evaluation.rule.source,
        deadlineNote: evaluation.rule.kind === 'sem_prazo' ? evaluation.rule.reason : null,
        consequences: [...CONSEQUENCES],
        reversible: false,
        reversibility: IRREVERSIBLE,
        previewHash: previewHashOf(row, evaluation.deadline),
      };
    });
  }

  /* ---------------------------------------------- cancelamento ---------------------------------------------- */

  async cancel(ctx: FiscalActorContext, documentId: string, input: FiscalCancelInput): Promise<FiscalCancelResult> {
    const justification = assertJustification(input.justification);
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < 16 || input.idempotencyKey.length > 128) {
      throw new FiscalCancellationError('FISCAL_CANCEL_KEY_INVALID');
    }
    if (typeof input.previewHash !== 'string' || !PREVIEW_HASH_PATTERN.test(input.previewHash)) throw new FiscalCancellationError('FISCAL_CANCEL_PREVIEW_STALE');
    const keyHash = idempotencyKeyHash(input.idempotencyKey);
    const requestHash = cancelRequestHash(documentId, justification);
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };

    // T1: idempotência, estado, prazo e prévia (sem gravar nada).
    const checked = await this.deps.backend.transaction(scope, async (tx) => {
      const row = await this.find(tx, ctx, documentId);
      const replay = this.replayOrConflict(row, keyHash, requestHash);
      if (replay) return { replay } as const;
      const other = await this.repository.findByCancelKey(tx, scope, keyHash);
      if (other && other.id !== row.id) throw new FiscalCancellationError('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
      const evaluation = await this.evaluate(tx, ctx, row);
      if (!evaluation.allowed) throw new FiscalCancellationError(evaluation.code, evaluation.reason, evaluation.details);
      if (previewHashOf(row, evaluation.deadline) !== input.previewHash) throw new FiscalCancellationError('FISCAL_CANCEL_PREVIEW_STALE');
      return { row } as const;
    });
    if ('replay' in checked) return replayed(checked.replay);

    // Provedor e ambiente que emitiram (D5); sem conexão → o erro do roteador (nada gravado).
    const resolved = await this.deps.providers.forDocument(scope, checked.row);
    if (!canCancel(resolved, checked.row.type)) throw new FiscalCancellationError('FISCAL_CANCEL_CAPABILITY_UNAVAILABLE');
    assertEventRepeatable(resolved.providerId);

    // T2: autorizada → cancelamento_pendente com o pedido gravado.
    const pending = await this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.repository.findById(tx, scope, documentId);
      if (!current) throw new FiscalCancellationError('FISCAL_DOCUMENT_NOT_FOUND');
      if (current.rowVersion !== checked.row.rowVersion) {
        const replay = this.replayOrConflict(current, keyHash, requestHash);
        if (replay) return { replay } as const;
        throw new FiscalCancellationError('FISCAL_CANCEL_CONCURRENT_UPDATE');
      }
      const at = this.now();
      const updated = await this.transition(tx, current, 'cancelamento_pendente', 'pedido_cancelamento', at, {
        cancelRequest: { keyHash, requestHash },
        pendingSince: at.toISOString(), nextCheckAt: new Date(at.getTime() + RECHECK_STUCK_RESERVATION_MS).toISOString(), checkCount: 0, alertAt: null,
      });
      await ctx.audit({
        action: 'fiscal.cancel.request', resource: 'fiscal_document', recordId: current.id,
        summary: `Pedido de cancelamento da ${FISCAL_MODEL_INFO[current.type].label} enviado ao emissor que a autorizou.`,
        before: { status: current.status }, after: { status: updated.status, providerId: current.providerId, environment: current.environment },
      }, tx);
      const queued = await this.deps.queue?.put(tx, scope, { kind: 'nota_cancelar', recordId: updated.id, sendKey: sendKeyOf(updated), requestedBy: ctx.actorId, replaces: true, request: { justification } });
      if (queued?.busy) throw new FiscalCancellationError('FISCAL_CANCEL_CONCURRENT_UPDATE');
      return { row: updated, ...(queued ? { queued } : {}) } as const;
    });
    if ('replay' in pending) return replayed(pending.replay);
    const turn = pending.queued?.turn ?? null;
    if (pending.queued && !turn) return toFiscalDocumentView(pending.row);

    // FIX-O21 (V1): a chave do evento DESTE pedido (o hash do pedido + o instante gravado em que ele entrou em pendente).
    const sent = await this.send(resolved, pending.row, justification, cancellationEventKey(requestHash, pending.row.recheck.pendingSince), turn);
    const outcome = await this.deps.backend.transaction(scope, (tx) => this.applyResult(tx, ctx, pending.row, sent, turn));
    if (outcome.row.status === 'cancelada') await this.archiveAfter(ctx, outcome.row.id);
    if (outcome.error) throw outcome.error;
    return toFiscalDocumentView(outcome.row);
  }

  /** A rotina `eventos-de-nota`: o que ficou na fila. Lança quando a autoridade recusou ou o pedido não saiu (já gravado). */
  async sendQueued(ctx: FiscalActorContext, turn: FiscalEventTurn): Promise<void> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const row = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.repository.findById(tx, scope, turn.recordId);
      if (found?.status === 'cancelamento_pendente' && sendKeyOf(found) === turn.sendKey) return found;
      // A reconsulta da nota resolveu antes.
      await this.deps.queue!.finish(tx, scope, turn, settledBy(found));
      return null;
    });
    if (!row) return;
    const { justification } = this.deps.queue!.read<{ justification: string }>(scope, turn);
    const resolved = await this.deps.providers.forDocument(scope, row);
    const known = turn.attempts > 1 ? await this.ask(resolved, row) : null;
    const sent = known ?? await this.send(resolved, row, justification, cancellationEventKey(row.cancelRequestHash!, row.recheck.pendingSince), turn);
    // R-F7-89: a repetição recusada (o prazo, por exemplo, venceu nesse meio tempo) não diz nada do primeiro pedido, que pode ter valido. Pergunta de novo: com a
    // prova, cancelada; sem ela, segue em conferência, e só a recusa do próprio pedido (`cancellationEvent`, na reconsulta) devolve a nota a autorizada.
    if (turn.attempts > 1 && sent.event?.status === 'rejeitado') sent.event = (await this.ask(resolved, row))?.event ?? { ...sent.event, status: 'situacao_incerta' };
    const outcome = await this.deps.backend.transaction(scope, (tx) => this.applyResult(tx, ctx, row, sent, turn));
    if (outcome.row.status === 'cancelada') await this.archiveAfter(ctx, outcome.row.id);
    if (outcome.error) throw outcome.error;
  }

  /** A nota no emissor, antes de repetir. `null`: ela segue autorizada, e o mesmo pedido pode ir de novo. Nunca lança. */
  private async ask(resolved: ResolvedFiscalProvider, row: FiscalDocumentRow): Promise<CancelSendResult | null> {
    try {
      const outcome = await resolved.client.consult(resolved.context, { type: row.type, reference: row.reference });
      if (outcome.status === 'autorizada') return null;
      const proof = cancellationProofFromOutcome(row.type, outcome);
      return { notReached: false, event: { documentStatus: outcome.status, raw: outcome.raw, ...(proof
        ? { status: 'registrado', ...(proof.protocol === null ? {} : { protocol: proof.protocol }), ...(proof.registeredAt === null ? {} : { registeredAt: proof.registeredAt }) } : { status: 'situacao_incerta' }) } };
    } catch (error) {
      return { error: Object.assign(new Error('A consulta da nota no emissor falhou.'), { code: isProviderError(error) ? error.code : 'FISCAL_PROVIDER_UNEXPECTED_ERROR' }), notReached: false };
    }
  }

  /* ---------------------------------------------- auxiliares ---------------------------------------------- */

  private async find(tx: Tx, ctx: FiscalActorContext, documentId: string): Promise<FiscalDocumentRow> {
    if (typeof documentId !== 'string' || !UUID_PATTERN.test(documentId)) throw new FiscalCancellationError('FISCAL_DOCUMENT_NOT_FOUND');
    const row = await this.repository.findById(tx, ctx, documentId, ctx.ownOnly ? ctx.actorId : undefined);
    if (!row) throw new FiscalCancellationError('FISCAL_DOCUMENT_NOT_FOUND');
    return row;
  }

  /** Replay (mesmo pedido) ou 409; `null` = pedido novo pode seguir. */
  private replayOrConflict(row: FiscalDocumentRow, keyHash: string, requestHash: string): FiscalDocumentRow | null {
    const storedKey = row.cancelIdempotencyKeyHash ?? null;
    const storedRequest = row.cancelRequestHash ?? null;
    if (storedKey !== null && storedKey === keyHash) {
      if (storedRequest === requestHash) return row;
      throw new FiscalCancellationError('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    }
    if (row.status === 'cancelamento_pendente' || row.status === 'cancelada') {
      // Chave nova com o MESMO pedido: devolve a nota como está; com outro pedido: conflito.
      if (storedRequest !== null && storedRequest === requestHash) return row;
      if (storedRequest !== null) throw new FiscalCancellationError('FISCAL_CANCEL_IDEMPOTENCY_CONFLICT');
    }
    return null;
  }

  private async evaluate(tx: Tx, ctx: FiscalScope, row: FiscalDocumentRow): Promise<Evaluation> {
    const evaluation = evaluateCancellationDeadline(row, this.now(), this.deps.rules ?? CANCELAMENTO_PRAZOS);
    const base = { deadline: evaluation.deadline, rule: evaluation.rule };
    if (row.status !== 'autorizada') {
      return {
        ...base, allowed: false, code: 'FISCAL_CANCEL_NOT_ALLOWED', reason: ERRORS.FISCAL_CANCEL_NOT_ALLOWED.message, details: { status: row.status },
      };
    }
    if (row.type === 'mdfe' && await this.isClosedManifest(tx, ctx, row)) {
      return {
        ...base, allowed: false, code: 'FISCAL_CANCEL_NOT_ALLOWED',
        reason: 'MDF-e encerrado não pode ser cancelado. O manifesto já cumpriu o percurso.', details: { status: row.status, source: MDFE_CLOSED_SOURCE },
      };
    }
    if (evaluation.passed && evaluation.rule.kind === 'horas') {
      return {
        ...base, allowed: false, code: 'FISCAL_CANCEL_DEADLINE_PASSED',
        reason: `O prazo para cancelar esta ${FISCAL_MODEL_INFO[row.type].label} terminou em ${evaluation.deadline}. ${evaluation.rule.guidance ?? ''}`.trim(),
        details: { deadline: evaluation.deadline, hours: evaluation.rule.hours, source: evaluation.rule.source, guidance: evaluation.rule.guidance ?? null },
      };
    }
    return { ...base, allowed: true };
  }

  /** MDF-e encerrado: estado cru do emissor `encerrado` (ONB-030) ou evento de encerramento registrado (M3). */
  private async isClosedManifest(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow): Promise<boolean> {
    if (row.providerStatus === 'encerrado') return true;
    const events = await this.repository.listEvents(tx, scope, row.id);
    return events.some((event) => event.kind === 'encerramento' && (event.result === 'sucesso' || event.result === 'registrado'));
  }

  /**
   * Chama o provedor; nunca lança. `notReached` só quando é certo que o pedido não saiu. FIX-O21 (V1): com a chave do evento deste
   * pedido (a reconsulta só aceita a recusa que trouxer essa chave).
   */
  private async send(resolved: ResolvedFiscalProvider, row: FiscalDocumentRow, justification: string, eventKey: string | undefined, turn: FiscalEventTurn | null = null): Promise<CancelSendResult> {
    const late = lateFor(turn);
    if (late) return late;
    try {
      return {
        event: await resolved.client.cancel(resolved.context, { type: row.type, reference: row.reference, justification, ...(eventKey === undefined ? {} : { eventKey }) }),
        notReached: false,
      };
    } catch (error) {
      if (isProviderError(error)) return { error, notReached: !mayHaveReachedProvider(error.code) };
      return { error: Object.assign(new Error('Falha inesperada ao falar com o emissor fiscal.'), { code: 'FISCAL_PROVIDER_UNEXPECTED_ERROR' }), notReached: false };
    }
  }

  private async applyResult(tx: Tx, ctx: FiscalActorContext, row: FiscalDocumentRow, sent: CancelSendResult, turn: FiscalEventTurn | null = null): Promise<{ row: FiscalDocumentRow; error?: Error }> {
    const at = this.now();
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const current = await this.repository.findById(tx, scope, row.id);
    if (!current) throw new FiscalCancellationError('FISCAL_DOCUMENT_NOT_FOUND');
    // A reconsulta do worker resolveu antes (por exemplo, já `cancelada` com a prova): vale a dela. Se ela só perguntou, o pedido ainda é este.
    if (current.status !== 'cancelamento_pendente' || sendKeyOf(current) !== sendKeyOf(row)) {
      if (turn) await this.deps.queue!.finish(tx, scope, turn, settledBy(current));
      return { row: current };
    }

    const event = sent.event;
    const proof: CancellationEventProof | null = event ? cancellationProofFromEvent(row.type, event) : null;
    const providerStatus = event ? `evento_${event.status}`.slice(0, 100) : row.providerStatus;
    // Quem repete não sabe se o primeiro chegou: "não saiu" só vale para o primeiro.
    const asked = turn !== null && turn.attempts > 1;
    let next: { status: CanonicalFiscalStatus; result: FiscalDocumentEventResult; message: string | null; errorCode: string | null; error?: Error };
    let patch: Partial<FiscalDocumentOutcomePatch>;

    if (proof) {
      const cancelledAt = proof.registeredAt ?? at.toISOString();
      next = { status: 'cancelada', result: 'sucesso', message: 'Cancelamento homologado pela autoridade.', errorCode: null };
      patch = { cancelledAt, pendingSince: null, nextCheckAt: null, alertAt: null };
    } else if (event?.status === 'rejeitado') {
      const code = (event.rejection?.code ?? 'rejeitado').slice(0, 60);
      const message = (event.rejection?.message ?? ERRORS.FISCAL_CANCEL_REJECTED.message).slice(0, MAX_MESSAGE);
      next = {
        status: 'autorizada', result: 'rejeitado', message, errorCode: code,
        error: new FiscalCancellationError('FISCAL_CANCEL_REJECTED', `A autoridade recusou o cancelamento: ${message} A nota continua autorizada.`, { authorityCode: code }),
      };
      // FIX-DS-B (B-04): recusado, o pedido é apagado (como no "não saiu"): repetir a mesma chave pede de novo ao emissor,
      // em vez de devolver a nota autorizada como se fosse o resultado do pedido.
      patch = { cancelRequest: null, pendingSince: null, nextCheckAt: null, alertAt: null };
    } else if (sent.error && sent.notReached && !asked) {
      next = {
        status: 'autorizada', result: 'falha', message: sent.error.message.slice(0, MAX_MESSAGE), errorCode: sent.error.code,
        error: new FiscalCancellationError('FISCAL_CANCEL_NOT_SENT', undefined, { providerCode: sent.error.code }),
      };
      // Não saiu: o pedido é apagado, e a mesma chave pode tentar de novo.
      patch = { cancelRequest: null, pendingSince: null, nextCheckAt: null, alertAt: null };
    } else {
      const uncertain = !event || event.status === 'situacao_incerta';
      next = {
        status: 'cancelamento_pendente', result: uncertain ? 'situacao_incerta' : 'processando', errorCode: sent.error?.code ?? null,
        message: 'O emissor ainda não devolveu o protocolo do evento de cancelamento. O DZ23 consulta de novo sozinho.',
      };
      // Repetir sem resposta não zera a contagem da reconsulta: o aviso de nota parada continua chegando na hora.
      patch = asked ? {} : { pendingSince: current.recheck.pendingSince ?? at.toISOString(), nextCheckAt: new Date(at.getTime() + nextRecheckDelayMs(0)).toISOString(), checkCount: 0, alertAt: null };
    }

    if (turn) {
      const outcome: OutsideOutcome = next.status === 'cancelada' ? { state: 'enviado' }
        : next.status === 'autorizada' ? { state: 'nao_saiu', code: next.result === 'rejeitado' ? 'FISCAL_CANCEL_REJECTED' : sent.error?.code ?? 'FISCAL_CANCEL_NOT_SENT' } : askLater(turn, sent.error?.code);
      // A vez venceu no meio: quem a tomou grava.
      if (!await this.deps.queue!.finish(tx, scope, turn, outcome)) return { row: current };
    }

    const updated = next.status === current.status
      ? await this.write(tx, current, current.status, at, { ...patch, providerStatus })
      : await this.transition(tx, current, next.status, 'resultado_cancelamento', at, { ...patch, providerStatus });
    // Linha do tempo: o evento `cancelamento` com o resultado final do pedido (o pendente fica na trilha e na situação da
    // nota; quem conclui é a reconsulta). Uma linha por resultado conclusivo mantém a sequência igual à do emissor.
    if (next.result === 'sucesso' || next.result === 'rejeitado') {
      await this.repository.appendEvent(tx, scope, {
        documentId: row.id, kind: 'cancelamento', result: next.result, statusBefore: current.status, statusAfter: updated.status,
        protocol: proof?.protocol ?? null, providerStatus, httpStatus: null, errorCode: next.errorCode, message: next.message,
        actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: at.toISOString(),
      });
    }
    await this.repository.recordProviderCall(tx, scope, {
      documentId: row.id, providerId: row.providerId, type: row.type, reference: row.reference, operation: 'cancel',
      outcome: event ? 'success' : 'failure', httpStatus: null, errorCode: next.errorCode, actorId: ctx.actorId, requestId: ctx.requestId ?? null,
    });
    if (next.status === 'cancelada' && proof) {
      await this.deps.effects?.onCancelled(tx, scope, { fiscalDocumentId: row.id, reason: 'nota_cancelada', protocol: proof.protocol, cancelledAt: updated.cancelledAt ?? at.toISOString() });
      // F4-H3: o estorno do AccountingEvent da nota, na MESMA transação.
      await this.deps.accounting?.onDocumentCancelled(tx, scope, { ...updated, cancelledAt: updated.cancelledAt ?? at.toISOString() }, ctx);
    }
    await ctx.audit({
      action: 'fiscal.cancel.result', resource: 'fiscal_document', recordId: row.id,
      summary: `Resultado do pedido de cancelamento: ${updated.status}.`,
      before: { status: current.status }, after: { status: updated.status, result: next.result, protocol: proof?.protocol ?? null, errorCode: next.errorCode },
    }, tx);
    return next.error ? { row: updated, error: next.error } : { row: updated };
  }

  /** Troca de estado pela máquina de estados (a mesma régua do gatilho do banco). */
  private async transition(tx: Tx, row: FiscalDocumentRow, to: CanonicalFiscalStatus, cause: 'pedido_cancelamento' | 'resultado_cancelamento', at: Date,
    patch: Partial<FiscalDocumentOutcomePatch>): Promise<FiscalDocumentRow> {
    if (!canTransition(row.status, to, cause)) throw new FiscalIssuanceError('FISCAL_TRANSITION_FORBIDDEN', undefined, { from: row.status, to, cause });
    return this.write(tx, row, to, at, patch);
  }

  private async write(tx: Tx, row: FiscalDocumentRow, status: CanonicalFiscalStatus, at: Date, patch: Partial<FiscalDocumentOutcomePatch>): Promise<FiscalDocumentRow> {
    const full: FiscalDocumentOutcomePatch = {
      status, providerStatus: row.providerStatus, providerHttpStatus: row.providerHttpStatus, providerResponse: row.providerResponse,
      accessKey: row.accessKey, number: row.number, series: row.series, verificationCode: row.verificationCode, protocol: row.protocol,
      authorizedAt: row.authorizedAt, processedAt: row.processedAt, authorityStatusCode: row.authorityStatusCode, authorityEnvironment: row.authorityEnvironment,
      rejection: row.rejection, pendingSince: row.recheck.pendingSince, nextCheckAt: row.recheck.nextCheckAt, checkCount: row.recheck.checkCount,
      alertAt: row.recheck.alertAt, lastCheckedAt: row.recheck.lastCheckedAt,
      ...patch,
    };
    const updated = await this.repository.applyOutcome(tx, { tenantId: row.tenantId, companyId: row.companyId }, row.id, row.rowVersion, full, at);
    if (!updated) throw new FiscalCancellationError('FISCAL_CANCEL_CONCURRENT_UPDATE');
    return updated;
  }

  private async archiveAfter(ctx: FiscalActorContext, documentId: string): Promise<void> {
    if (!this.deps.archive) return;
    try {
      await this.deps.archive.archiveAfterTransition({ tenantId: ctx.tenantId, companyId: ctx.companyId }, documentId, { audit: (_scope, event, tx) => ctx.audit(event, tx) });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.archive.after_transition_failed', documentId, code: (error as { code?: string }).code ?? null },
        'XML do evento de cancelamento não guardado agora; a rotina tenta de novo');
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

type CancelSendResult = {
  event?: ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus };
  error?: Error & { code: string };
  notReached: boolean;
};

/** O pedido de cancelamento que está na nota: o hash dele e o instante em que ela entrou em pendente. */
const sendKeyOf = (row: FiscalDocumentRow): string => `${row.cancelRequestHash ?? ''}:${Date.parse(row.recheck.pendingSince ?? '') || 0}`;
const settledBy = (row: FiscalDocumentRow | null): OutsideOutcome => (row?.status === 'cancelada' ? { state: 'enviado' } : { state: 'nao_saiu', code: 'FISCAL_CANCEL_REJECTED' });

const replayed = (row: FiscalDocumentRow): FiscalCancelResult => ({ ...toFiscalDocumentView(row), ...(row.status === 'cancelamento_pendente' ? { cancellationAlreadyRequested: true as const } : {}) });

function assertJustification(value: unknown): string {
  if (typeof value !== 'string') throw new FiscalCancellationError('FISCAL_CANCEL_JUSTIFICATION_INVALID');
  const trimmed = value.trim();
  if (trimmed.length < JUSTIFICATION_MIN || trimmed.length > JUSTIFICATION_MAX || CONTROL_CHARS.test(trimmed)) {
    throw new FiscalCancellationError('FISCAL_CANCEL_JUSTIFICATION_INVALID');
  }
  return trimmed;
}

/** Hash do pedido: a nota + a justificativa (a prévia não entra: pedir de novo depois de prévia velha é o MESMO pedido). */
export function cancelRequestHash(documentId: string, justification: string): string {
  return sha256Hex(canonicalJson({ operation: 'cancel', documentId: documentId.toLowerCase(), justification }));
}

/** `previewHash` da prévia do cancelamento: a nota, a versão da linha, a situação e o prazo mostrados. */
export function previewHashOf(row: Pick<FiscalDocumentRow, 'id' | 'rowVersion' | 'status'>, deadline: string | null): string {
  return sha256Hex(canonicalJson({ operation: 'cancel-preview', documentId: row.id.toLowerCase(), rowVersion: row.rowVersion, status: row.status, deadline }));
}

function canCancel(resolved: ResolvedFiscalProvider, type: FiscalDocumentRow['type']): boolean {
  const capabilities = resolved.client.capabilities();
  const byModel = capabilities.byModel[type];
  return byModel ? byModel.events.includes('cancelamento') : capabilities.cancel;
}
