/**
 * F4-E2: carta de correção eletrônica (CC-e, evento 110110) da NF-e, do CT-e e do CT-e OS (REQ-F4-007; adendo DEC-69:
 * REQ-F4-110). Os limites OFICIAIS estão em `correction-letter-rules.ts` (com a fonte); aqui só a orquestração.
 *
 * Ação sensível (regra 6): pessoa com `fiscal: editar` (a rota decide antes do corpo), prévia (`preview`) com a condição de uso
 * e confirmação vinculada ao `previewHash` (que cobre o texto, as alterações e a sequência), chave de idempotência.
 *
 * `correct`:
 *   T1 (empresa): modelo com CC-e (NFC-e, NFS-e, MDF-e, CT-e Simplificado, DC-e, NFCom e NFGas → 409 FISCAL_CCE_NOT_AVAILABLE
 *      com a orientação) → texto 15–1000 (422) e, no CT-e, alterações sem campo impedido (422) → idempotência (mesma chave +
 *      mesmo pedido = o mesmo resultado, sem falar de novo com o emissor; outro pedido → 409 FISCAL_CCE_IDEMPOTENCY_CONFLICT)
 *      → só nota `autorizada` (409 FISCAL_CCE_NOT_ALLOWED) → sequência: a do DZ23 é a última REGISTRADA + 1, até 20
 *      (409 FISCAL_CCE_LIMIT_REACHED), uma carta pendente por vez (409 FISCAL_CCE_PENDING), divergência anterior com o emissor
 *      bloqueia (409 FISCAL_CCE_SEQUENCE_DIVERGED), texto igual ao de carta anterior (409 FISCAL_CCE_DUPLICATE) → `previewHash`.
 *   Provedor e ambiente QUE EMITIRAM (`forDocument`, D5) e capacidade do evento no modelo.
 *   T2: reserva a carta (`pendente`, sequência única por nota) e grava a trilha `fiscal.cce.request`.
 *   Fora de transação: NF-e → `correctionLetter` da porta; CT-e e CT-e OS → `registerEvent` (kind `carta_correcao`, com
 *   grupo/campo/valor). Nunca segura conexão durante a rede.
 *   T3: pelo resultado —
 *     - evento `registrado` + PROVA (protocolo do evento com os dígitos do modelo) → carta `registrada`, evento `cce` na linha do
 *       tempo com o protocolo (a sequência da linha do tempo = nSeqEvento), nSeqEvento do emissor CONFERIDO com o do DZ23
 *       (divergência → alerta na trilha e as próximas cartas ficam bloqueadas); depois, o XML do evento é baixado do provedor
 *       que emitiu e guardado pela G1 (`FiscalArchiveService.store`, `xml_evento`);
 *     - recusa da autoridade → carta `rejeitada` (a sequência volta a ficar livre) → 422 FISCAL_CCE_REJECTED;
 *     - não chegou ao emissor → carta `nao_enviada` (a mesma chave pode tentar de novo) → 503 FISCAL_CCE_NOT_SENT;
 *     - qualquer outra coisa (2xx sem protocolo, processando, tempo esgotado) → a carta fica `pendente`; "registrada" só com
 *       a prova: repetir a MESMA chave volta a perguntar ao emissor com a mesma chave de idempotência do evento.
 * Trilha `fiscal.cce.*` na mesma transação (sem texto, sem chave). Relógio injetado.
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { toFiscalDocumentView } from '../issuance/issuance.service.js';
import { PREVIEW_HASH_PATTERN, UUID_PATTERN, idempotencyKeyHash } from '../issuance/reference.js';
import { isProviderError, mayHaveReachedProvider } from '../providers/index.js';
import { isModelEventProtocol } from './cancellation-proof.js';
import {
  CCE_CONSOLIDATION_NOTICE,
  CCE_FORBIDDEN,
  CCE_MAX_SEQUENCE,
  CCE_MAX_TEXT,
  CCE_MIN_TEXT,
  cceAvailability,
  checkCorrectionText,
  checkCteChanges,
  conditionOfUseFor,
  correctionRequestHash,
  correctionTextWarnings,
  providerEventData,
  sha256Text,
} from './correction-letter-rules.js';

import { inspectFiscalXml } from '../archive/xml-inspector.js';
import { askLater, assertEventRepeatable, asksFirst, lateFor, refusedAgain } from './event-sends.js';

import type { FiscalArchiveContext, FiscalFileStoreInput, FiscalFileStoreResult } from '../archive/archive.types.js';
import type {
  FiscalActorContext,
  FiscalAuditEventInput,
  FiscalDocumentRow,
  FiscalDocumentV2,
  FiscalProviderResolver,
  FiscalScope,
  ResolvedFiscalProvider,
} from '../issuance/fiscal-document.types.js';
import type { ProviderEventOutcome } from '../providers/index.js';
import type { CceModel, CorrectionWarning, CteCorrectionChange } from './correction-letter-rules.js';
import type { CorrectionLetterBackend, CorrectionLetterRow, CorrectionLetterState } from './correction-letter.repository.js';
import type { FiscalEventQueue, FiscalEventQueued, FiscalEventSending, FiscalEventTurn } from './event-sends.js';
import type { OutsideOutcome } from '../../outside-sends/outside-sends.js';

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_DOCUMENT_NOT_FOUND: { status: 404, message: 'Nota fiscal não encontrada nesta empresa. Confira a lista de notas.' },
  FISCAL_CCE_NOT_AVAILABLE: { status: 409, message: 'Este modelo de nota não tem carta de correção.' },
  FISCAL_CCE_NOT_ALLOWED: {
    status: 409,
    message: 'Só dá para corrigir uma nota autorizada. Nota rejeitada, em processamento, cancelada ou em cancelamento não recebe carta de correção.',
  },
  FISCAL_CCE_TEXT_INVALID: { status: 422, message: `O texto da correção precisa ter de ${CCE_MIN_TEXT} a ${CCE_MAX_TEXT} caracteres, sem caracteres de controle.` },
  FISCAL_CCE_CHANGES_INVALID: { status: 422, message: 'Confira as correções informadas (grupo, campo e novo valor).' },
  FISCAL_CCE_FIELD_NOT_ALLOWED: { status: 422, message: 'Este campo não pode ser corrigido por carta de correção.' },
  FISCAL_CCE_LIMIT_REACHED: {
    status: 409,
    message: `A nota já tem as ${CCE_MAX_SEQUENCE} cartas de correção que a autoridade aceita. Para corrigir mais, cancele a nota (se ainda estiver no prazo) e emita outra.`,
  },
  FISCAL_CCE_PENDING: {
    status: 409,
    message: 'Há uma carta de correção desta nota esperando a confirmação da autoridade. Repita o envio com a mesma chave para o DZ23 perguntar de novo, ou aguarde.',
  },
  FISCAL_CCE_DUPLICATE: { status: 409, message: 'Esta nota já tem uma carta de correção com exatamente este texto. Escreva a correção que falta, consolidando as anteriores.' },
  FISCAL_CCE_SEQUENCE_DIVERGED: {
    status: 409,
    message: 'O número da última carta registrada no emissor não bate com o do DZ23. Por segurança, nenhuma carta nova é enviada para esta nota até alguém conferir a linha do tempo dos eventos.',
  },
  FISCAL_CCE_PREVIEW_STALE: {
    status: 409,
    message: 'A nota, as cartas anteriores ou o texto mudaram depois da prévia. Abra a prévia de novo, confira a condição de uso e confirme.',
  },
  FISCAL_CCE_KEY_INVALID: { status: 400, message: 'Chave de envio inválida: use de 16 a 128 caracteres.' },
  FISCAL_CCE_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada em outro pedido de carta de correção. Atualize a tela e confira as cartas da nota.',
  },
  FISCAL_CCE_CAPABILITY_UNAVAILABLE: {
    status: 409,
    message: 'O emissor que autorizou esta nota não faz carta de correção deste modelo. Nada foi enviado.',
  },
  FISCAL_CCE_CONCURRENT_UPDATE: { status: 409, message: 'A nota ou as cartas mudaram enquanto o DZ23 enviava. Atualize a tela para ver a situação mais recente.' },
  FISCAL_CCE_REJECTED: { status: 422, message: 'A autoridade recusou a carta de correção. A nota continua autorizada e a carta não conta.' },
  FISCAL_CCE_NOT_SENT: {
    status: 503,
    message: 'A carta de correção não chegou à autoridade (o emissor não recebeu ou recusou antes de transmitir). Nada foi registrado; confira a conexão fiscal e tente de novo com a mesma chave.',
  },
} as const;

export type FiscalCorrectionLetterErrorCode = keyof typeof ERRORS;
export const FISCAL_CORRECTION_LETTER_ERROR_CODES = Object.keys(ERRORS) as FiscalCorrectionLetterErrorCode[];

export function fiscalCorrectionLetterErrorStatus(code: FiscalCorrectionLetterErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalCorrectionLetterError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalCorrectionLetterErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalCorrectionLetterError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export interface CorrectionLetterView {
  id: string;
  documentId: string;
  /** Número da carta nesta nota (nSeqEvento esperado pelo DZ23). */
  sequence: number;
  state: CorrectionLetterState;
  text: string;
  changes: CteCorrectionChange[] | null;
  /** Protocolo do evento (a prova); só em `registrada`. */
  protocol: string | null;
  registeredAt: string | null;
  /** nSeqEvento devolvido pelo emissor, quando difere do DZ23 (divergência). */
  providerSequence: number | null;
  rejection: { code: string; message: string } | null;
  requestedBy: string;
  createdAt: string;
  concludedAt: string | null;
  /** O último envio desta carta, na fila. */
  sending?: FiscalEventSending | null;
}

