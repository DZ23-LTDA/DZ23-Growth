/**
 * F4-F2 (REQ-F4-013): manifestação do destinatário da NF-e recebida, no prazo, com alertas.
 *
 * Ação sensível (regra 6): manifestar de forma CONCLUSIVA (confirmação, desconhecimento, operação não realizada) exige
 * PESSOA com `fiscal_received: editar` (a rota decide antes do corpo), prévia (`preview`) e confirmação vinculada ao
 * `previewHash`, e chave de envio. Nenhuma rotina confirma, desconhece ou recusa nota sozinha (o banco também recusa).
 * A ciência (não conclusiva) pode ser automática só se a dona ligar por estabelecimento (PEND-34; padrão desligada;
 * `fiscal_setup: aprovar` + prévia).
 *
 * `manifest`:
 *   T1 (empresa, nota travada): idempotência (mesma chave + mesmo pedido = o mesmo resultado, sem falar de novo com o
 *      emissor; mesma chave com outro pedido → 409) → regras com fonte (`manifestation-rules.ts`: só NF-e; H04–H06;
 *      já registrada; sequência ≤ 2; prazo — vencido → 409 com o prazo e a fonte) → `previewHash` (senão 409).
 *   Fora de transação: o emissor e o ambiente que ENTREGARAM a nota (`ReceivedManifestSender`).
 *   T2: uma linha só-inserção com o resultado — "registrado" SÓ com a prova do emissor (status registrado + protocolo de
 *      15 dígitos + tpEvento/cStat/nSeqEvento da prova conferidos); a nota passa a ter a manifestação registrada (vale a
 *      última, Ajuste SINIEF 07/05 cl. 15-C § 2º); recusa → 422 com o motivo; não chegou ao emissor → 503 (a mesma chave
 *      tenta de novo); qualquer outra coisa → "situação incerta" (a nota não muda; a mesma chave consulta de novo).
 *   Depois: o XML do evento vai para o arquivo fiscal (G1: `xml_evento` com received_id, sha256, só-inserção); faltando,
 *      a rotina `prazos-manifestacao` tenta de novo.
 * Trilha `fiscal_received.*` / `fiscal_setup.*` na mesma transação. Relógio injetado; nada de XML ou justificativa em log.
 */

import { createHash, randomUUID } from 'node:crypto';

import { inspectFiscalXml } from '../archive/xml-inspector.js';
import { PREVIEW_HASH_PATTERN, idempotencyKeyHash, sha256Hex } from '../issuance/reference.js';
import { MANIFEST_KINDS, isProviderError, mayHaveReachedProvider } from '../providers/index.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { askLater, assertEventRepeatable, lateFor, refusedAgain } from '../events/event-sends.js';
import {
  CONCLUSIVE_MANIFEST_KINDS,
  MANIFESTACAO_PRAZOS,
  MANIFEST_ALERT_TITLE,
  MANIFEST_BELL_ALERTS_LIMIT,
  MANIFEST_EVENT_TYPES,
  MANIFEST_JUSTIFICATION,
  MANIFEST_MAX_SEQUENCE,
  alertThresholdFor,
  civilDate,
  evaluateManifestDeadline,
  isConclusive,
} from './manifestation-rules.js';
import { FiscalManifestationError, fiscalManifestationErrorMessage } from './manifestation.types.js';
import { receivedCompetence, toReceivedView } from './received.repository.js';
import { FiscalReceivedError } from './received.types.js';

import type { FiscalArchiveStorage, FiscalFileRow } from '../archive/archive.types.js';
import type { ManifestKind, ProviderEventOutcome } from '../providers/index.js';
import type { FiscalEventQueue, FiscalEventSending, FiscalEventTurn } from '../events/event-sends.js';
import type { OutsideOutcome } from '../../outside-sends/outside-sends.js';
import type { FiscalManifestationBackend } from './manifestation.repository.js';
import type { ManifestationDeadlineRule } from './manifestation-rules.js';
import type {
  FiscalManifestationErrorCode,
  ManifestationAlert,
  ManifestationDeadlineItem,
  ManifestationPreview,
  ManifestationRecord,
  ManifestationView,
  ManifestInput,
  ManifestResult,
  ReceivedManifestSender,
  ReceivedManifestTarget,
  ReceivedSettingsView,
  ReceivedWithZone,
} from './manifestation.types.js';
import type { ReceivedActorContext, ReceivedAuditEvent, ReceivedScope } from './received.types.js';

export interface FiscalManifestationLogger {
  error(payload: Record<string, unknown>, message: string): void;
  warn?(payload: Record<string, unknown>, message: string): void;
}

export interface FiscalManifestationServiceDeps<Tx = unknown> {
  backend: FiscalManifestationBackend<Tx>;
  /** O emissor que entregou a nota (roteador da D5 em produção; `notConnectedManifestSender` sem ele). */
  sender: ReceivedManifestSender;
  clock: { now(): Date };
  /** Armazenamento (S3/MinIO) para o XML do evento. Sem ele, o XML fica pendente. */
  storage?: Pick<FiscalArchiveStorage, 'putObject'>;
  rules?: readonly ManifestationDeadlineRule[];
  logger?: FiscalManifestationLogger;
  /** A fila do que sai (com Postgres, sempre). O registro de cada envio é a nota recebida. */
  queue?: FiscalEventQueue<Tx>;
}

export type ManifestationSystemAudit = (scope: ReceivedScope, event: ReceivedAuditEvent, tx: unknown) => Promise<void>;

/** Interface do plano (F4-F2). */
export interface ManifestationServicePort {
  manifest(ctx: ReceivedActorContext, receivedId: string, input: ManifestInput): Promise<ManifestResult>;
  deadlines(scope: ReceivedScope, at: string): Promise<ManifestationDeadlineItem[]>;
  setAutoAcknowledge(ctx: ReceivedActorContext, input: { establishmentId: string; enabled: boolean; previewHash: string }): Promise<ReceivedSettingsView>;
}

export const MANIFESTATION_SYSTEM_ACTOR = 'sistema:prazos-manifestacao';
const KEY_MIN = 16;
const KEY_MAX = 128;
const XML_RETRY_LIMIT = 50;
const MAX_MESSAGE = 500;
const PROTOCOL15 = /^\d{15}$/u;
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;
// eslint-disable-next-line no-control-regex -- recusa caracteres de controle na justificativa (xJust do leiaute).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