export interface CorrectionLetterPreview {
  allowed: boolean;
  code?: FiscalCorrectionLetterErrorCode;
  /** Por que não dá (e o que fazer) quando `allowed` é false. */
  reason?: string;
  model: CceModel | null;
  /** Número que a próxima carta terá; `null` quando não dá para enviar. */
  nextSequence: number | null;
  maxSequence: number;
  textLimits: { min: number; max: number };
  /** CT-e e CT-e OS exigem as correções (grupo, campo, valor); a NF-e é só o texto. */
  requiresChanges: boolean;
  /** Literal obrigatória do evento (xCondUso) e a fonte; a tela mostra e a pessoa confirma. */
  conditionOfUse: { text: string; source: string; version: string } | null;
  forbidden: ReadonlyArray<{ id: string; text: string; source: string }>;
  consolidationNotice: string;
  previousLetters: CorrectionLetterView[];
  /** Problema do texto/das correções informados (a prévia mostra, não lança). */
  textProblem: string | null;
  changesProblem: string | null;
  /** Heurística: o texto parece corrigir valor, imposto, cadastro ou data. Não bloqueia. */
  warnings: CorrectionWarning[];
  previewHash: string;
}

export interface CorrectLetterInput {
  text: string;
  /** CT-e e CT-e OS: o que muda (grupo, campo, novo valor, item). */
  changes?: CteCorrectionChange[];
  previewHash: string;
  idempotencyKey: string;
}

export interface CorrectLetterResult {
  letter: CorrectionLetterView;
  document: FiscalDocumentV2;
  warnings: CorrectionWarning[];
  /** XML do evento guardado pela G1 nesta chamada (falha → a rotina `arquivo-fiscal-pendente` tenta de novo). */
  archived: boolean;
  /** `pendente` = o emissor ainda não devolveu a prova; repita com a mesma chave. */
  message: string | null;
  /** nSeqEvento do emissor diferente do do DZ23 (a carta está registrada; as próximas ficam bloqueadas). */
  sequenceDivergence: { expected: number; provider: number } | null;
}

/** Porta do arquivo fiscal da G1 (`FiscalArchiveService.store`). */
export interface CorrectionLetterArchivePort<Tx = unknown> {
  store(tx: Tx, ctx: FiscalArchiveContext, input: FiscalFileStoreInput): Promise<FiscalFileStoreResult>;
}

export interface FiscalCorrectionLetterLogger {
  error(context: Record<string, unknown>, message: string): void;
}

export interface FiscalCorrectionLetterServiceDeps<Tx = unknown> {
  backend: CorrectionLetterBackend<Tx>;
  /** Roteador da D5: a carta vai SEMPRE ao provedor e ambiente que emitiram. */
  providers: FiscalProviderResolver;
  clock: { now(): Date };
  /** G1: guarda o XML do evento depois de `registrada` (fora da transação do pedido; nunca lança). */
  archive?: CorrectionLetterArchivePort<Tx>;
  logger?: FiscalCorrectionLetterLogger;
  /** A fila do que sai (com Postgres, sempre). O registro de cada envio é a carta. */
  queue?: FiscalEventQueue<Tx>;
}

/** Interface do plano (F4-E2). */
export interface FiscalCorrectionLetterServicePort {
  preview(ctx: FiscalActorContext, documentId: string, input?: { text?: unknown; changes?: unknown }): Promise<CorrectionLetterPreview>;
  correct(ctx: FiscalActorContext, documentId: string, input: CorrectLetterInput): Promise<CorrectLetterResult>;
}

const MAX_MESSAGE = 500;
/** FIX-DS-B (item 4): a rotina só pega a carta parada há mais que isso (não disputa com o pedido no ar). */
const CCE_RECHECK_MIN_AGE_MS = 2 * 60_000;
const CCE_SYSTEM_ACTOR = 'sistema:carta-correcao-pendente';
const CCE_EVENT_TYPE = '110110';
/** cStat de evento registrado (MOC 7.0, item 5.2): 135 vinculado; 136 registrado sem vínculo. */
const CCE_REGISTERED_STATUS: ReadonlySet<string> = new Set(['135', '136']);

/** Trilha da rotina (ator sistema), na transação da mudança. */
export type CorrectionLetterSystemAudit = (scope: FiscalScope, event: FiscalAuditEventInput, tx: unknown) => Promise<void>;

export interface CorrectionLetterReconcileReport {
  /** Cartas pendentes reconsultadas nesta rodada. */
  processed: number;
  /** Saíram de `pendente` (registrada, rejeitada ou não enviada). */
  concluded: number;
  failed: number;
}

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

const registered = (letters: readonly CorrectionLetterRow[]) => letters.filter((letter) => letter.state === 'registrada');

/** Próxima sequência = última REGISTRADA + 1 (a rejeitada e a não enviada não consomem número). */
export function nextCorrectionSequence(letters: readonly CorrectionLetterRow[]): number {
  return registered(letters).reduce((max, letter) => Math.max(max, letter.sequence), 0) + 1;
}

/** `previewHash` da carta: a nota, a versão da linha, a situação, a sequência, as cartas anteriores, o texto e as correções. */
export function correctionPreviewHash(input: {
  documentId: string;
  rowVersion: number;
  status: string;
  nextSequence: number | null;
  letters: ReadonlyArray<Pick<CorrectionLetterRow, 'id' | 'state' | 'sequence'>>;
  text: string | null;
  changes: readonly CteCorrectionChange[] | null;
  conditionVersion: string | null;
}): string {
  // O prefixo `cce-preview` separa este domínio de hash do hash do pedido (`correctionRequestHash`).
  return sha256Text(JSON.stringify({
    operation: 'cce-preview', documentId: input.documentId.toLowerCase(), rowVersion: input.rowVersion, status: input.status, nextSequence: input.nextSequence,
    letters: input.letters.map((letter) => `${letter.id}:${letter.state}:${letter.sequence}`), textHash: input.text === null ? null : sha256Text(input.text),
    changesHash: input.changes === null ? null : correctionRequestHash(input.documentId, '', input.changes), conditionVersion: input.conditionVersion,
  }));
}

export function toCorrectionLetterView(row: CorrectionLetterRow, sending?: FiscalEventSending | null): CorrectionLetterView {
  return {
    id: row.id, documentId: row.documentId, sequence: row.sequence, state: row.state, text: row.text, changes: row.changes, protocol: row.protocol,
    registeredAt: row.registeredAt, providerSequence: row.providerSequence !== null && row.providerSequence !== row.sequence ? row.providerSequence : null,
    rejection: row.rejection, requestedBy: row.requestedBy, createdAt: row.createdAt, concludedAt: row.concludedAt,
    ...(sending === undefined ? {} : { sending }),
  };
}

function canSend(resolved: ResolvedFiscalProvider, type: FiscalDocumentRow['type']): boolean {
  const capabilities = resolved.client.capabilities();
  const byModel = capabilities.byModel[type];
  const declared = byModel ? byModel.events.includes('carta_correcao') : capabilities.correctionLetter;
  return declared && (type === 'nfe' || typeof resolved.client.registerEvent === 'function');
}

type Evaluation =
  | { allowed: true; model: CceModel; nextSequence: number; letters: CorrectionLetterRow[] }
  | { allowed: false; code: FiscalCorrectionLetterErrorCode; reason: string; details: Record<string, unknown>; model: CceModel | null; nextSequence: number | null; letters: CorrectionLetterRow[] };

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

class LostRace extends Error {}

type CheckedRequest =
  | { kind: 'done'; row: FiscalDocumentRow; letter: CorrectionLetterRow }
  | { kind: 'send'; row: FiscalDocumentRow; letter: CorrectionLetterRow; model: CceModel }
  | { kind: 'new'; row: FiscalDocumentRow; model: CceModel; text: string; changes: CteCorrectionChange[] | null; requestHash: string; nextSequence: number; reopen: CorrectionLetterRow | null };

type SendResult = { event?: ProviderEventOutcome; error?: Error & { code: string }; notReached: boolean };

export class FiscalCorrectionLetterService<Tx = unknown> implements FiscalCorrectionLetterServicePort {
  constructor(private readonly deps: FiscalCorrectionLetterServiceDeps<Tx>) {}

  private get documents() {
    return this.deps.backend.documents.repository;
  }