const CONSEQUENCES: Readonly<Record<ManifestKind, string[]>> = Object.freeze({
  ciencia: [
    'A ciência só diz que você sabe da nota; ela não confirma nem recusa a operação.',
    'Com a ciência, o emissor passa a entregar o XML completo na próxima busca das notas recebidas.',
    'Depois da ciência, a manifestação conclusiva continua obrigatória dentro do prazo (Ajuste SINIEF 07/05, cl. 15-C § 5º).',
  ],
  confirmacao: [
    'Confirma que a operação aconteceu como está na nota. Depois disso o emissor não consegue mais cancelar a NF-e (NT 2020.001, item 3.A).',
    'Só passa a valer quando o emissor devolver o protocolo do evento.',
  ],
  desconhecimento: [
    'Declara que você não pediu esta operação. Use quando a nota não é sua.',
    'Só passa a valer quando o emissor devolver o protocolo do evento.',
  ],
  nao_realizada: [
    'Declara que a operação não aconteceu (por exemplo, mercadoria recusada). Exige justificativa de 15 a 255 caracteres.',
    'Só passa a valer quando o emissor devolver o protocolo do evento.',
  ],
});

type Evaluation = {
  allowed: boolean;
  code?: FiscalManifestationErrorCode;
  reason?: string;
  details?: Record<string, unknown>;
  eventType: string;
  sequence: number;
  dueDate: string | null;
  source: string;
};

type RunInput = {
  kind: ManifestKind;
  justification: string | null;
  /** null só na ciência automática (o pedido nasce no servidor, sem tela). */
  previewHash: string | null;
  keyHash: string;
  requestHash: string;
  automatic: boolean;
};

/** O pedido como foi confirmado. Vai cifrado na fila, com quem pediu. */
type Order = Omit<RunInput, 'previewHash'> & Pick<ReceivedActorContext, 'actorId' | 'actorKind'> & Pick<Evaluation, 'eventType' | 'sequence' | 'dueDate' | 'source'>;

type SendResult = { outcome?: ProviderEventOutcome; error?: Error & { code?: string }; notReached: boolean };

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

/** `previewHash` da prévia: a nota, a situação, o evento, a sequência e o prazo mostrados. */
export function manifestationPreviewHash(input: { receivedId: string; kind: ManifestKind; sequence: number; dueDate: string | null; status: string; providerStatus: string }): string {
  return sha256Hex(canonicalJson({
    operation: 'manifest-preview', receivedId: input.receivedId.toLowerCase(), kind: input.kind, sequence: input.sequence, dueDate: input.dueDate,
    status: input.status, providerStatus: input.providerStatus,
  }));
}

/** Hash do pedido: a nota, o tipo e a justificativa (a prévia não entra: pedir de novo depois de prévia velha é o MESMO pedido). */
export function manifestationRequestHash(receivedId: string, kind: ManifestKind, justification: string | null): string {
  return sha256Hex(canonicalJson({ operation: 'manifest', receivedId: receivedId.toLowerCase(), kind, justification }));
}