  private get letters() {
    return this.deps.backend.letters;
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  /* ---------------------------------------------- prévia ---------------------------------------------- */

  async preview(ctx: FiscalActorContext, documentId: string, input: { text?: unknown; changes?: unknown } = {}): Promise<CorrectionLetterPreview> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.find(tx, ctx, documentId);
      const availability = cceAvailability(row.type);
      const hasText = input.text !== undefined && input.text !== null && input.text !== '';
      const textCheck = hasText ? checkCorrectionText(input.text) : null;
      const text = textCheck?.ok ? textCheck.text : null;
      let changes: CteCorrectionChange[] | null = null;
      let changesProblem: string | null = null;
      if (availability.available && availability.model !== 'nfe' && input.changes !== undefined) {
        const checked = checkCteChanges(availability.model, input.changes);
        if (checked.ok) changes = checked.changes;
        else changesProblem = checked.reason;
      }
      const evaluation = await this.evaluate(tx, ctx, row, text, changes, null);
      const model = evaluation.model;
      const forbidden = model === null ? [] : CCE_FORBIDDEN[model === 'nfe' ? 'nfe' : 'cte'];
      const sending = await this.deps.queue?.sending(tx, ctx, evaluation.letters.map((letter) => letter.id));
      const condition = model === null ? null : conditionOfUseFor(model);
      return {
        allowed: evaluation.allowed,
        ...(evaluation.allowed ? {} : { code: evaluation.code, reason: evaluation.reason }),
        model,
        nextSequence: evaluation.nextSequence,
        maxSequence: CCE_MAX_SEQUENCE,
        textLimits: { min: CCE_MIN_TEXT, max: CCE_MAX_TEXT },
        requiresChanges: model !== null && model !== 'nfe',
        conditionOfUse: condition,
        forbidden,
        consolidationNotice: CCE_CONSOLIDATION_NOTICE,
        previousLetters: evaluation.letters.map((letter) => toCorrectionLetterView(letter, sending ? sending.get(letter.id) ?? null : undefined)),
        textProblem: textCheck && !textCheck.ok ? textCheck.reason : null,
        changesProblem,
        warnings: text === null ? [] : correctionTextWarnings(text),
        previewHash: correctionPreviewHash({
          documentId: row.id, rowVersion: row.rowVersion, status: row.status, nextSequence: evaluation.nextSequence, letters: evaluation.letters,
          text, changes, conditionVersion: condition?.version ?? null,
        }),
      };
    });
  }

  /* ---------------------------------------------- carta ---------------------------------------------- */

  async correct(ctx: FiscalActorContext, documentId: string, input: CorrectLetterInput): Promise<CorrectLetterResult> {
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < 16 || input.idempotencyKey.length > 128) {
      throw new FiscalCorrectionLetterError('FISCAL_CCE_KEY_INVALID');
    }
    if (typeof input.previewHash !== 'string' || !PREVIEW_HASH_PATTERN.test(input.previewHash)) throw new FiscalCorrectionLetterError('FISCAL_CCE_PREVIEW_STALE');
    const keyHash = idempotencyKeyHash(input.idempotencyKey);
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };

    // T1: modelo, texto, idempotência, estado, sequência e prévia (sem gravar nada).
    const checked = await this.deps.backend.transaction(scope, (tx) => this.check(tx, ctx, documentId, input, keyHash));
    if (checked.kind === 'done') return this.finish(ctx, checked.row, checked.letter, false, null);

    // Provedor e ambiente que emitiram (D5); sem conexão → o erro do roteador (nada gravado).
    const resolved = await this.deps.providers.forDocument(scope, checked.row);
    if (!canSend(resolved, checked.row.type)) throw new FiscalCorrectionLetterError('FISCAL_CCE_CAPABILITY_UNAVAILABLE');
    assertEventRepeatable(resolved.providerId);

    // T2: reserva a carta (sequência única por nota) ou retoma a pendente da mesma chave.
    const reserved = await this.deps.backend.transaction(scope, (tx) => this.reserve(tx, ctx, checked, keyHash));
    if (reserved.kind === 'done') return this.finish(ctx, reserved.row, reserved.letter, false, null);

    const turn = reserved.queued?.turn ?? null;
    if (reserved.queued && !turn) return this.finish(ctx, reserved.row, reserved.letter, false, null);

    const sent = asksFirst(turn) ? await this.recheckThenSend(resolved, reserved.row, reserved.model, reserved.letter, turn) : await this.send(resolved, reserved.row, reserved.model, reserved.letter, turn);
    let outcome: { row: FiscalDocumentRow; letter: CorrectionLetterRow; error?: Error; divergence: CorrectLetterResult['sequenceDivergence']; message: string | null };
    try {
      outcome = await this.deps.backend.transaction(scope, (tx) => this.apply(tx, ctx, reserved.row, reserved.letter, sent, turn));
    } catch (error) {
      if (!(error instanceof LostRace)) throw error;
      // Outra chamada com a mesma chave concluiu antes: devolve o que ficou gravado.
      const winner = await this.deps.backend.transaction(scope, async (tx) => {
        const letter = await this.letters.findById(tx, scope, reserved.letter.id);
        if (turn && letter && letter.state !== 'pendente') await this.deps.queue!.finish(tx, scope, turn, settledBy(letter));
        return letter;
      });
      if (!winner) throw new FiscalCorrectionLetterError('FISCAL_CCE_CONCURRENT_UPDATE');
      return this.finish(ctx, reserved.row, winner, false, null);
    }
    const archived = outcome.letter.state === 'registrada'
      ? await this.archiveEvent(ctx, scope, resolved, outcome.row, outcome.letter, sent.event?.xml)
      : false;
    if (outcome.error) throw outcome.error;
    return this.finish(ctx, outcome.row, outcome.letter, archived, outcome.divergence, outcome.message);
  }

  /** A rotina `eventos-de-nota`: a carta que ficou na fila. Lança quando a autoridade recusou ou o pedido não saiu (já gravado). */
  async sendQueued(ctx: FiscalActorContext, turn: FiscalEventTurn): Promise<void> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const found = await this.deps.backend.transaction(scope, async (tx) => {
      const letter = await this.letters.findById(tx, scope, turn.recordId);
      const row = letter ? await this.documents.findById(tx, scope, letter.documentId) : null;
      const availability = row ? cceAvailability(row.type) : null;
      if (letter?.state === 'pendente' && row && availability?.available) return { letter, row, model: availability.model };
      await this.deps.queue!.finish(tx, scope, turn, settledBy(letter));
      return null;
    });
    if (!found) return;
    const { letter, row, model } = found;
    const resolved = await this.deps.providers.forDocument(scope, row);
    const sent: SendResult = asksFirst(turn) ? await this.recheckThenSend(resolved, row, model, letter, turn)
      : row.status === 'autorizada' ? await this.send(resolved, row, model, letter, turn) : { error: notAuthorized(row), notReached: true };
    // `LostRace`: outra chamada concluiu, ou a vez venceu. A próxima volta confere e encerra o envio.
    const outcome = await this.deps.backend.transaction(scope, (tx) => this.apply(tx, ctx, row, letter, sent, turn)).catch((error: unknown) => {
      if (error instanceof LostRace) return null;
      throw error;
    });
    if (outcome?.letter.state === 'registrada') await this.archiveEvent(ctx, scope, resolved, outcome.row, outcome.letter, sent.event?.xml);
    if (outcome?.error) throw outcome.error;
  }

  /* ---------------------------------------------- rotina ---------------------------------------------- */

  /**
   * FIX-DS-B (item 4, PEND-75): rotina `carta-correcao-pendente` — por empresa, as cartas `pendente` paradas há mais de 2 min (o
   * pedido saiu e o emissor não devolveu a prova). Para cada uma, no provedor e ambiente que EMITIRAM a nota: consulta o XML do
   * evento (`downloadXml`, evento `carta_correcao` com a sequência da carta) — tpEvento 110110, a mesma nSeqEvento, cStat 135/136
   * e o protocolo com os dígitos do modelo → `registrada` SEM reenviar; o emissor diz que não tem o XML → reenvia o MESMO pedido
   * (mesma chave do evento); a consulta falhou na rede → continua `pendente` (nunca reenvia na dúvida). Grava o resultado com a
   * trilha `fiscal.cce.result` (ator sistema) e guarda o XML do evento (G1). Nunca pede carta nova (regra 6).
   */
  async reconcilePending(scope: FiscalScope, options: { audit: CorrectionLetterSystemAudit; limit?: number }): Promise<CorrectionLetterReconcileReport> {
    const report: CorrectionLetterReconcileReport = { processed: 0, concluded: 0, failed: 0 };
    const before = new Date(this.now().getTime() - CCE_RECHECK_MIN_AGE_MS).toISOString();
    // As que têm envio na fila são da rotina `eventos-de-nota`: aqui ficam só as de antes dela.
    const pending = await this.deps.backend.transaction(scope, async (tx) => {
      const letters = await this.letters.listPending(tx, scope, { createdBefore: before, limit: options.limit ?? 25 });
      const queued = await this.deps.queue?.latest(tx, scope, letters.map((letter) => letter.id));
      return letters.filter((letter) => !queued?.has(letter.id));
    });
    const ctx: FiscalActorContext = { ...scope, actorId: CCE_SYSTEM_ACTOR, actorKind: 'sistema', ownOnly: false, audit: (event, tx) => options.audit(scope, event, tx) };
    for (const letter of pending) {
      try {
        const row = await this.deps.backend.transaction(scope, (tx) => this.documents.findById(tx, scope, letter.documentId));
        const availability = row ? cceAvailability(row.type) : null;
        if (!row || !availability?.available) throw new FiscalCorrectionLetterError('FISCAL_DOCUMENT_NOT_FOUND');
        const resolved = await this.deps.providers.forDocument(scope, row);
        report.processed += 1;
        const sent = await this.recheckThenSend(resolved, row, availability.model, letter);
        let outcome: Awaited<ReturnType<FiscalCorrectionLetterService<Tx>['apply']>>;
        try {
          outcome = await this.deps.backend.transaction(scope, (tx) => this.apply(tx, ctx, row, letter, sent));
        } catch (error) {
          // Uma chamada da pessoa concluiu a carta antes: vale a dela.
          if (error instanceof LostRace) continue;
          throw error;
        }
        if (outcome.letter.state !== 'pendente') report.concluded += 1;
        if (outcome.letter.state === 'registrada') await this.archiveEvent(ctx, scope, resolved, outcome.row, outcome.letter);
      } catch (error) {
        report.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.cce.recheck_failed', letterId: letter.id, code: (error as { code?: string }).code ?? null },
          'carta de correção pendente não reconsultada nesta rodada');
      }
    }
    return report;
  }

  /** Consulta o XML do evento antes de reenviar (ver `reconcilePending`). Nunca lança. */
  private async recheckThenSend(resolved: ResolvedFiscalProvider, row: FiscalDocumentRow, model: CceModel, letter: CorrectionLetterRow, turn: FiscalEventTurn | null = null): Promise<SendResult> {
    let body: Uint8Array;
    try {
      body = await resolved.client.downloadXml(resolved.context, { type: row.type, reference: row.reference, event: { kind: 'carta_correcao', sequence: letter.sequence } });
    } catch (error) {
      // "Não tenho o XML" (recusa ou capacidade): a autoridade não tem a carta → reenvia o mesmo pedido. Rede: fica pendente.
      if (isProviderError(error) && (error.code === 'FISCAL_PROVIDER_REJECTED' || error.code === 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE')) {
        // A nota deixou de estar autorizada: a carta não vai de novo. Se a primeira valeu, a prova ainda aparece na consulta.
        if (row.status !== 'autorizada') return { error: notAuthorized(row), notReached: false };
        const sent = await this.send(resolved, row, model, letter, turn);
        return sent.event ? { ...sent, event: refusedAgain(sent.event, resolved.providerId, false) } : sent;
      }
      const code = isProviderError(error) ? error.code : 'FISCAL_PROVIDER_UNEXPECTED_ERROR';
      return { error: Object.assign(new Error('A consulta da carta de correção no emissor falhou.'), { code }), notReached: false };
    }
    const proof = cceProofFromXml(row.type, letter.sequence, body);
    if (proof) return { event: { status: 'registrado', protocol: proof.protocol, sequence: letter.sequence, ...(proof.registeredAt ? { registeredAt: proof.registeredAt } : {}), raw: { origem: 'consulta_xml_evento' } }, notReached: false };
    // O XML existe mas não prova esta carta: na dúvida, continua pendente.
    return { event: { status: 'situacao_incerta', raw: { origem: 'consulta_xml_evento' } }, notReached: false };
  }

  /* ---------------------------------------------- etapas ---------------------------------------------- */

  private async check(tx: Tx, ctx: FiscalActorContext, documentId: string, input: CorrectLetterInput, keyHash: string): Promise<CheckedRequest> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const row = await this.find(tx, ctx, documentId);
    const availability = cceAvailability(row.type);
    if (!availability.available) throw new FiscalCorrectionLetterError('FISCAL_CCE_NOT_AVAILABLE', availability.orientation, { source: availability.source, type: row.type });
    const model = availability.model;
    const textCheck = checkCorrectionText(input.text);
    if (!textCheck.ok) throw new FiscalCorrectionLetterError('FISCAL_CCE_TEXT_INVALID', textCheck.reason, { min: CCE_MIN_TEXT, max: CCE_MAX_TEXT });
    let changes: CteCorrectionChange[] | null = null;
    if (model !== 'nfe') {
      const changesCheck = checkCteChanges(model, input.changes);
      if (!changesCheck.ok) throw new FiscalCorrectionLetterError(changesCheck.code, changesCheck.reason, changesCheck.field ? { ...changesCheck.field } : undefined);
      changes = changesCheck.changes;
    } else if (input.changes !== undefined && !(Array.isArray(input.changes) && input.changes.length === 0)) {
      throw new FiscalCorrectionLetterError('FISCAL_CCE_CHANGES_INVALID', 'Na NF-e a carta é só o texto da correção; grupo e campo são do CT-e.');
    }
    const text = textCheck.text;
    const requestHash = correctionRequestHash(row.id, text, changes);

    const existing = await this.letters.findByKey(tx, scope, keyHash);
    if (existing) {
      if (existing.documentId !== row.id || existing.requestHash !== requestHash) throw new FiscalCorrectionLetterError('FISCAL_CCE_IDEMPOTENCY_CONFLICT');
      if (existing.state === 'registrada') return { kind: 'done', row, letter: existing };
      if (existing.state === 'rejeitada') throw rejectedError(existing);
      if (existing.state === 'pendente') {
        if (row.status !== 'autorizada') throw new FiscalCorrectionLetterError('FISCAL_CCE_NOT_ALLOWED', undefined, { status: row.status });
        return { kind: 'send', row, letter: existing, model };
      }
    }

    // Chave perdida: o MESMO pedido (nota + texto + correções) com chave nova retoma a carta que ficou pendente, em vez de pedir outra.
    if (!existing && row.status === 'autorizada') {
      const pendingSame = (await this.letters.list(tx, scope, row.id)).find((letter) => letter.state === 'pendente' && letter.requestHash === requestHash);
      if (pendingSame) return { kind: 'send', row, letter: pendingSame, model };
    }

    const evaluation = await this.evaluate(tx, ctx, row, text, changes, existing?.id ?? null);
    if (!evaluation.allowed) {
      // Clique duplo: entre a leitura da chave (livre) e a lista de cartas, a outra chamada com a MESMA chave gravou a carta, que
      // aqui apareceria como "outra pendente" ou "repetida". Cada comando lê o que já foi confirmado (READ COMMITTED): relida a
      // chave, a carta é a desta chamada e segue o caminho da chave já usada (uma releitura só: agora `existing` não é nulo).
      if (!existing && (evaluation.code === 'FISCAL_CCE_PENDING' || evaluation.code === 'FISCAL_CCE_DUPLICATE')
        && await this.letters.findByKey(tx, scope, keyHash)) {
        return this.check(tx, ctx, documentId, input, keyHash);
      }
      throw new FiscalCorrectionLetterError(evaluation.code, evaluation.reason, evaluation.details);
    }
    const expected = correctionPreviewHash({
      documentId: row.id, rowVersion: row.rowVersion, status: row.status, nextSequence: evaluation.nextSequence, letters: evaluation.letters, text, changes,
      conditionVersion: conditionOfUseFor(model).version,
    });
    if (expected !== input.previewHash) throw new FiscalCorrectionLetterError('FISCAL_CCE_PREVIEW_STALE');
    return { kind: 'new', row, model, text, changes, requestHash, nextSequence: evaluation.nextSequence, reopen: existing ?? null };
  }

  /** T2. `kind: 'done'` quando outra chamada com a mesma chave já concluiu a carta. */
  private async reserve(tx: Tx, ctx: FiscalActorContext, checked: Exclude<CheckedRequest, { kind: 'done' }>, keyHash: string):
    Promise<{ kind: 'send'; row: FiscalDocumentRow; letter: CorrectionLetterRow; model: CceModel; queued?: FiscalEventQueued | undefined } | { kind: 'done'; row: FiscalDocumentRow; letter: CorrectionLetterRow }> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const current = await this.documents.findById(tx, scope, checked.row.id);
    if (!current) throw new FiscalCorrectionLetterError('FISCAL_DOCUMENT_NOT_FOUND');
    if (current.status !== 'autorizada') throw new FiscalCorrectionLetterError('FISCAL_CCE_NOT_ALLOWED', undefined, { status: current.status });
    // Carta que já tinha saído: quem manda pergunta antes.
    if (checked.kind === 'send') return { kind: 'send', row: current, letter: checked.letter, model: checked.model, queued: await this.put(tx, ctx, checked.letter, true) };

    let letter: CorrectionLetterRow | null;
    if (checked.reopen) letter = await this.letters.reopen(tx, scope, checked.reopen.id, checked.nextSequence);
    else {
      letter = await this.letters.insertPending(tx, {
        tenantId: ctx.tenantId, companyId: ctx.companyId, documentId: current.id, sequence: checked.nextSequence, text: checked.text, changes: checked.changes,
        keyHash, requestHash: checked.requestHash, requestedBy: ctx.actorId, createdAt: this.now().toISOString(),
      });
    }
    if (!letter) {
      // Conflito: ou a mesma chave acabou de gravar (clique duplo) ou outra carta tomou a sequência.
      const same = await this.letters.findByKey(tx, scope, keyHash);
      if (same && same.documentId === current.id && same.requestHash === checked.requestHash) {
        if (same.state === 'registrada') return { kind: 'done', row: current, letter: same };
        if (same.state === 'pendente') return { kind: 'send', row: current, letter: same, model: checked.model, queued: await this.put(tx, ctx, same, true) };
      }
      throw new FiscalCorrectionLetterError('FISCAL_CCE_CONCURRENT_UPDATE');
    }
    await ctx.audit({
      action: 'fiscal.cce.request', resource: 'fiscal_document', recordId: current.id,
      summary: `Pedido da carta de correção nº ${letter.sequence} da ${FISCAL_MODEL_INFO[current.type].label} enviado ao emissor que a autorizou.`,
      after: { sequence: letter.sequence, state: letter.state, textLength: letter.text.length, changes: letter.changes?.length ?? 0, providerId: current.providerId, environment: current.environment },
    }, tx);
    return { kind: 'send', row: current, letter, model: checked.model, queued: await this.put(tx, ctx, letter, false) };
  }

  private async put(tx: Tx, ctx: FiscalActorContext, letter: CorrectionLetterRow, repeat: boolean): Promise<FiscalEventQueued | undefined> {
    const queued = await this.deps.queue?.put(tx, ctx, { kind: 'nota_corrigir', recordId: letter.id, sendKey: `${letter.requestHash}:${letter.sequence}`, requestedBy: ctx.actorId, replaces: true,
      ...(repeat ? { request: { repeat } } : {}) });
    if (queued?.busy) throw new FiscalCorrectionLetterError('FISCAL_CCE_CONCURRENT_UPDATE');
    return queued;
  }

  /** Chama o provedor; nunca lança. `notReached` só quando é certo que o pedido não saiu. */
  private async send(resolved: ResolvedFiscalProvider, row: FiscalDocumentRow, model: CceModel, letter: CorrectionLetterRow, turn: FiscalEventTurn | null = null): Promise<SendResult> {
    const late = lateFor(turn);
    if (late) return late;
    try {
      if (model === 'nfe') {
        return { event: await resolved.client.correctionLetter(resolved.context, { reference: row.reference, text: letter.text }), notReached: false };
      }
      const register = resolved.client.registerEvent;
      if (typeof register !== 'function') throw new FiscalCorrectionLetterError('FISCAL_CCE_CAPABILITY_UNAVAILABLE');
      const event = await register.call(resolved.client, resolved.context, {
        type: row.type, reference: row.reference, kind: 'carta_correcao',
        // Estável por (nota, sequência, pedido): repetir a mesma chave reenvia com a mesma chave do evento (o emissor devolve o mesmo).
        idempotencyKey: `cce-${row.reference}-${letter.sequence}-${letter.requestHash.slice(0, 16)}`,
        data: providerEventData(model, letter.text, letter.changes),
      });
      return { event, notReached: false };
    } catch (error) {
      if (error instanceof FiscalCorrectionLetterError) throw error;
      if (isProviderError(error)) return { error, notReached: !mayHaveReachedProvider(error.code) };
      return { error: Object.assign(new Error('Falha inesperada ao falar com o emissor fiscal.'), { code: 'FISCAL_PROVIDER_UNEXPECTED_ERROR' }), notReached: false };
    }
  }

  private async apply(tx: Tx, ctx: FiscalActorContext, row: FiscalDocumentRow, letter: CorrectionLetterRow, sent: SendResult, turn: FiscalEventTurn | null = null):
    Promise<{ row: FiscalDocumentRow; letter: CorrectionLetterRow; error?: Error; divergence: CorrectLetterResult['sequenceDivergence']; message: string | null }> {
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    // Quem concluir primeiro (mesma chave em duas chamadas) fica com a carta; a outra devolve o que ficou gravado.
    if (!(await this.letters.lockPending(tx, scope, letter.id))) throw new LostRace();
    const at = this.now().toISOString();
    const event = sent.event;
    const protocol = event?.status === 'registrado' && isModelEventProtocol(row.type, event.protocol) ? event.protocol : null;
    const providerSequence = event && Number.isSafeInteger(event.sequence) && (event.sequence as number) >= 1 && (event.sequence as number) <= CCE_MAX_SEQUENCE
      ? (event.sequence as number) : null;

    let concluded: CorrectionLetterRow | null;
    let error: Error | undefined;
    let divergence: CorrectLetterResult['sequenceDivergence'] = null;
    let message: string | null = null;

    if (protocol !== null && event) {
      // Prova do evento: protocolo com os dígitos do modelo. A linha do tempo só recebe a carta registrada (sequência = nSeqEvento).
      const registeredAt = typeof event.registeredAt === 'string' && Number.isFinite(Date.parse(event.registeredAt)) ? new Date(Date.parse(event.registeredAt)).toISOString() : null;
      const timeline = await this.documents.appendEvent(tx, scope, {
        documentId: row.id, kind: 'cce', result: 'registrado', statusBefore: row.status, statusAfter: row.status, protocol, providerStatus: 'evento_registrado',
        httpStatus: null, errorCode: null, message: `Carta de correção nº ${letter.sequence} registrada pela autoridade.`, actorId: ctx.actorId, actorKind: ctx.actorKind,
        occurredAt: at,
      });
      concluded = await this.letters.conclude(tx, scope, letter.id, {
        state: 'registrada', protocol, eventId: timeline.id, registeredAt, providerSequence: providerSequence ?? letter.sequence, concludedAt: at,
      });
      if (!concluded) throw new LostRace();
      if (providerSequence !== null && providerSequence !== letter.sequence) {
        divergence = { expected: letter.sequence, provider: providerSequence };
        await ctx.audit({
          action: 'fiscal.cce.sequence_diverged', resource: 'fiscal_document', recordId: row.id,
          summary: `O emissor registrou a carta com o número ${providerSequence}, mas o DZ23 esperava ${letter.sequence}. Novas cartas desta nota ficam bloqueadas até a conferência.`,
          after: { expected: letter.sequence, provider: providerSequence },
        }, tx);
      }
    } else if (event?.status === 'rejeitado') {
      const code = (event.rejection?.code ?? 'rejeitado').slice(0, 60);
      const reason = (event.rejection?.message ?? ERRORS.FISCAL_CCE_REJECTED.message).slice(0, MAX_MESSAGE);
      concluded = await this.letters.conclude(tx, scope, letter.id, { state: 'rejeitada', rejection: { code, message: reason }, concludedAt: at });
      if (!concluded) throw new LostRace();
      error = new FiscalCorrectionLetterError('FISCAL_CCE_REJECTED', `A autoridade recusou a carta de correção: ${reason} A nota continua autorizada e a carta não conta.`, { authorityCode: code });
    } else if (sent.error && sent.notReached && !asksFirst(turn)) {
      concluded = await this.letters.conclude(tx, scope, letter.id, { state: 'nao_enviada', concludedAt: at });
      if (!concluded) throw new LostRace();
      error = sent.error instanceof FiscalCorrectionLetterError ? sent.error : new FiscalCorrectionLetterError('FISCAL_CCE_NOT_SENT', undefined, { providerCode: sent.error.code });
    } else {
      // 2xx sem a prova, processando, situação incerta ou erro que pode ter chegado: a carta continua pendente.
      concluded = letter;
      message = 'O emissor ainda não devolveu o protocolo do evento da carta de correção. A carta só conta como registrada com esse protocolo; repita o envio com a mesma chave para o DZ23 perguntar de novo.';
    }

    // A vez venceu no meio: desfaz, e quem a tomou grava.
    if (turn && !await this.deps.queue!.finish(tx, scope, turn, concluded.state === 'pendente' ? askLater(turn, sent.error?.code) : settledBy(concluded, sent.error?.code))) throw new LostRace();

    await ctx.audit({
      action: 'fiscal.cce.result', resource: 'fiscal_document', recordId: row.id,
      summary: `Resultado da carta de correção nº ${letter.sequence}: ${concluded.state}.`,
      after: {
        sequence: letter.sequence, state: concluded.state, protocol: concluded.protocol, providerSequence, errorCode: sent.error?.code ?? concluded.rejection?.code ?? null,
      },
    }, tx);
    return error ? { row, letter: concluded, error, divergence, message } : { row, letter: concluded, divergence, message };
  }

  /**
   * G1: guarda o XML do evento (`xml_evento`). FIX-CODEX-O6 (C8): os bytes que o adaptador já leu na resposta do pedido (a Focus
   * só os entrega ali, no CT-e) vão direto; sem eles, baixa do provedor que emitiu. Nunca lança.
   */
  private async archiveEvent(
    ctx: FiscalActorContext, scope: FiscalScope, resolved: ResolvedFiscalProvider, row: FiscalDocumentRow, letter: CorrectionLetterRow, firstRead?: Uint8Array,
  ): Promise<boolean> {
    const archive = this.deps.archive;
    if (!archive || letter.eventId === null) return false;
    try {
      const body = firstRead ?? await resolved.client.downloadXml(resolved.context, {
        type: row.type, reference: row.reference, event: { kind: 'carta_correcao', sequence: letter.providerSequence ?? letter.sequence },
      });
      await this.deps.backend.transaction(scope, (tx) => archive.store(tx, ctx, { documentId: row.id, kind: 'xml_evento', eventId: letter.eventId as string, body, source: resolved.providerId }));
      return true;
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.cce.archive_failed', documentId: row.id, sequence: letter.sequence, code: (error as { code?: string }).code ?? null },
        'XML do evento da carta de correção não guardado agora; a rotina de arquivo tenta de novo');
      return false;
    }
  }

  /* ---------------------------------------------- auxiliares ---------------------------------------------- */

  private async find(tx: Tx, ctx: FiscalActorContext, documentId: string): Promise<FiscalDocumentRow> {
    if (typeof documentId !== 'string' || !UUID_PATTERN.test(documentId)) throw new FiscalCorrectionLetterError('FISCAL_DOCUMENT_NOT_FOUND');
    const row = await this.documents.findById(tx, ctx, documentId, ctx.ownOnly ? ctx.actorId : undefined);
    if (!row) throw new FiscalCorrectionLetterError('FISCAL_DOCUMENT_NOT_FOUND');
    return row;
  }

  /** Estado da nota e das cartas: pode enviar? Qual o número da próxima? (texto e correções, quando já conferidos, entram na conferência de duplicidade). */
  private async evaluate(tx: Tx, scope: FiscalScope, row: FiscalDocumentRow, text: string | null, changes: CteCorrectionChange[] | null, selfId: string | null): Promise<Evaluation> {
    const letters = await this.letters.list(tx, scope, row.id);
    const availability = cceAvailability(row.type);
    if (!availability.available) {
      return {
        allowed: false, code: 'FISCAL_CCE_NOT_AVAILABLE', reason: availability.orientation, details: { source: availability.source, type: row.type },
        model: null, nextSequence: null, letters,
      };
    }
    const model = availability.model;
    const refuse = (code: FiscalCorrectionLetterErrorCode, details: Record<string, unknown> = {}, reason?: string): Evaluation => ({
      allowed: false, code, reason: reason ?? ERRORS[code].message, details, model, nextSequence: null, letters,
    });
    if (row.status !== 'autorizada') return refuse('FISCAL_CCE_NOT_ALLOWED', { status: row.status });
    if (registered(letters).some((letter) => letter.providerSequence !== null && letter.providerSequence !== letter.sequence)) {
      return refuse('FISCAL_CCE_SEQUENCE_DIVERGED');
    }
    if (letters.some((letter) => letter.state === 'pendente' && letter.id !== selfId)) {
      return refuse('FISCAL_CCE_PENDING', { sequence: letters.find((letter) => letter.state === 'pendente')?.sequence ?? null });
    }
    const nextSequence = nextCorrectionSequence(letters);
    if (nextSequence > CCE_MAX_SEQUENCE) return refuse('FISCAL_CCE_LIMIT_REACHED', { max: CCE_MAX_SEQUENCE });
    if (text !== null && (model === 'nfe' || changes !== null)) {
      const hash = correctionRequestHash(row.id, text, model === 'nfe' ? null : changes);
      const repeated = letters.find((letter) => letter.id !== selfId && (letter.state === 'registrada' || letter.state === 'pendente') && letter.requestHash === hash);
      if (repeated) return refuse('FISCAL_CCE_DUPLICATE', { sequence: repeated.sequence });
    }
    return { allowed: true, model, nextSequence, letters };
  }

  private async finish(
    ctx: FiscalActorContext, row: FiscalDocumentRow, letter: CorrectionLetterRow, archived: boolean, divergence: CorrectLetterResult['sequenceDivergence'], message: string | null = null,
  ): Promise<CorrectLetterResult> {
    const text = letter.text;
    const { fresh, sending } = await this.deps.backend.transaction(ctx, async (tx) => ({
      fresh: await this.documents.findById(tx, ctx, row.id), sending: this.deps.queue ? (await this.deps.queue.sending(tx, ctx, [letter.id])).get(letter.id) ?? null : undefined,
    }));
    return {
      letter: toCorrectionLetterView(letter, sending), document: toFiscalDocumentView(fresh ?? row), warnings: correctionTextWarnings(text), archived,
      message: message ?? (letter.state === 'pendente' ? 'Carta ainda sem o protocolo do evento.' : null), sequenceDivergence: divergence,
    };
  }
}