/** `previewHash` da troca da ciência automática: o estabelecimento, o estado atual e o pedido. */
export function autoAcknowledgePreviewHash(establishmentId: string, current: boolean, requested: boolean): string {
  return sha256Hex(canonicalJson({ operation: 'received-auto-acknowledge', establishmentId: establishmentId.toLowerCase(), current, requested }));
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function text(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : undefined;
}

/**
 * Prova do evento de manifestação: status registrado + protocolo de 15 dígitos; quando o emissor manda o bloco `prova`
 * (open_notas_br v2), o tpEvento tem de ser o do pedido, o cStat 135/136 e o nSeqEvento o esperado.
 */
export function manifestationProof(kind: ManifestKind, expectedSequence: number, outcome: ProviderEventOutcome): { protocol: string; registeredAt: string | null } | null {
  if (outcome.status !== 'registrado') return null;
  const protocol = text(outcome.protocol);
  if (protocol === undefined || !PROTOCOL15.test(protocol)) return null;
  if (outcome.sequence !== undefined && outcome.sequence !== expectedSequence) return null;
  const raw = outcome.raw && typeof outcome.raw === 'object' ? outcome.raw : {};
  const prova = raw.prova && typeof raw.prova === 'object' && !Array.isArray(raw.prova) ? raw.prova as Record<string, unknown> : null;
  if (prova) {
    if (text(prova.tpEvento) !== MANIFEST_EVENT_TYPES[kind]) return null;
    const cStat = text(prova.cStat);
    if (cStat !== undefined && cStat !== '135' && cStat !== '136') return null;
    const sequence = text(prova.nSeqEvento);
    if (sequence !== undefined && Number(sequence) !== expectedSequence) return null;
    const proofProtocol = text(prova.nProt);
    if (proofProtocol !== undefined && proofProtocol !== protocol) return null;
  }
  return { protocol, registeredAt: isoOrNull(outcome.registeredAt) };
}

function checkJustification(kind: ManifestKind, value: unknown): string | null {
  if (kind !== 'nao_realizada') {
    if (value === undefined || value === null) return null;
    throw new FiscalManifestationError('FISCAL_MANIFEST_JUSTIFICATION_NOT_ALLOWED');
  }
  if (typeof value !== 'string') throw new FiscalManifestationError('FISCAL_MANIFEST_JUSTIFICATION_REQUIRED');
  const trimmed = value.trim();
  if (trimmed.length < MANIFEST_JUSTIFICATION.min || trimmed.length > MANIFEST_JUSTIFICATION.max || CONTROL_CHARS.test(trimmed)) {
    throw new FiscalManifestationError('FISCAL_MANIFEST_JUSTIFICATION_REQUIRED');
  }
  return trimmed;
}

export function toManifestationView(record: ManifestationRecord, xmlFileId?: string | null): ManifestationView {
  return {
    id: record.id, receivedId: record.receivedId, kind: record.kind, eventType: record.eventType, sequence: record.sequence, result: record.result,
    protocol: record.protocol, registeredAt: record.registeredAt, justification: record.justification,
    rejection: record.rejectionCode === null ? null : { code: record.rejectionCode, message: record.rejectionMessage },
    providerId: record.providerId, environment: record.environment, dueDate: record.dueDate, deadlineSource: record.deadlineSource,
    actorId: record.actorId, actorKind: record.actorKind, automatic: record.automatic, createdAt: record.createdAt,
    ...(xmlFileId === undefined ? {} : { xmlFileId }),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class FiscalManifestationService<Tx = unknown> implements ManifestationServicePort {
  constructor(private readonly deps: FiscalManifestationServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  private get rules(): readonly ManifestationDeadlineRule[] {
    return this.deps.rules ?? MANIFESTACAO_PRAZOS;
  }

  /* ---------------------------------------------- prévia ---------------------------------------------- */

  async preview(ctx: ReceivedActorContext, receivedId: string, kind: ManifestKind): Promise<ManifestationPreview> {
    if (!(MANIFEST_KINDS as readonly string[]).includes(kind)) throw new FiscalManifestationError('FISCAL_MANIFEST_NOT_ALLOWED', { kind });
    return this.deps.backend.transaction(ctx, async (tx) => {
      const received = await this.findReceived(tx, ctx, receivedId, false);
      const history = await this.repository.listManifestations(tx, ctx, received.id);
      const evaluation = this.evaluate(received, history, kind);
      return {
        allowed: evaluation.allowed,
        ...(evaluation.allowed ? {} : { code: evaluation.code!, reason: evaluation.reason! }),
        kind, eventType: evaluation.eventType, sequence: evaluation.sequence, dueDate: evaluation.dueDate, deadlineSource: evaluation.source,
        requiresJustification: kind === 'nao_realizada',
        justification: kind === 'nao_realizada' ? { min: MANIFEST_JUSTIFICATION.min, max: MANIFEST_JUSTIFICATION.max } : null,
        consequences: [...CONSEQUENCES[kind]],
        previewHash: this.previewHashOf(received, kind, evaluation),
      };
    });
  }

  /* ---------------------------------------------- manifestação ---------------------------------------------- */

  async manifest(ctx: ReceivedActorContext, receivedId: string, input: ManifestInput): Promise<ManifestResult> {
    const kind = input.kind;
    if (!(MANIFEST_KINDS as readonly string[]).includes(kind)) throw new FiscalManifestationError('FISCAL_MANIFEST_NOT_ALLOWED', { kind });
    const justification = checkJustification(kind, input.justification);
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < KEY_MIN || input.idempotencyKey.length > KEY_MAX) {
      throw new FiscalManifestationError('FISCAL_MANIFEST_KEY_INVALID');
    }
    if (typeof input.previewHash !== 'string' || !PREVIEW_HASH_PATTERN.test(input.previewHash)) throw new FiscalManifestationError('FISCAL_MANIFEST_PREVIEW_STALE');
    // Conclusiva só por pessoa (regra 6): nenhuma rotina confirma, desconhece ou recusa nota.
    if (isConclusive(kind) && ctx.actorKind !== 'pessoa') throw new FiscalManifestationError('FISCAL_MANIFEST_PERSON_REQUIRED', { kind });
    return this.run(ctx, receivedId, {
      kind, justification, previewHash: input.previewHash, keyHash: idempotencyKeyHash(input.idempotencyKey),
      requestHash: manifestationRequestHash(receivedId, kind, justification), automatic: false,
    });
  }

  private async run(ctx: ReceivedActorContext, receivedId: string, input: RunInput): Promise<ManifestResult> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };

    // T1: idempotência, regras com fonte e prévia; o pedido entra na fila.
    const checked = await this.deps.backend.transaction(scope, async (tx) => {
      const received = await this.findReceived(tx, scope, receivedId, true);
      const replay = await this.replayOrConflict(tx, scope, received, input);
      if (replay) return { replay } as const;
      const history = await this.repository.listManifestations(tx, scope, received.id);
      const evaluation = this.evaluate(received, history, input.kind);
      if (!evaluation.allowed) throw new FiscalManifestationError(evaluation.code!, evaluation.details, evaluation.reason);
      if (input.previewHash !== null && this.previewHashOf(received, input.kind, evaluation) !== input.previewHash) {
        throw new FiscalManifestationError('FISCAL_MANIFEST_PREVIEW_STALE');
      }
      assertEventRepeatable(received.providerId);
      const { eventType, sequence, dueDate, source } = evaluation;
      const order: Order = {
        kind: input.kind, justification: input.justification, keyHash: input.keyHash, requestHash: input.requestHash, automatic: input.automatic,
        actorId: ctx.actorId.slice(0, 200), actorKind: ctx.actorKind, eventType, sequence, dueDate, source,
      };
      const queued = await this.deps.queue?.put(tx, scope, {
        kind: 'nota_manifestar', recordId: received.id, sendKey: `${input.requestHash}:${sequence}`, requestedBy: ctx.actorId, request: { ...order }, ...(input.automatic ? {} : { replaces: true }),
      });
      if (queued?.busy) throw new FiscalManifestationError('FISCAL_MANIFEST_CONCURRENT');
      return { received, order, queued } as const;
    });
    if ('replay' in checked) return checked.replay;
    const { received, order, queued } = checked;
    if (queued && !queued.turn) return this.waiting(scope, received, order, queued.id);
    const done = await this.sendAndRecord(ctx, received, order, queued?.turn ?? null);
    return done ?? this.waiting(scope, received, order, queued!.id);
  }

  /** A rotina `eventos-de-nota`: a manifestação que ficou na fila. Lança quando a autoridade recusou ou o pedido não saiu (já gravado). */
  async sendQueued(ctx: ReceivedActorContext, turn: FiscalEventTurn): Promise<void> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const order = this.deps.queue!.read<Order>(scope, turn);
    const received = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.findReceived(tx, scope, turn.recordId, true);
      const history = await this.repository.listManifestations(tx, scope, found.id);
      const same = history.find((record) => record.eventType === order.eventType && record.sequence === order.sequence && record.result === 'registrado');
      const evaluation = this.evaluate(found, history, order.kind);
      // O que já saiu continua sendo perguntado, mesmo que hoje não coubesse mais: só o emissor sabe se valeu.
      if (!same && (evaluation.allowed || turn.attempts > 1)) return found;
      await this.deps.queue!.finish(tx, scope, turn, same ? { state: 'enviado' } : { state: 'nao_saiu', code: evaluation.code ?? 'FISCAL_MANIFEST_NOT_ALLOWED' });
      return null;
    });
    // Quem pediu assina o registro, também quando é a rotina que manda.
    if (received) await this.sendAndRecord(ctx, received, order, turn);
  }

  /** Manda e grava. `null`: a vez venceu no meio, e quem a tomou grava. */
  private async sendAndRecord(ctx: ReceivedActorContext, target: ReceivedWithZone, order: Order, turn: FiscalEventTurn | null): Promise<ManifestResult | null> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const sent = lateFor(turn) ?? await this.send(scope, targetOf(target), order);
    const again = turn !== null && turn.attempts > 1;
    if (again && 'outcome' in sent && sent.outcome) sent.outcome = refusedAgain(sent.outcome, target.providerId, false);

    // T2: grava a tentativa com o resultado; só "registrado" muda a nota.
    const written = await this.deps.backend.transaction(scope, async (tx) => {
      const received = await this.findReceived(tx, scope, target.id, true);
      const at = this.now().toISOString();
      const outcome = 'outcome' in sent ? sent.outcome : undefined;
      const proof = outcome ? manifestationProof(order.kind, order.sequence, outcome) : null;
      const rejected = !proof && outcome?.status === 'rejeitado';
      const errorCode = sent.error?.code ?? null;
      const result: ManifestationRecord['result'] = proof ? 'registrado' : rejected ? 'rejeitado' : sent.error && sent.notReached && !again ? 'nao_enviado' : 'situacao_incerta';
      if (turn) {
        // A Focus não reconhece o pedido repetido: sem resposta, quem decide é a pessoa.
        const done: OutsideOutcome = result === 'registrado' ? { state: 'enviado' } : result === 'rejeitado' ? { state: 'nao_saiu', code: 'FISCAL_MANIFEST_REJECTED' }
          : result === 'nao_enviado' ? { state: 'nao_saiu', code: errorCode ?? 'FISCAL_MANIFEST_NOT_SENT' }
            : received.providerId === 'focus_nfe' ? { state: 'incerto', code: errorCode ?? 'FISCAL_EVENT_WITHOUT_PROOF' } : askLater(turn, errorCode ?? undefined);
        if (!await this.deps.queue!.finish(tx, scope, turn, done)) return null;
        // A primeira dúvida já está no histórico: repetir sem resposta não acrescenta nada.
        if (again && result === 'situacao_incerta') return { waiting: turn.id } as const;
      }
      const record: ManifestationRecord = {
        id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, receivedId: received.id, kind: order.kind,
        eventType: order.eventType, sequence: order.sequence, result,
        protocol: proof?.protocol ?? null, registeredAt: proof ? (proof.registeredAt ?? at) : null, justification: order.justification,
        rejectionCode: rejected ? (outcome?.rejection?.code ?? 'rejeitado').slice(0, 60) : null,
        rejectionMessage: rejected ? (outcome?.rejection?.message ?? fiscalManifestationErrorMessage('FISCAL_MANIFEST_REJECTED')).slice(0, MAX_MESSAGE) : null,
        providerId: received.providerId, environment: received.environment, dueDate: order.dueDate,
        deadlineSource: order.source.slice(0, 500), idempotencyKeyHash: order.keyHash, requestHash: order.requestHash,
        actorId: order.actorId, actorKind: order.actorKind, automatic: order.automatic, createdAt: at,
      };
      if (!(await this.repository.insertManifestation(tx, record))) {
        const replay = await this.replayOrConflict(tx, scope, received, order);
        if (replay) return { replay } as const;
        this.deps.logger?.error({ event: 'fiscal.received.manifestation_conflict', receivedId: received.id, eventType: record.eventType, sequence: record.sequence },
          'manifestação registrada no emissor colidiu com outra da mesma sequência; confira a nota');
        throw new FiscalManifestationError('FISCAL_MANIFEST_CONCURRENT', { protocol: record.protocol });
      }
      if (result === 'registrado') await this.repository.setManifestationStatus(tx, scope, received.id, order.kind, at, order.actorId);
      await ctx.audit({
        action: AUDIT_ACTION[result], resource: 'fiscal_received', recordId: received.id,
        summary: `Manifestação ${order.kind} (${record.eventType}, sequência ${record.sequence}): ${result}.`,
        after: {
          manifestationId: record.id, kind: order.kind, eventType: record.eventType, sequence: record.sequence, result, protocol: record.protocol,
          automatic: order.automatic, errorCode: record.rejectionCode ?? errorCode,
        },
      }, tx);
      const after = await this.findReceived(tx, scope, received.id, false);
      return { record, received: after } as const;
    });
    if (!written || 'waiting' in written) return null;
    if ('replay' in written) return written.replay;

    const { record } = written;
    if (record.result === 'registrado') await this.archiveEventXml(ctx, written.received, record);
    if (record.result === 'rejeitado') {
      throw new FiscalManifestationError('FISCAL_MANIFEST_REJECTED', { authorityCode: record.rejectionCode, manifestationId: record.id },
        `A autoridade recusou a manifestação: ${record.rejectionMessage ?? ''} A nota continua como estava.`.replace(/\s+/gu, ' '));
    }
    if (record.result === 'nao_enviado') throw new FiscalManifestationError('FISCAL_MANIFEST_NOT_SENT', { providerCode: sent.error?.code ?? null });
    return { received: toReceivedView(written.received), manifestation: toManifestationView(record), replay: false };
  }

  /** O pedido está na fila e ainda não tem resposta: a nota não mudou. */
  private async waiting(scope: ReceivedScope, received: ReceivedWithZone, order: Order, sendId: string): Promise<ManifestResult> {
    const { now, history } = await this.deps.backend.transaction(scope, async (tx) => ({
      now: await this.findReceived(tx, scope, received.id, false), history: await this.repository.listManifestations(tx, scope, received.id),
    }));
    const known = history.filter((record) => record.requestHash === order.requestHash && record.sequence === order.sequence);
    const record = known.find((item) => item.result === 'registrado') ?? known.find((item) => item.result === 'situacao_incerta') ?? {
      id: sendId, tenantId: scope.tenantId, companyId: scope.companyId, receivedId: received.id, kind: order.kind, eventType: order.eventType, sequence: order.sequence,
      result: 'situacao_incerta' as const, protocol: null, registeredAt: null, justification: order.justification, rejectionCode: null, rejectionMessage: null,
      providerId: received.providerId, environment: received.environment, dueDate: order.dueDate, deadlineSource: order.source.slice(0, 500), idempotencyKeyHash: order.keyHash,
      requestHash: order.requestHash, actorId: order.actorId, actorKind: order.actorKind, automatic: order.automatic, createdAt: this.now().toISOString(),
    };
    return { received: toReceivedView(now), manifestation: toManifestationView(record), replay: false };
  }

  /** Cada nota com o último envio da manifestação dela, numa leitura só. Sem a fila, as notas como vieram. */
  async withSending<Received extends { id: string }>(scope: ReceivedScope, notes: readonly Received[]): Promise<(Received & { sending?: FiscalEventSending | null })[]> {
    const queue = this.deps.queue;
    if (!queue || notes.length === 0) return [...notes];
    const sending = await this.deps.backend.transaction(scope, (tx) => queue.sending(tx, scope, notes.map(({ id }) => id)));
    return notes.map((note) => ({ ...note, sending: sending.get(note.id) ?? null }));
  }
  /* ---------------------------------------------- consultas ---------------------------------------------- */

  async history(ctx: ReceivedActorContext, receivedId: string): Promise<ManifestationView[]> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const received = await this.findReceived(tx, ctx, receivedId, false);
      const files = await this.repository.eventFiles(tx, ctx, received.id);
      return (await this.repository.listManifestations(tx, ctx, received.id)).map((record) => toManifestationView(record, files.get(record.id) ?? null));
    });
  }

  /** Prazos em aberto das NF-e a manifestar (ciência enquanto cabe; as três conclusivas). */
  async deadlines(scope: ReceivedScope, at: string): Promise<ManifestationDeadlineItem[]> {
    const rows = await this.deps.backend.transaction(scope, (tx) => this.repository.toManifest(tx, scope));
    const items: ManifestationDeadlineItem[] = [];
    for (const row of rows) {
      const today = civilDate(at, row.timeZone);
      const base = { receivedId: row.id, establishmentId: row.establishmentId, accessKey: row.accessKey };
      if (row.manifestationStatus === 'sem_manifestacao') {
        const ciencia = evaluateManifestDeadline({ kind: 'ciencia', authorizationDate: this.authorizationDate(row), firstConclusiveDate: null }, this.rules);
        if (ciencia.dueDate !== null && ciencia.dueDate >= today) items.push({ ...base, kind: 'ciencia', dueDate: ciencia.dueDate, source: ciencia.source });
      }
      const conclusive = this.conclusiveDue(row);
      if (conclusive.dueDate !== null && conclusive.dueDate >= today) {
        for (const kind of CONCLUSIVE_MANIFEST_KINDS) items.push({ ...base, kind, dueDate: conclusive.dueDate, source: conclusive.source });
      }
    }
    return items;
  }

  /** Rotina: alerta do sino a 7, 3 e 1 dia do prazo, uma vez cada; parada não despeja os atrasados (só o mais urgente). */
  async scanAlerts(scope: ReceivedScope): Promise<{ processed: number; created: number }> {
    const now = this.now();
    return this.deps.backend.transaction(scope, async (tx) => {
      const rows = await this.repository.toManifest(tx, scope);
      const alerts = await this.repository.listAlerts(tx, scope);
      let created = 0;
      for (const row of rows) {
        const due = this.conclusiveDue(row).dueDate;
        if (due === null) continue;
        const threshold = alertThresholdFor(due, civilDate(now, row.timeZone));
        if (threshold === null) continue;
        if (alerts.some((alert) => alert.receivedId === row.id && alert.dueDate === due && alert.thresholdDays <= threshold)) continue;
        if (await this.repository.insertAlert(tx, {
          id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, receivedId: row.id, thresholdDays: threshold, dueDate: due,
          createdAt: now.toISOString(), createdBy: MANIFESTATION_SYSTEM_ACTOR,
        })) created += 1;
      }
      return { processed: rows.length, created };
    });
  }

  /** Alertas gravados (fonte do sino, I7): "NF-e pendente de manifestação". */
  async alerts(scope: ReceivedScope): Promise<ManifestationAlert[]> {
    const rows = await this.deps.backend.transaction(scope, (tx) => this.repository.listAlerts(tx, scope));
    return rows.map((row) => ({
      id: row.id, receivedId: row.receivedId, thresholdDays: row.thresholdDays, dueDate: row.dueDate, createdAt: row.createdAt,
      title: MANIFEST_ALERT_TITLE, accessKey: row.accessKey, issuerName: row.issuerName,
    }));
  }

  /**
   * FIX-O8 item 2 (fonte do sino, `GET /api/fiscal/v2/received/alerts`): só os alertas acionáveis — a nota ainda está a manifestar
   * (sem manifestação conclusiva) e o prazo não venceu na data civil de AGORA (relógio do serviço) no fuso do estabelecimento.
   * Do mais urgente ao mais recente; `limit` (1 a 200) corta a lista e `count` é o total. `alerts` (acima) continua com todos.
   */
  async bellAlerts(scope: ReceivedScope, options: { limit: number }): Promise<{ count: number; alerts: ManifestationAlert[] }> {
    const wanted = Number.isFinite(options.limit) ? Math.trunc(options.limit) : MANIFEST_BELL_ALERTS_LIMIT.default;
    const limit = Math.min(Math.max(wanted, 1), MANIFEST_BELL_ALERTS_LIMIT.max);
    const at = this.now().toISOString();
    const page = await this.deps.backend.transaction(scope, (tx) => this.repository.listActiveAlerts(tx, scope, { at, limit }));
    return {
      count: page.count,
      alerts: page.items.map((row) => ({
        id: row.id, receivedId: row.receivedId, thresholdDays: row.thresholdDays, dueDate: row.dueDate, createdAt: row.createdAt,
        title: MANIFEST_ALERT_TITLE, accessKey: row.accessKey, issuerName: row.issuerName,
      })),
    };
  }

  /* ---------------------------------------------- ciência automática ---------------------------------------------- */

  async settings(ctx: ReceivedActorContext, establishmentId: string): Promise<ReceivedSettingsView> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      await this.findEstablishment(tx, ctx, establishmentId);
      return this.settingsView(establishmentId, await this.repository.settings(tx, ctx, establishmentId));
    });
  }

  /** Liga/desliga a ciência automática (a rota exige `fiscal_setup: aprovar`; PEND-34: decisão da dona). */
  async setAutoAcknowledge(ctx: ReceivedActorContext, input: { establishmentId: string; enabled: boolean; previewHash: string }): Promise<ReceivedSettingsView> {
    if (ctx.actorKind !== 'pessoa') throw new FiscalManifestationError('FISCAL_MANIFEST_PERSON_REQUIRED');
    return this.deps.backend.transaction(ctx, async (tx) => {
      await this.findEstablishment(tx, ctx, input.establishmentId);
      const current = await this.repository.settings(tx, ctx, input.establishmentId);
      const before = current?.autoAcknowledge ?? false;
      if (typeof input.previewHash !== 'string' || input.previewHash !== autoAcknowledgePreviewHash(input.establishmentId, before, input.enabled)) {
        throw new FiscalManifestationError('FISCAL_RECEIVED_SETUP_PREVIEW_STALE');
      }
      if (before === input.enabled) return this.settingsView(input.establishmentId, current);
      const decidedAt = this.now().toISOString();
      const next = { establishmentId: input.establishmentId, autoAcknowledge: input.enabled, decidedBy: ctx.actorId.slice(0, 200), decidedAt };
      await this.repository.saveSettings(tx, ctx, next);
      await ctx.audit({
        action: 'fiscal_setup.received_auto_acknowledge.changed', resource: 'fiscal_setup', recordId: input.establishmentId,
        summary: input.enabled ? 'Ciência automática das notas recebidas LIGADA (só ciência; nunca manifestação conclusiva).' : 'Ciência automática das notas recebidas desligada.',
        after: { establishmentId: input.establishmentId, autoAcknowledge: input.enabled, before, pendency: 'PEND-34' },
      }, tx);
      return this.settingsView(input.establishmentId, next);
    });
  }

  /** Rotina: CIÊNCIA (só ela) das NF-e novas dos estabelecimentos com a ciência automática ligada. Nunca conclusiva. */
  async autoAcknowledgeDue(scope: ReceivedScope, options: { audit: ManifestationSystemAudit }): Promise<{ processed: number; failed: number; sent: number }> {
    const { enabled, rows, sends } = await this.deps.backend.transaction(scope, async (tx) => {
      const due = await this.repository.toManifest(tx, scope);
      return { enabled: new Set((await this.repository.enabledSettings(tx, scope)).map((item) => item.establishmentId)), rows: due, sends: await this.deps.queue?.latest(tx, scope, due.map((row) => row.id)) };
    });
    const report = { processed: 0, failed: 0, sent: 0 };
    if (enabled.size === 0) return report;
    const ctx: ReceivedActorContext = { ...scope, actorId: MANIFESTATION_SYSTEM_ACTOR, actorKind: 'sistema', audit: (event, tx) => options.audit(scope, event, tx) };
    for (const row of rows) {
      if (!enabled.has(row.establishmentId) || row.manifestationStatus !== 'sem_manifestacao') continue;
      // Já há pedido na fila, ou o último ficou sem resposta: a rotina não pede de novo por cima.
      if (['aguardando', 'enviando', 'incerto'].includes(sends?.get(row.id)?.state ?? '')) continue;
      report.processed += 1;
      try {
        const result = await this.run(ctx, row.id, {
          kind: 'ciencia', justification: null, previewHash: null, automatic: true,
          keyHash: idempotencyKeyHash(`auto-ciencia:${row.id}`), requestHash: manifestationRequestHash(row.id, 'ciencia', null),
        });
        if (result.manifestation.result === 'registrado' && !result.replay) report.sent += 1;
      } catch (error) {
        const code = (error as { code?: string }).code ?? null;
        // Fora do prazo da ciência ou já manifestada: nada a fazer (não é falha).
        if (code === 'FISCAL_MANIFEST_DEADLINE_PASSED' || code === 'FISCAL_MANIFEST_ALREADY_REGISTERED' || code === 'FISCAL_MANIFEST_NOT_ALLOWED') continue;
        report.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.received.auto_acknowledge_failed', receivedId: row.id, code }, 'ciência automática não registrada nesta rodada');
      }
    }
    return report;
  }

  /* ---------------------------------------------- XML do evento ---------------------------------------------- */

  /** Rotina: guarda o XML do evento que ficou para trás. */
  async archivePendingEventXml(scope: ReceivedScope, options: { audit: ManifestationSystemAudit }): Promise<{ stored: number; failed: number; pending: number }> {
    const ctx: ReceivedActorContext = { ...scope, actorId: MANIFESTATION_SYSTEM_ACTOR, actorKind: 'sistema', audit: (event, tx) => options.audit(scope, event, tx) };
    const items = await this.deps.backend.transaction(scope, async (tx) => {
      const records = await this.repository.registeredWithoutXml(tx, scope, XML_RETRY_LIMIT);
      const out: Array<{ record: ManifestationRecord; received: ReceivedWithZone }> = [];
      for (const record of records) {
        const received = await this.repository.findReceived(tx, scope, record.receivedId);
        if (received) out.push({ record, received });
      }
      return out;
    });
    const report = { stored: 0, failed: 0, pending: 0 };
    for (const item of items) {
      const outcome = await this.archiveEventXml(ctx, item.received, item.record);
      if (outcome === 'guardado') report.stored += 1;
      else if (outcome === 'falhou') report.failed += 1;
      else report.pending += 1;
    }
    return report;
  }

  /** Rotina `prazos-manifestacao`: ciência automática (se ligada), alertas de prazo e XML de evento pendente. */
  async runDeadlines(scope: ReceivedScope, options: { audit: ManifestationSystemAudit }): Promise<{ processed: number; failed: number }> {
    const auto = await this.autoAcknowledgeDue(scope, options);
    const alerts = await this.scanAlerts(scope);
    const archive = await this.archivePendingEventXml(scope, options);
    return { processed: alerts.processed, failed: auto.failed + archive.failed };
  }

  /* ---------------------------------------------- internos ---------------------------------------------- */

  private async findReceived(tx: Tx, scope: ReceivedScope, receivedId: string, lock: boolean): Promise<ReceivedWithZone> {
    const received = typeof receivedId === 'string' ? await this.repository.findReceived(tx, scope, receivedId.toLowerCase(), { lock }) : null;
    if (!received) throw new FiscalReceivedError('FISCAL_RECEIVED_NOT_FOUND');
    return received;
  }

  private async findEstablishment(tx: Tx, scope: ReceivedScope, establishmentId: string): Promise<void> {
    const found = await this.repository.establishment(tx, scope, establishmentId);
    if (!found || !found.active) throw new FiscalReceivedError('FISCAL_RECEIVED_ESTABLISHMENT_NOT_FOUND');
  }

  private settingsView(establishmentId: string, settings: { autoAcknowledge: boolean; decidedBy: string | null; decidedAt: string | null } | null): ReceivedSettingsView {
    const autoAcknowledge = settings?.autoAcknowledge ?? false;
    return {
      establishmentId, autoAcknowledge, decidedBy: settings?.decidedBy ?? null, decidedAt: settings?.decidedAt ?? null,
      previewHash: autoAcknowledgePreviewHash(establishmentId, autoAcknowledge, !autoAcknowledge), pendency: 'PEND-34',
    };
  }

  /** Replay (mesmo pedido com a mesma chave e resultado final) ou 409; `null` = pedido novo (ou tentativa de novo). */
  private async replayOrConflict(tx: Tx, scope: ReceivedScope, received: ReceivedWithZone, input: Pick<RunInput, 'keyHash' | 'requestHash'>): Promise<ManifestResult | null> {
    const final = await this.repository.findFinalByKey(tx, scope, input.keyHash);
    if (!final) return null;
    if (final.requestHash !== input.requestHash || final.receivedId !== received.id) throw new FiscalManifestationError('FISCAL_MANIFEST_IDEMPOTENCY_CONFLICT');
    if (final.result === 'rejeitado') {
      throw new FiscalManifestationError('FISCAL_MANIFEST_REJECTED', { authorityCode: final.rejectionCode, manifestationId: final.id });
    }
    return { received: toReceivedView(received), manifestation: toManifestationView(final), replay: true };
  }

  private authorizationDate(row: ReceivedWithZone): string | null {
    return row.issuedAt === null ? null : civilDate(row.issuedAt, row.timeZone);
  }

  /** Prazo da conclusiva: o da regra; se o emissor informou um mais cedo, o mais cedo (alerta nunca atrasa). */
  private conclusiveDue(row: ReceivedWithZone): { dueDate: string | null; source: string } {
    const rule = evaluateManifestDeadline({ kind: 'confirmacao', authorizationDate: this.authorizationDate(row), firstConclusiveDate: null }, this.rules);
    const informed = row.manifestationDeadline;
    if (rule.dueDate === null) {
      return informed === null ? { dueDate: null, source: rule.source } : { dueDate: informed, source: 'Prazo informado pelo emissor (sem regra com fonte para a data da nota).' };
    }
    if (informed !== null && informed < rule.dueDate) return { dueDate: informed, source: `Prazo informado pelo emissor, mais cedo que o da regra (${rule.source}).` };
    return { dueDate: rule.dueDate, source: rule.source };
  }

  private evaluate(received: ReceivedWithZone, history: readonly ManifestationRecord[], kind: ManifestKind): Evaluation {
    const registered = history.filter((record) => record.result === 'registrado');
    const eventType = MANIFEST_EVENT_TYPES[kind];
    const sequence = registered.filter((record) => record.eventType === eventType).length + 1;
    const firstConclusive = registered.filter((record) => isConclusive(record.kind))
      .map((record) => record.registeredAt ?? record.createdAt).sort()[0] ?? null;
    const deadline = evaluateManifestDeadline({
      kind, authorizationDate: this.authorizationDate(received),
      firstConclusiveDate: firstConclusive === null ? null : civilDate(firstConclusive, received.timeZone),
    }, this.rules);
    const base = { eventType, sequence, dueDate: deadline.dueDate, source: deadline.source };
    const refuse = (code: FiscalManifestationErrorCode, reason: string, details: Record<string, unknown> = {}): Evaluation => ({
      ...base, allowed: false, code, reason, details: { kind, ...details },
    });

    if (received.model !== 'nfe') {
      return refuse('FISCAL_MANIFEST_NOT_ALLOWED', 'A manifestação do destinatário só existe na NF-e (NT 2020.001). Nada foi enviado.', { rule: 'so_nfe', model: received.model });
    }
    if (received.providerStatus === 'desconhecida') {
      return refuse('FISCAL_MANIFEST_NOT_ALLOWED', 'A situação desta nota no emissor é desconhecida. Busque as notas recebidas de novo antes de manifestar.', { rule: 'situacao_desconhecida' });
    }
    if ((kind === 'ciencia' || kind === 'desconhecimento') && (received.providerStatus === 'cancelada' || received.providerStatus === 'denegada')) {
      return refuse('FISCAL_MANIFEST_NOT_ALLOWED', `Ciência e desconhecimento não valem em NF-e ${received.providerStatus} (NT 2020.001, regras H04 e H05).`,
        { rule: 'H04_H05', providerStatus: received.providerStatus });
    }
    const current = received.manifestationStatus;
    const conclusiveRegistered = registered.some((record) => isConclusive(record.kind)) || isConclusive(current as ManifestKind);
    if (kind === 'ciencia') {
      if (conclusiveRegistered) {
        return refuse('FISCAL_MANIFEST_NOT_ALLOWED', 'Ciência não vem depois da manifestação conclusiva (NT 2020.001, regra H06).', { rule: 'H06' });
      }
      if (current === 'ciencia' || registered.some((record) => record.kind === 'ciencia')) {
        return refuse('FISCAL_MANIFEST_ALREADY_REGISTERED', fiscalManifestationErrorMessage('FISCAL_MANIFEST_ALREADY_REGISTERED'));
      }
    } else if (current === kind) {
      return refuse('FISCAL_MANIFEST_ALREADY_REGISTERED', fiscalManifestationErrorMessage('FISCAL_MANIFEST_ALREADY_REGISTERED'));
    }
    if (sequence > MANIFEST_MAX_SEQUENCE[kind]) {
      return refuse('FISCAL_MANIFEST_SEQUENCE_EXHAUSTED', fiscalManifestationErrorMessage('FISCAL_MANIFEST_SEQUENCE_EXHAUSTED'), { eventType, max: MANIFEST_MAX_SEQUENCE[kind] });
    }
    const today = civilDate(this.now(), received.timeZone);
    if (deadline.dueDate !== null && today > deadline.dueDate) {
      return refuse('FISCAL_MANIFEST_DEADLINE_PASSED',
        `O prazo para esta manifestação terminou em ${deadline.dueDate.split('-').reverse().join('/')} (${deadline.source}).`,
        { dueDate: deadline.dueDate, source: deadline.source, ruleId: deadline.ruleId });
    }
    return { ...base, allowed: true };
  }

  private previewHashOf(received: ReceivedWithZone, kind: ManifestKind, evaluation: Evaluation): string {
    return manifestationPreviewHash({
      receivedId: received.id, kind, sequence: evaluation.sequence, dueDate: evaluation.dueDate, status: received.manifestationStatus, providerStatus: received.providerStatus,
    });
  }

  /** Chama o emissor; nunca lança. `notReached` só quando é certo que o pedido não saiu. */
  private async send(scope: ReceivedScope, target: ReceivedManifestTarget, input: Pick<RunInput, 'kind' | 'justification'>): Promise<SendResult> {
    try {
      const outcome = await this.deps.sender.send(scope, target, { kind: input.kind, ...(input.justification === null ? {} : { justification: input.justification }) });
      return { outcome, notReached: false };
    } catch (error) {
      if (isProviderError(error)) return { error, notReached: !mayHaveReachedProvider(error.code) };
      return { error: Object.assign(new Error('Falha inesperada ao falar com o emissor fiscal.'), { code: 'FISCAL_PROVIDER_UNEXPECTED_ERROR' }), notReached: false };
    }
  }

  /**
   * Guarda o XML do evento no arquivo fiscal (G1). Confere antes: é evento, chave, tpEvento, sequência, protocolo, tpAmb do
   * ambiente e marca do simulador só (e sempre) em simulação. Nunca lança: falha fica para a rotina.
   */
  private async archiveEventXml(ctx: ReceivedActorContext, received: ReceivedWithZone, record: ManifestationRecord): Promise<'guardado' | 'pendente' | 'falhou'> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const storage = this.deps.storage;
    if (!this.deps.sender.eventXml || !storage || record.protocol === null) return 'pendente';
    try {
      const body = await this.deps.sender.eventXml(scope, targetOf(received), { kind: record.kind, sequence: record.sequence, protocol: record.protocol });
      if (!body) return 'pendente';
      const inspection = inspectFiscalXml(body);
      const fields: string[] = [];
      if (inspection.kind !== 'evento') fields.push('modelo');
      if (inspection.accessKey !== received.accessKey) fields.push('chave');
      if (inspection.eventType !== record.eventType) fields.push('evento');
      if ((inspection.eventSequence ?? 1) !== record.sequence) fields.push('sequencia');
      if (inspection.protocol !== record.protocol) fields.push('protocolo');
      if (inspection.environment !== (received.environment === 'producao' ? '1' : '2')) fields.push('ambiente');
      if (inspection.simulated !== (received.environment === 'simulacao')) fields.push('simulador');
      if (fields.length > 0) {
        this.deps.logger?.error({ event: 'fiscal.received.event_xml_mismatch', manifestationId: record.id, fields }, 'XML do evento de manifestação não confere; não foi guardado');
        return 'falhou';
      }
      const sha256 = createHash('sha256').update(body).digest('hex');
      const competence = receivedCompetence(received, received.timeZone);
      if (!SEGMENT.test(scope.tenantId) || !SEGMENT.test(scope.companyId) || !/^\d{4}-\d{2}$/u.test(competence)) return 'falhou';
      const objectKey = `fiscal/${scope.tenantId}/${scope.companyId}/${competence}/${received.accessKey}-xml_evento-${record.eventType}-${record.sequence}-${sha256.slice(0, 16)}.xml`;
      await storage.putObject({ key: objectKey, body: Buffer.from(body), contentType: 'application/xml' });
      await this.deps.backend.transaction(scope, async (tx) => {
        const row: FiscalFileRow = {
          id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, documentId: null, receivedId: received.id, eventId: record.id, kind: 'xml_evento',
          pdfKind: null, sha256, sizeBytes: body.byteLength, contentType: 'application/xml', source: received.providerId, environment: received.environment,
          establishmentId: received.establishmentId, competence, accessKey: received.accessKey, origin: null, retentionClass: 'nota_fiscal',
          retentionPolicyVersion: await this.repository.retentionPolicyVersion(tx), objectKey, createdBy: ctx.actorId.slice(0, 200),
          createdAt: this.now().toISOString(), originOwnerId: null,
        };
        if (!(await this.repository.insertEventFile(tx, row))) return;
        await ctx.audit({
          action: 'fiscal.file.stored', resource: 'fiscal_received', recordId: received.id, summary: 'XML do evento de manifestação guardado.',
          after: { fileId: row.id, kind: 'xml_evento', manifestationId: record.id, eventType: record.eventType, sha256, sizeBytes: row.sizeBytes, source: row.source },
        }, tx);
      });
      return 'guardado';
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.received.event_xml_failed', manifestationId: record.id, code: (error as { code?: string }).code ?? null },
        'XML do evento de manifestação não guardado agora; a rotina tenta de novo');
      return 'falhou';
    }
  }
}

const AUDIT_ACTION: Readonly<Record<ManifestationRecord['result'], string>> = Object.freeze({
  registrado: 'fiscal_received.manifested',
  rejeitado: 'fiscal_received.manifest.rejected',
  situacao_incerta: 'fiscal_received.manifest.uncertain',
  nao_enviado: 'fiscal_received.manifest.not_sent',
});

function targetOf(received: ReceivedWithZone): ReceivedManifestTarget {
  return { receivedId: received.id, establishmentId: received.establishmentId, accessKey: received.accessKey, providerId: received.providerId, environment: received.environment };
}