/**
 * FIX-DS-B (item 4): prova da CC-e no XML do evento (retEvento): tpEvento 110110, a mesma nSeqEvento, cStat 135 ou 136 (MOC 7.0,
 * item 5.2) e o protocolo com os dígitos do modelo. XML que não lê ou não prova → `null`.
 */
export function cceProofFromXml(type: FiscalDocumentRow['type'], sequence: number, body: Uint8Array): { protocol: string; registeredAt: string | null } | null {
  let inspection: ReturnType<typeof inspectFiscalXml>;
  try {
    inspection = inspectFiscalXml(body);
  } catch {
    return null;
  }
  if (inspection.kind !== 'evento' || inspection.eventType !== CCE_EVENT_TYPE || inspection.eventSequence !== sequence) return null;
  if (inspection.statusCode === null || !CCE_REGISTERED_STATUS.has(inspection.statusCode)) return null;
  if (!isModelEventProtocol(type, inspection.protocol ?? undefined)) return null;
  // FIX-O9 (item 1): a data vem do retorno do evento lido pelo parser seguro (nunca de comentário nem de outro trecho do texto).
  const registeredAt = inspection.eventRegisteredAt;
  const at = registeredAt && Number.isFinite(Date.parse(registeredAt)) ? new Date(Date.parse(registeredAt)).toISOString() : null;
  return { protocol: inspection.protocol as string, registeredAt: at };
}

const notAuthorized = (row: FiscalDocumentRow): FiscalCorrectionLetterError => new FiscalCorrectionLetterError('FISCAL_CCE_NOT_ALLOWED', undefined, { status: row.status });
const settledBy = (letter: CorrectionLetterRow | null, code?: string): OutsideOutcome => (letter?.state === 'registrada' ? { state: 'enviado' }
  : { state: 'nao_saiu', code: letter?.state === 'rejeitada' ? 'FISCAL_CCE_REJECTED' : code ?? 'FISCAL_CCE_NOT_SENT' });

function rejectedError(letter: CorrectionLetterRow): FiscalCorrectionLetterError {
  const reason = letter.rejection?.message ?? ERRORS.FISCAL_CCE_REJECTED.message;
  return new FiscalCorrectionLetterError('FISCAL_CCE_REJECTED', `A autoridade recusou a carta de correção: ${reason} A nota continua autorizada e a carta não conta.`,
    { authorityCode: letter.rejection?.code ?? null });
}
