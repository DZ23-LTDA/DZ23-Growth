/**
 * F4-E3: inutilização de numeração de NF-e (55) e NFC-e (65) (REQ-F4-008; adendo DEC-69: REQ-F4-118, resolve a PEND-42 do lado
 * técnico). A numeração é do emissor (ONB-023): o DZ23 não reserva número; a inutilização nasce de uma LACUNA informada pelo
 * emissor (`GET /v2/{modelo}/series/{serie}`) ou de um pedido explícito da pessoa com faixa, série, modelo e justificativa.
 *
 * Ação sensível (regra 6): pessoa com `fiscal: excluir` (a rota decide antes do corpo), prévia (`preview`) com as
 * consequências e confirmação vinculada ao `previewHash`, justificativa do leiaute (xJust, 15–255), chave de idempotência.
 *
 * Só onde o serviço existe (`void-numbers-rules.ts`): CT-e, MDF-e e os demais modelos recusam com FISCAL_VOID_NOT_AVAILABLE e a
 * fonte; NF-e/NFC-e só enquanto o emissor disser `voidNumbers.available` (e até a data final que ele informar, por modelo).
 * Se o emissor disser que não há mais inutilização, a prévia mostra o motivo e NADA é enviado.
 *
 * `voidRange`:
 *   T0: idempotência (mesma chave + mesmo pedido = o mesmo resultado, sem falar de novo com o emissor; outro pedido →
 *       409 FISCAL_VOID_IDEMPOTENCY_CONFLICT). `rejeitada` devolve a mesma recusa; só `nao_enviada` reabre (volta a
 *       `pendente` e envia); `pendente` (o pedido já saiu) RECONSULTA antes de qualquer reenvio (FIX-DS-B, B-02).
 *   Provedor e ambiente da conexão do estabelecimento (`forIssue`, D5) e capacidade do modelo (409 FISCAL_VOID_NOT_AVAILABLE).
 *   Origem `lacuna_emissor`: a faixa precisa estar inteira numa lacuna que o emissor informou agora.
 *   T1: faixa com nota viva do DZ23 (409 FISCAL_VOID_RANGE_HAS_DOCUMENT) → faixa sobreposta a outra inutilização
 *       (409 FISCAL_VOID_RANGE_OVERLAP) → `previewHash` (409 FISCAL_VOID_PREVIEW_STALE) → grava `pendente` + trilha
 *       `fiscal.void.request`.
 *   Fora de transação: `voidNumbers` no provedor (nunca segura conexão durante a rede).
 *   T3: pelo resultado —
 *     - evento `registrado` + PROVA (protocolo de 15 dígitos; cStat 102 quando informado) → `homologada`;
 *     - recusa da autoridade → `rejeitada` (a faixa fica livre) → 422 FISCAL_VOID_REJECTED (rejeição 998 "Serviço Desativado" →
 *       422 FISCAL_VOID_SERVICE_DISABLED, a NT 2023.002 v1.02);
 *     - não chegou ao emissor → `nao_enviada` (a mesma chave pode tentar de novo) → 503 FISCAL_VOID_NOT_SENT;
 *     - qualquer outra coisa (2xx sem protocolo, processando, tempo esgotado, "faixa já inutilizada" 563/256) → fica
 *       `pendente`: "homologada" só com a prova. Repetir a MESMA chave (ou a rotina `inutilizacao-pendente`, `reconcilePending`)
 *       consulta o emissor que tem a consulta (a Focus) e só reenvia se a autoridade não tiver a faixa; o emissor sem consulta
 *       (o `open_notas_br`) é idempotente pela faixa e o reenvio é a consulta.
 * Trilha `fiscal.void.*` na mesma transação (sem justificativa e sem chave). Relógio injetado.
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { PREVIEW_HASH_PATTERN, UUID_PATTERN, idempotencyKeyHash, sha256Hex } from '../issuance/reference.js';
import { isDocumentKind, isProviderError, mayHaveReachedProvider } from '../providers/index.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';
import { askLater, assertEventRepeatable, asksFirst, lateFor, refusedAgain } from './event-sends.js';
import {
  VOID_MODEL_RULES,
  VOID_NT_NOTICE,
  VOID_NT_SOURCE,
  VOID_ORIGINS,
  checkJustification,
  collapseToRanges,
  parseVoidRange,
  saoPauloDate,
  voidAvailability,
  voidModelOf,
  voidProofFromEvent,
  voidProofSnapshot,
} from './void-numbers-rules.js';

import type { FiscalArchiveAuditEvent } from '../archive/archive.types.js';
import type { FiscalProviderResolver, FiscalScope, ResolvedFiscalProvider } from '../issuance/fiscal-document.types.js';
import type { DocumentKind, ProviderContext, ProviderEventOutcome } from '../providers/index.js';
import type { FiscalEventQueue, FiscalEventQueued, FiscalEventSending, FiscalEventTurn } from './event-sends.js';
import type { OutsideOutcome } from '../../outside-sends/outside-sends.js';
import type { LiveDocumentHit, NumberVoidBackend, NumberVoidRow, VoidSlot } from './void-numbers.repository.js';
import type { VoidAvailability, VoidModel, VoidOrigin, VoidState } from './void-numbers-rules.js';

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_VOID_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira o estabelecimento emitente.' },
  FISCAL_VOID_OWN_ONLY: { status: 403, message: 'Seu perfil só enxerga as próprias notas; a inutilização de numeração é da empresa inteira e fica de fora dele.' },
  FISCAL_VOID_NOT_AVAILABLE: { status: 409, message: 'A inutilização de numeração não existe para este modelo (ou não existe mais). Nada foi enviado.' },
  FISCAL_VOID_CAPABILITY_UNAVAILABLE: { status: 409, message: 'O emissor conectado não faz inutilização deste modelo. Nada foi enviado.' },
  FISCAL_VOID_RANGE_INVALID: {
    status: 400,
    message: 'Confira a série (1 a 3 dígitos) e a faixa de números (início a partir de 1, fim igual ou maior que o início, até 999.999.999).',
  },
  FISCAL_VOID_JUSTIFICATION_INVALID: { status: 400, message: 'A justificativa da inutilização precisa ter de 15 a 255 caracteres, sem caracteres de controle.' },
  FISCAL_VOID_KEY_INVALID: { status: 400, message: 'Chave de envio inválida: use de 16 a 128 caracteres.' },
  FISCAL_VOID_RANGE_HAS_DOCUMENT: {
    status: 409,
    message: 'A faixa contém o número de uma nota fiscal que o DZ23 emitiu (autorizada, cancelada, denegada ou ainda em andamento). Número de nota emitida não se inutiliza: tire esses números da faixa.',
  },
  FISCAL_VOID_RANGE_OVERLAP: { status: 409, message: 'A faixa se sobrepõe a outra inutilização desta série (pedida ou já homologada). Confira o histórico e peça só os números que faltam.' },
  FISCAL_VOID_RANGE_NOT_GAP: {
    status: 409,
    message: 'A faixa não está inteira numa lacuna informada pelo emissor. Atualize as lacunas da série ou peça a inutilização como pedido explícito.',
  },
  FISCAL_VOID_GAPS_UNAVAILABLE: { status: 409, message: 'O emissor conectado não informa as lacunas da série. Peça a inutilização como pedido explícito, com a faixa e a justificativa.' },
  FISCAL_VOID_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada em outro pedido de inutilização. Atualize a tela e confira o histórico de inutilizações.',
  },
  FISCAL_VOID_PREVIEW_STALE: {
    status: 409,
    message: 'A disponibilidade do serviço, as inutilizações da série ou o pedido mudaram depois da prévia. Abra a prévia de novo, confira e confirme.',
  },
  FISCAL_VOID_CONCURRENT_UPDATE: { status: 409, message: 'A inutilização mudou enquanto o DZ23 enviava. Atualize a tela para ver a situação mais recente.' },
  FISCAL_VOID_REJECTED: { status: 422, message: 'A autoridade recusou a inutilização. A faixa continua livre e nada foi inutilizado.' },
  FISCAL_VOID_SERVICE_DISABLED: {
    status: 422,
    message: 'A SEFAZ desativou o serviço de inutilização (rejeição 998 "Serviço Desativado"). Nada foi inutilizado e o DZ23 não tenta de novo.',
  },
  FISCAL_VOID_NOT_SENT: {
    status: 503,
    message: 'O pedido de inutilização não chegou à autoridade (o emissor não recebeu ou recusou antes de transmitir). Nada foi inutilizado; confira a conexão fiscal e tente de novo com a mesma chave.',
  },
} as const;

export type FiscalNumberVoidErrorCode = keyof typeof ERRORS;
export const FISCAL_NUMBER_VOID_ERROR_CODES = Object.keys(ERRORS) as FiscalNumberVoidErrorCode[];

export function fiscalNumberVoidErrorStatus(code: FiscalNumberVoidErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalNumberVoidError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalNumberVoidErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalNumberVoidError';
    this.statusCode = ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export interface NumberVoidAuditEvent {
  action: string;
  resource: 'fiscal_number_void';
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Quem age. `ownOnly` = perfil com "só os seus" em `fiscal`: a inutilização é da empresa, então falha fechada. */
export interface NumberVoidActorContext extends FiscalScope {
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  requestId?: string;
  ownOnly: boolean;
  /** Trilha na MESMA transação da mudança (`fiscal.void.*`). */
  audit(event: NumberVoidAuditEvent, tx: unknown): Promise<void>;
}

export interface NumberVoidRequest {
  establishmentId: string;
  type: DocumentKind;
  series: string;
  from: number;
  to: number;
  /** Padrão `pedido_dono`. */
  origin?: VoidOrigin;
}

export interface NumberVoidPreviewInput extends NumberVoidRequest {
  justification?: string;
}

export interface NumberVoidInput extends NumberVoidRequest {
  justification: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface NumberVoidView {
  id: string;
  establishmentId: string;
  model: VoidModel;
  type: DocumentKind;
  series: string;
  from: number;
  to: number;
  count: number;
  justification: string;
  origin: VoidOrigin;
  providerId: string;
  environment: string;
  state: VoidState;
  protocol: string | null;
  registeredAt: string | null;
  rejection: { code: string; message: string } | null;
  requestedBy: string;
  createdAt: string;
  concludedAt: string | null;
  /** O último envio deste pedido, na fila. */
  sending?: FiscalEventSending | null;
}

export interface NumberVoidPreview {
  allowed: boolean;
  code?: FiscalNumberVoidErrorCode;
  reason?: string;
  type: DocumentKind;
  model: VoidModel | null;
  series: string | null;
  from: number | null;
  to: number | null;
  count: number | null;
  environment: string | null;
  providerId: string | null;
  availability: { available: boolean; until: string | null; reason: string | null; source: string };
  /** A NT que prevê eliminar o serviço (AC, BA e SP), sempre à vista. */
  notice: string;
  noticeSource: string;
  /** Números de nota viva do DZ23 dentro da faixa (até 20). */
  liveNumbers: number[];
  overlaps: Array<{ id: string; from: number; to: number; state: VoidState }>;
  /** Notas deste estabelecimento e modelo ainda sem número definido (em envio ou em dúvida): confira antes de confirmar. */
  unresolvedDocuments: number;
  consequences: string[];
  previewHash: string | null;
}

export interface NumberVoidGaps {
  availability: NumberVoidPreview['availability'];
  type: DocumentKind;
  model: VoidModel | null;
  series: string;
  /** Lacunas que o emissor informou, já sem o que o DZ23 inutilizou ou emitiu. */
  ranges: Array<{ from: number; to: number; count: number }>;
}

export interface NumberVoidListResult {
  items: NumberVoidView[];
  total: number;
}

export interface NumberVoidLogger {
  error(context: Record<string, unknown>, message: string): void;
}

/** Lacunas da série no emissor. Sem a porta (ou sem o método no cliente) → 409 FISCAL_VOID_GAPS_UNAVAILABLE. */
export type NumberVoidGapsReader = (resolved: ResolvedFiscalProvider, req: { type: DocumentKind; series: string }) => Promise<number[]>;

export interface NumberVoidServiceDeps<Tx = unknown> {
  backend: NumberVoidBackend<Tx>;
  /** Roteador da D5: a conexão do estabelecimento para o modelo (provedor e ambiente em que o pedido vale). */
  providers: FiscalProviderResolver;
  clock: { now(): Date };
  gaps?: NumberVoidGapsReader;
  logger?: NumberVoidLogger;
  /** A fila do que sai (com Postgres, sempre). O registro de cada envio é a inutilização. */
  queue?: FiscalEventQueue<Tx>;
  /** FIX-DS-B (item 3): arquivo fiscal (G1) — guarda o XML da inutilização logo depois de homologada. Sem ele, a rotina do arquivo guarda. */
  archive?: NumberVoidArchivePort;
}

/**
 * FIX-DS-B (B-02): porta OPCIONAL do emissor, fora da porta v2 — consulta da inutilização (a Focus: `GET /v2/{nfe|nfce}/inutilizacoes`).
 * `null` = a autoridade não tem a faixa. O `open_notas_br` não tem: é idempotente pela faixa (o reenvio é a consulta).
 */
export interface NumberVoidConsultClient {
  consultVoidNumbers?(ctx: ProviderContext, req: { model: VoidModel; series: string; from: number; to: number }): Promise<ProviderEventOutcome | null>;
}

/** FIX-DS-B (item 3): o arquivo fiscal guarda o XML da inutilização homologada (`FiscalArchiveService.archiveVoid`). Nunca lança. */
export interface NumberVoidArchivePort {
  archiveVoid(scope: FiscalScope, numberVoidId: string, options: { audit: (scope: FiscalScope, event: FiscalArchiveAuditEvent, tx: unknown) => Promise<void> }): Promise<boolean>;
}

/** Trilha da rotina (ator sistema), na transação da mudança. */
export type NumberVoidSystemAudit = (scope: FiscalScope, event: NumberVoidAuditEvent, tx: unknown) => Promise<void>;

export interface NumberVoidReconcileReport {
  /** Pendentes reconsultadas nesta rodada. */
  processed: number;
  /** Saíram de `pendente` (homologada, rejeitada ou não enviada). */
  concluded: number;
  failed: number;
  /** A conexão do estabelecimento mudou de emissor ou de ambiente: ficam para a pessoa. */
  skipped: number;
}

export interface NumberVoidServicePort {
  availability(ctx: NumberVoidActorContext, input: { establishmentId: string; type: DocumentKind }): Promise<NumberVoidPreview['availability']>;
  gaps(ctx: NumberVoidActorContext, input: { establishmentId: string; type: DocumentKind; series: string }): Promise<NumberVoidGaps>;
  list(ctx: NumberVoidActorContext, query?: { establishmentId?: string; type?: DocumentKind; series?: string; limit?: number; offset?: number }): Promise<NumberVoidListResult>;
  preview(ctx: NumberVoidActorContext, input: NumberVoidPreviewInput): Promise<NumberVoidPreview>;
  voidRange(ctx: NumberVoidActorContext, input: NumberVoidInput): Promise<NumberVoidView>;
}

const MAX_MESSAGE = 500;
const MAX_LIVE_SHOWN = 20;
/** A rotina só pega o pendente parado há mais que isso (não disputa com o pedido que ainda está no ar). */
const RECHECK_MIN_AGE_MS = 2 * 60_000;
const SYSTEM_ACTOR = 'sistema:inutilizacao-pendente';

const CONSEQUENCES: readonly string[] = Object.freeze([
  'A inutilização não se desfaz: os números da faixa deixam de poder ser usados por qualquer nota deste emitente, série e modelo.',
  'Ela só vale como "homologada" quando a autoridade devolver o protocolo (15 dígitos). Sem o protocolo, o pedido fica pendente e a mesma chave pergunta de novo ao emissor.',
  'Números de nota emitida (autorizada, cancelada, denegada ou em andamento) não entram: o DZ23 recusa a faixa que tenha algum.',
  'A inutilização fica no histórico da empresa, com a justificativa, quem pediu e o protocolo.',
]);

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

type Checked = { slot: VoidSlot; model: VoidModel; range: { series: string; from: number; to: number }; origin: VoidOrigin };

export class FiscalNumberVoidService<Tx = unknown> implements NumberVoidServicePort {
  constructor(private readonly deps: NumberVoidServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.voids;
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  private assertCompanyWide(ctx: NumberVoidActorContext): void {
    if (ctx.ownOnly) throw new FiscalNumberVoidError('FISCAL_VOID_OWN_ONLY');
  }

  /* ---------------------------------------------- consultas ---------------------------------------------- */

  async availability(ctx: NumberVoidActorContext, input: { establishmentId: string; type: DocumentKind }): Promise<NumberVoidPreview['availability']> {
    this.assertCompanyWide(ctx);
    const type = this.assertType(input.type);
    await this.assertEstablishment(ctx, input.establishmentId);
    const rule = VOID_MODEL_RULES[type];
    if (rule.model === null) return { available: false, until: null, reason: rule.reason, source: rule.source };
    const resolved = await this.deps.providers.forIssue(this.scopeOf(ctx), { type, establishmentId: input.establishmentId, cityIbge: null });
    return this.availabilityOf(type, resolved);
  }

  async gaps(ctx: NumberVoidActorContext, input: { establishmentId: string; type: DocumentKind; series: string }): Promise<NumberVoidGaps> {
    this.assertCompanyWide(ctx);
    const type = this.assertType(input.type);
    const range = parseVoidRange({ series: input.series, from: 1, to: 1 });
    if (!range) throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_INVALID');
    await this.assertEstablishment(ctx, input.establishmentId);
    const model = voidModelOf(type);
    const rule = VOID_MODEL_RULES[type];
    if (model === null) {
      return { availability: { available: false, until: null, reason: rule.reason, source: rule.source }, type, model, series: range.series, ranges: [] };
    }
    const resolved = await this.deps.providers.forIssue(this.scopeOf(ctx), { type, establishmentId: input.establishmentId, cityIbge: null });
    const availability = this.availabilityOf(type, resolved);
    if (!availability.available) return { availability, type, model, series: range.series, ranges: [] };
    if (!this.deps.gaps) throw new FiscalNumberVoidError('FISCAL_VOID_GAPS_UNAVAILABLE');
    const reported = await this.deps.gaps(resolved, { type, series: range.series });
    const slot: VoidSlot = { establishmentId: input.establishmentId, type, model, series: range.series, environment: resolved.environment };
    const scope = this.scopeOf(ctx);
    // Tira o que o DZ23 já inutilizou ou já emitiu (o emissor pode estar atrasado em relação ao DZ23).
    const free = await this.deps.backend.transaction(scope, async (tx) => {
      const active = await this.repository.listActive(tx, scope, slot);
      const result: number[] = [];
      for (const run of collapseToRanges(reported)) {
        const live = await this.repository.findLiveDocuments(tx, scope, slot, { from: run.from, to: run.to });
        const liveNumbers = new Set(live.map((hit) => hit.number));
        for (let value = run.from; value <= run.to; value += 1) {
          if (!liveNumbers.has(value) && !active.some((item) => item.from <= value && item.to >= value)) result.push(value);
        }
      }
      return result;
    });
    return { availability, type, model, series: range.series, ranges: collapseToRanges(free) };
  }

  async list(ctx: NumberVoidActorContext, query: { establishmentId?: string; type?: DocumentKind; series?: string; limit?: number; offset?: number } = {}): Promise<NumberVoidListResult> {
    this.assertCompanyWide(ctx);
    const scope = this.scopeOf(ctx);
    const model = query.type ? voidModelOf(this.assertType(query.type)) : null;
    const series = query.series !== undefined ? parseVoidRange({ series: query.series, from: 1, to: 1 })?.series : undefined;
    if (query.series !== undefined && series === undefined) throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_INVALID');
    return this.deps.backend.transaction(scope, async (tx) => {
      const result = await this.repository.list(tx, scope, {
        ...(query.establishmentId ? { establishmentId: query.establishmentId } : {}), ...(model ? { model } : {}), ...(series ? { series } : {}),
        limit: query.limit ?? 50, offset: query.offset ?? 0,
      });
      const sending = await this.deps.queue?.sending(tx, scope, result.rows.map((row) => row.id));
      return { items: result.rows.map((row) => viewOf(row, sending ? sending.get(row.id) ?? null : undefined)), total: result.total };
    });
  }

  /* ---------------------------------------------- prévia ---------------------------------------------- */

  async preview(ctx: NumberVoidActorContext, input: NumberVoidPreviewInput): Promise<NumberVoidPreview> {
    this.assertCompanyWide(ctx);
    const type = this.assertType(input.type);
    const base = { type, notice: VOID_NT_NOTICE, noticeSource: VOID_NT_SOURCE, consequences: [...CONSEQUENCES] };
    const rule = VOID_MODEL_RULES[type];
    if (rule.model === null) {
      return {
        ...base, allowed: false, code: 'FISCAL_VOID_NOT_AVAILABLE', reason: rule.reason, model: null, series: null, from: null, to: null, count: null, environment: null,
        providerId: null, availability: { available: false, until: null, reason: rule.reason, source: rule.source }, liveNumbers: [], overlaps: [], unresolvedDocuments: 0, previewHash: null,
      };
    }
    const checked = await this.checkRequest(ctx, input);
    const scope = this.scopeOf(ctx);
    const resolved = await this.deps.providers.forIssue(scope, { type, establishmentId: input.establishmentId, cityIbge: null });
    const availability = this.availabilityOf(type, resolved);
    const slot = this.slotOf(input, checked.model, checked.range.series, resolved);
    const found = await this.deps.backend.transaction(scope, async (tx) => ({
      live: await this.repository.findLiveDocuments(tx, scope, slot, checked.range),
      overlaps: await this.repository.findOverlaps(tx, scope, slot, checked.range),
      active: await this.repository.listActive(tx, scope, slot),
      unresolved: await this.repository.countUnresolvedDocuments(tx, scope, slot),
    }));
    let code: FiscalNumberVoidErrorCode | undefined;
    let reason: string | undefined;
    if (!availability.available) {
      code = 'FISCAL_VOID_NOT_AVAILABLE';
      reason = availability.reason ?? ERRORS.FISCAL_VOID_NOT_AVAILABLE.message;
    } else if (found.live.length > 0) {
      code = 'FISCAL_VOID_RANGE_HAS_DOCUMENT';
      reason = `${ERRORS.FISCAL_VOID_RANGE_HAS_DOCUMENT.message} Números de nota: ${found.live.slice(0, MAX_LIVE_SHOWN).map((hit) => hit.number).join(', ')}.`;
    } else if (found.overlaps.length > 0) {
      code = 'FISCAL_VOID_RANGE_OVERLAP';
      reason = ERRORS.FISCAL_VOID_RANGE_OVERLAP.message;
    }
    return {
      ...base, allowed: code === undefined, ...(code ? { code, reason: reason as string } : {}), model: checked.model, series: checked.range.series, from: checked.range.from, to: checked.range.to,
      count: checked.range.to - checked.range.from + 1, environment: resolved.environment, providerId: resolved.providerId, availability,
      liveNumbers: found.live.slice(0, MAX_LIVE_SHOWN).map((hit) => hit.number),
      overlaps: found.overlaps.map((item) => ({ id: item.id, from: item.from, to: item.to, state: item.state })),
      unresolvedDocuments: found.unresolved,
      previewHash: voidPreviewHashOf(checked, resolved, availability, found.active),
    };
  }

  /* ---------------------------------------------- inutilização ---------------------------------------------- */

  async voidRange(ctx: NumberVoidActorContext, input: NumberVoidInput): Promise<NumberVoidView> {
    this.assertCompanyWide(ctx);
    const type = this.assertType(input.type);
    const rule = VOID_MODEL_RULES[type];
    // Modelo sem o serviço: recusa antes de qualquer outra coisa (nada gravado, nada enviado).
    if (rule.model === null) throw new FiscalNumberVoidError('FISCAL_VOID_NOT_AVAILABLE', `${rule.reason} (${rule.source})`, { source: rule.source, type });
    const justification = checkJustification(input.justification);
    if (justification === null) throw new FiscalNumberVoidError('FISCAL_VOID_JUSTIFICATION_INVALID');
    if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim().length < 16 || input.idempotencyKey.length > 128) {
      throw new FiscalNumberVoidError('FISCAL_VOID_KEY_INVALID');
    }
    if (typeof input.previewHash !== 'string' || !PREVIEW_HASH_PATTERN.test(input.previewHash)) throw new FiscalNumberVoidError('FISCAL_VOID_PREVIEW_STALE');
    const checked = await this.checkRequest(ctx, input);
    const scope = this.scopeOf(ctx);
    const keyHash = idempotencyKeyHash(input.idempotencyKey);
    const requestHash = voidRequestHash(checked, justification);

    // T0: idempotência.
    const prior = await this.deps.backend.transaction(scope, (tx) => this.repository.findByKey(tx, scope, keyHash));
    if (prior) {
      if (prior.requestHash !== requestHash) throw new FiscalNumberVoidError('FISCAL_VOID_IDEMPOTENCY_CONFLICT');
      if (prior.state === 'homologada') return viewOf(prior);
      if (prior.state === 'rejeitada') throw rejectionError(prior.rejection);
    }

    // Provedor e ambiente da conexão do estabelecimento (D5) e capacidade do modelo.
    const resolved = await this.deps.providers.forIssue(scope, { type, establishmentId: input.establishmentId, cityIbge: null });
    const availability = this.availabilityOf(type, resolved);
    assertEventRepeatable(resolved.providerId);
    if (!availability.available) {
      throw new FiscalNumberVoidError('FISCAL_VOID_NOT_AVAILABLE', availability.reason ?? undefined, { source: availability.source, until: availability.until });
    }
    const slot = this.slotOf(input, checked.model, checked.range.series, resolved);
    if (checked.origin === 'lacuna_emissor') await this.assertInsideGap(resolved, checked, slot);

    // T1: reserva (pendente) com as conferências do DZ23.
    const pending = await this.deps.backend.transaction(scope, async (tx) => {
      let row = await this.repository.findByKey(tx, scope, keyHash);
      if (row && row.requestHash !== requestHash) throw new FiscalNumberVoidError('FISCAL_VOID_IDEMPOTENCY_CONFLICT');
      if (row?.state === 'homologada') return { done: row } as const;
      if (row?.state === 'rejeitada') throw rejectionError(row.rejection);
      // FIX-DS-B (B-02): pedido que JÁ SAIU — reconsulta antes de qualquer reenvio.
      if (row?.state === 'pendente') return { row, sentBefore: true, queued: await this.put(tx, ctx, row, true) } as const;
      const live = await this.repository.findLiveDocuments(tx, scope, slot, checked.range);
      if (live.length > 0) throw this.hasDocumentError(live);
      const overlaps = (await this.repository.findOverlaps(tx, scope, slot, checked.range)).filter((item) => item.id !== row?.id);
      if (overlaps.length > 0) throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_OVERLAP', undefined, { overlaps: overlaps.map((item) => ({ id: item.id, from: item.from, to: item.to, state: item.state })) });
      const active = await this.repository.listActive(tx, scope, slot);
      if (voidPreviewHashOf(checked, resolved, availability, active) !== input.previewHash) throw new FiscalNumberVoidError('FISCAL_VOID_PREVIEW_STALE');
      const at = this.now();
      if (row) {
        // Só `nao_enviada` chega aqui: a mesma chave e o mesmo pedido tentam de novo.
        const reopened = await this.repository.reopen(tx, scope, row.id);
        if (!reopened) {
          // FIX-DS-B (B-09): a reabertura perdeu para outra chamada com a MESMA chave, ou a faixa foi tomada: relê e decide.
          const again = await this.repository.findByKey(tx, scope, keyHash);
          if (again && again.requestHash === requestHash) {
            if (again.state === 'homologada') return { done: again } as const;
            if (again.state === 'rejeitada') throw rejectionError(again.rejection);
            if (again.state === 'pendente') return { row: again, sentBefore: true, queued: await this.put(tx, ctx, again, true) } as const;
          }
          throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_OVERLAP');
        }
        row = reopened;
      } else {
        row = await this.repository.insertPending(tx, {
          tenantId: scope.tenantId, companyId: scope.companyId, establishmentId: input.establishmentId, model: checked.model, series: checked.range.series,
          from: checked.range.from, to: checked.range.to, justification, origin: checked.origin, providerId: resolved.providerId, environment: resolved.environment,
          keyHash, requestHash, requestedBy: ctx.actorId, createdAt: at.toISOString(),
        });
        if (!row) {
          // Conflito de unicidade (outra chamada com a mesma chave, ou faixa tomada nesse meio-tempo): relê e decide.
          const again = await this.repository.findByKey(tx, scope, keyHash);
          if (again && again.requestHash === requestHash) {
            if (again.state === 'homologada') return { done: again } as const;
            if (again.state === 'rejeitada') throw rejectionError(again.rejection);
            if (again.state !== 'pendente') throw new FiscalNumberVoidError('FISCAL_VOID_CONCURRENT_UPDATE');
            return { row: again, sentBefore: true, queued: await this.put(tx, ctx, again, true) } as const;
          }
          if (again) throw new FiscalNumberVoidError('FISCAL_VOID_IDEMPOTENCY_CONFLICT');
          throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_OVERLAP');
        }
      }
      await ctx.audit({
        action: 'fiscal.void.request', resource: 'fiscal_number_void', recordId: row.id,
        summary: `Pedido de inutilização da ${FISCAL_MODEL_INFO[type].label}, série ${row.series}, números ${row.from} a ${row.to}, enviado ao emissor.`,
        after: { state: row.state, series: row.series, from: row.from, to: row.to, model: row.model, origin: row.origin, providerId: row.providerId, environment: row.environment },
      }, tx);
      return { row, sentBefore: false, queued: await this.put(tx, ctx, row, false) } as const;
    });
    if ('done' in pending) return viewOf(pending.done);
    const turn = pending.queued?.turn ?? null;
    if (pending.queued && !turn) return viewOf(pending.row);

    const sent = pending.sentBefore || asksFirst(turn) ? await this.recheckThenSend(resolved, pending.row, turn) : await this.send(resolved, pending.row, justification, turn);
    const outcome = await this.deps.backend.transaction(scope, (tx) => this.applyResult(tx, ctx, pending.row, sent, turn));
    if (outcome.row.state === 'homologada') await this.archiveVoid(ctx, outcome.row.id);
    if (outcome.error) throw outcome.error;
    return viewOf(outcome.row);
  }

  private async put(tx: Tx, ctx: NumberVoidActorContext, row: NumberVoidRow, repeat: boolean): Promise<FiscalEventQueued | undefined> {
    const queued = await this.deps.queue?.put(tx, this.scopeOf(ctx), { kind: 'nota_inutilizar', recordId: row.id, sendKey: row.requestHash, requestedBy: ctx.actorId, ...(repeat ? { request: { repeat } } : {}) });
    if (queued?.busy) throw new FiscalNumberVoidError('FISCAL_VOID_CONCURRENT_UPDATE');
    return queued;
  }

  /** A rotina `eventos-de-nota`: a inutilização que ficou na fila. Lança quando a autoridade recusou, quando não saiu (já gravado) ou quando a conexão mudou. */
  async sendQueued(ctx: NumberVoidActorContext, turn: FiscalEventTurn): Promise<void> {
    const scope = this.scopeOf(ctx);
    const row = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.repository.findById(tx, scope, turn.recordId);
      if (found?.state === 'pendente') return found;
      await this.deps.queue!.finish(tx, scope, turn, settledBy(found));
      return null;
    });
    if (!row) return;
    const resolved = await this.deps.providers.forIssue(scope, { type: row.model === '65' ? 'nfce' : 'nfe', establishmentId: row.establishmentId, cityIbge: null });
    // A resposta está no emissor que recebeu o pedido: com outra conexão, fica esperando e, passado o prazo, vira pendência.
    if (resolved.providerId !== row.providerId || resolved.environment !== row.environment) throw new FiscalNumberVoidError('FISCAL_VOID_CAPABILITY_UNAVAILABLE');
    const taken = asksFirst(turn) ? null : await this.takenBy(row);
    const sent = asksFirst(turn) ? await this.recheckThenSend(resolved, row, turn) : taken ? { error: taken.error, notReached: true } : await this.send(resolved, row, row.justification, turn);
    const outcome = await this.deps.backend.transaction(scope, (tx) => this.applyResult(tx, ctx, row, sent, turn));
    if (outcome.row.state === 'homologada') await this.archiveVoid(ctx, outcome.row.id);
    if (outcome.error) throw outcome.error;
  }

  /* ---------------------------------------------- rotina ---------------------------------------------- */

  /**
   * FIX-DS-B: rotina `inutilizacao-pendente` — por empresa, as inutilizações `pendente` paradas há mais de 2 min (o pedido já
   * saiu e o emissor não devolveu o protocolo): reconsulta no emissor que recebeu o pedido e grava o resultado com a trilha
   * `fiscal.void.result` (ator sistema). Se a conexão do estabelecimento mudou de emissor ou de ambiente, não mexe (a pessoa
   * vê o pendente). Nunca pede inutilização nova: só conclui o pedido que a pessoa já confirmou (reenvio só depois de a
   * consulta dizer que a autoridade não tem a faixa, ou no emissor idempotente pela faixa). Uma falha não para as outras.
   */
  async reconcilePending(scope: FiscalScope, options: { audit: NumberVoidSystemAudit; limit?: number }): Promise<NumberVoidReconcileReport> {
    const report: NumberVoidReconcileReport = { processed: 0, concluded: 0, failed: 0, skipped: 0 };
    const before = new Date(this.now().getTime() - RECHECK_MIN_AGE_MS).toISOString();
    // As que têm envio na fila são da rotina `eventos-de-nota`: aqui ficam só as de antes dela.
    const rows = await this.deps.backend.transaction(scope, async (tx) => {
      const pending = await this.repository.listPending(tx, scope, { createdBefore: before, limit: options.limit ?? 25 });
      const queued = await this.deps.queue?.latest(tx, scope, pending.map((row) => row.id));
      return pending.filter((row) => !queued?.has(row.id));
    });
    const ctx: NumberVoidActorContext = {
      ...scope, actorId: SYSTEM_ACTOR, actorKind: 'sistema', ownOnly: false, audit: (event, tx) => options.audit(scope, event, tx),
    };
    for (const row of rows) {
      try {
        const type: DocumentKind = row.model === '65' ? 'nfce' : 'nfe';
        const resolved = await this.deps.providers.forIssue(scope, { type, establishmentId: row.establishmentId, cityIbge: null });
        if (resolved.providerId !== row.providerId || resolved.environment !== row.environment) {
          report.skipped += 1;
          this.deps.logger?.error({ event: 'fiscal.void.recheck_connection_changed', numberVoidId: row.id }, 'a conexão fiscal do estabelecimento mudou; a inutilização pendente fica para a pessoa conferir');
          continue;
        }
        report.processed += 1;
        const sent = await this.recheckThenSend(resolved, row);
        const outcome = await this.deps.backend.transaction(scope, (tx) => this.applyResult(tx, ctx, row, sent));
        if (outcome.row.state !== 'pendente') report.concluded += 1;
        if (outcome.row.state === 'homologada') await this.archiveVoid(ctx, outcome.row.id);
      } catch (error) {
        report.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.void.recheck_failed', numberVoidId: row.id, code: (error as { code?: string }).code ?? null }, 'inutilização pendente não reconsultada nesta rodada');
      }
    }
    return report;
  }

  /* ---------------------------------------------- auxiliares ---------------------------------------------- */

  private scopeOf(ctx: NumberVoidActorContext): FiscalScope {
    return { tenantId: ctx.tenantId, companyId: ctx.companyId };
  }

  private assertType(type: unknown): DocumentKind {
    if (!isDocumentKind(type)) throw new FiscalNumberVoidError('FISCAL_VOID_NOT_AVAILABLE', 'Modelo de nota desconhecido para inutilização.');
    return type;
  }

  private async assertEstablishment(ctx: NumberVoidActorContext, establishmentId: string): Promise<void> {
    const scope = this.scopeOf(ctx);
    if (typeof establishmentId !== 'string' || !UUID_PATTERN.test(establishmentId)) throw new FiscalNumberVoidError('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
    const exists = await this.deps.backend.transaction(scope, (tx) => this.repository.establishmentExists(tx, scope, establishmentId));
    if (!exists) throw new FiscalNumberVoidError('FISCAL_VOID_ESTABLISHMENT_NOT_FOUND');
  }

  /** Série, faixa, origem e estabelecimento (não fala com o emissor). */
  private async checkRequest(ctx: NumberVoidActorContext, input: NumberVoidRequest): Promise<Checked> {
    const type = this.assertType(input.type);
    const model = voidModelOf(type);
    if (model === null) throw new FiscalNumberVoidError('FISCAL_VOID_NOT_AVAILABLE', VOID_MODEL_RULES[type].reason);
    const range = parseVoidRange(input);
    if (!range) throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_INVALID');
    const origin: VoidOrigin = input.origin ?? 'pedido_dono';
    if (!(VOID_ORIGINS as readonly string[]).includes(origin)) throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_INVALID');
    await this.assertEstablishment(ctx, input.establishmentId);
    return { slot: { establishmentId: input.establishmentId, type, model, series: range.series, environment: 'simulacao' }, model, range, origin };
  }

  private slotOf(input: NumberVoidRequest, model: VoidModel, series: string, resolved: ResolvedFiscalProvider): VoidSlot {
    return { establishmentId: input.establishmentId, type: input.type, model, series, environment: resolved.environment };
  }

  private availabilityOf(type: DocumentKind, resolved: ResolvedFiscalProvider): VoidAvailability {
    return voidAvailability(type, resolved.client.capabilities(), saoPauloDate(this.now()));
  }

  private hasDocumentError(live: readonly LiveDocumentHit[]): FiscalNumberVoidError {
    const numbers = live.slice(0, MAX_LIVE_SHOWN).map((hit) => hit.number);
    return new FiscalNumberVoidError('FISCAL_VOID_RANGE_HAS_DOCUMENT', `${ERRORS.FISCAL_VOID_RANGE_HAS_DOCUMENT.message} Números de nota: ${numbers.join(', ')}.`, { numbers });
  }

  /** A faixa inteira precisa estar numa lacuna que o emissor informa agora (e não estar em nota viva do DZ23). */
  private async assertInsideGap(resolved: ResolvedFiscalProvider, checked: Checked, slot: VoidSlot): Promise<void> {
    if (!this.deps.gaps) throw new FiscalNumberVoidError('FISCAL_VOID_GAPS_UNAVAILABLE');
    const reported = collapseToRanges(await this.deps.gaps(resolved, { type: slot.type, series: checked.range.series }));
    const inside = reported.some((run) => run.from <= checked.range.from && run.to >= checked.range.to);
    if (!inside) throw new FiscalNumberVoidError('FISCAL_VOID_RANGE_NOT_GAP');
  }

  /** Um número da faixa virou nota depois do pedido: ele não é mandado. `issued`: a autoridade usou o número, e por isso a faixa não foi nem será inutilizada. */
  private async takenBy(row: NumberVoidRow): Promise<{ error: FiscalNumberVoidError; issued: boolean } | null> {
    const scope: FiscalScope = { tenantId: row.tenantId, companyId: row.companyId };
    const slot: VoidSlot = { establishmentId: row.establishmentId, type: row.model === '65' ? 'nfce' : 'nfe', model: row.model, series: row.series, environment: row.environment };
    const live = await this.deps.backend.transaction(scope, (tx) => this.repository.findLiveDocuments(tx, scope, slot, { from: row.from, to: row.to }));
    return live.length > 0 ? { error: this.hasDocumentError(live), issued: live.some((hit) => ISSUED.has(hit.status)) } : null;
  }

  /** Chama o provedor; nunca lança. `notReached` só quando é certo que o pedido não saiu. */
  private async send(resolved: ResolvedFiscalProvider, row: NumberVoidRow, justification: string, turn: FiscalEventTurn | null = null): Promise<SendResult> {
    const late = lateFor(turn);
    if (late) return late;
    try {
      return { event: await resolved.client.voidNumbers(resolved.context, { model: row.model, series: row.series, from: row.from, to: row.to, justification }), notReached: false };
    } catch (error) {
      if (isProviderError(error)) return { error, notReached: !mayHaveReachedProvider(error.code) };
      return { error: Object.assign(new Error('Falha inesperada ao falar com o emissor fiscal.'), { code: 'FISCAL_PROVIDER_UNEXPECTED_ERROR' }), notReached: false };
    }
  }

  /**
   * FIX-DS-B (B-02): o pedido já saiu antes (linha `pendente`). Emissor com consulta (`consultVoidNumbers`, a Focus): consulta
   * primeiro — achou a prova, conclui sem reenviar; a autoridade não tem a faixa, reenvia o MESMO pedido; a consulta falhou,
   * continua pendente (nunca reenvia na dúvida). Emissor sem consulta (o `open_notas_br`, idempotente pela faixa): o reenvio
   * do mesmo pedido É a consulta. Nunca lança.
   */
  private async recheckThenSend(resolved: ResolvedFiscalProvider, row: NumberVoidRow, turn: FiscalEventTurn | null = null): Promise<SendResult> {
    const client = resolved.client as unknown as NumberVoidConsultClient;
    const again = async (absent: boolean): Promise<SendResult> => {
      const taken = await this.takenBy(row);
      if (taken) return { error: taken.error, notReached: taken.issued, ...(taken.issued ? { certain: true } : {}) };
      const sent = await this.send(resolved, row, row.justification, turn);
      return sent.event ? { ...sent, event: refusedAgain(sent.event, resolved.providerId, absent) } : sent;
    };
    if (typeof client.consultVoidNumbers !== 'function') return again(false);
    let found: ProviderEventOutcome | null;
    try {
      found = await client.consultVoidNumbers(resolved.context, { model: row.model, series: row.series, from: row.from, to: row.to });
    } catch (error) {
      const code = isProviderError(error) ? error.code : 'FISCAL_PROVIDER_UNEXPECTED_ERROR';
      return { error: Object.assign(new Error('A consulta da inutilização no emissor falhou.'), { code }), notReached: false };
    }
    if (found && voidProofFromEvent(found)) return { event: found, notReached: false };
    return again(found === null);
  }

  /** Item 3 (FIX-DS-B): guarda o XML da inutilização homologada no arquivo fiscal. Nunca lança (a rotina do arquivo repesca). */
  private async archiveVoid(ctx: NumberVoidActorContext, numberVoidId: string): Promise<void> {
    if (!this.deps.archive) return;
    try {
      // A trilha do arquivo (`fiscal.file.stored`, recurso `fiscal_number_void`) vai pela mesma porta de trilha de quem agiu.
      await this.deps.archive.archiveVoid(this.scopeOf(ctx), numberVoidId, { audit: (_scope, event, tx) => ctx.audit(event as NumberVoidAuditEvent, tx) });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.void.archive_failed', numberVoidId, code: (error as { code?: string }).code ?? null }, 'XML da inutilização não guardado agora; a rotina do arquivo fiscal tenta de novo');
    }
  }

  private async applyResult(tx: Tx, ctx: NumberVoidActorContext, row: NumberVoidRow, sent: SendResult, turn: FiscalEventTurn | null = null): Promise<{ row: NumberVoidRow; error?: Error }> {
    const at = this.now();
    const scope = this.scopeOf(ctx);
    const current = await this.repository.lockPending(tx, scope, row.id);
    // Outra chamada com a mesma chave concluiu antes: vale o resultado dela.
    if (!current) {
      const stored = (await this.repository.findByKey(tx, scope, row.keyHash)) ?? row;
      if (turn) await this.deps.queue!.finish(tx, scope, turn, settledBy(stored));
      return stored.state === 'rejeitada' ? { row: stored, error: rejectionError(stored.rejection) } : { row: stored };
    }
    const event = sent.event;
    const proof = event ? voidProofFromEvent(event) : null;
    const notSent = sent.error !== undefined && sent.notReached && (sent.certain === true || !asksFirst(turn));
    if (turn) {
      const outcome: OutsideOutcome = proof ? { state: 'enviado' } : event?.status === 'rejeitado' ? { state: 'nao_saiu', code: 'FISCAL_VOID_REJECTED' }
        : notSent ? { state: 'nao_saiu', code: sent.error!.code } : askLater(turn, sent.error?.code);
      // A vez venceu no meio: quem a tomou grava.
      if (!await this.deps.queue!.finish(tx, scope, turn, outcome)) return { row: current };
    }
    let next: { state: Exclude<VoidState, 'pendente'> | 'pendente'; message: string; code: string | null; error?: Error };
    let row2: NumberVoidRow | null;

    if (proof) {
      next = { state: 'homologada', message: 'Inutilização homologada pela autoridade.', code: null };
      row2 = await this.repository.conclude(tx, scope, current.id, {
        state: 'homologada', protocol: proof.protocol, registeredAt: proof.registeredAt ?? at.toISOString(), proof: voidProofSnapshot(event!), concludedAt: at.toISOString(),
      });
    } else if (event?.status === 'rejeitado') {
      const code = (event.rejection?.code ?? 'rejeitado').slice(0, 60);
      const message = (event.rejection?.message ?? ERRORS.FISCAL_VOID_REJECTED.message).slice(0, MAX_MESSAGE);
      next = { state: 'rejeitada', message, code, error: rejectionError({ code, message }) };
      row2 = await this.repository.conclude(tx, scope, current.id, { state: 'rejeitada', rejection: { code, message }, concludedAt: at.toISOString() });
    } else if (sent.error && notSent) {
      next = {
        state: 'nao_enviada', message: sent.error.message.slice(0, MAX_MESSAGE), code: sent.error.code,
        error: sent.error instanceof FiscalNumberVoidError ? sent.error : new FiscalNumberVoidError('FISCAL_VOID_NOT_SENT', undefined, { providerCode: sent.error.code }),
      };
      row2 = await this.repository.conclude(tx, scope, current.id, { state: 'nao_enviada', concludedAt: at.toISOString() });
    } else {
      // 2xx sem protocolo, processando, situação incerta, tempo esgotado: continua pendente (a prova é que manda).
      next = { state: 'pendente', message: 'O emissor ainda não devolveu o protocolo da inutilização.', code: sent.error?.code ?? null };
      row2 = current;
    }
    if (!row2) throw new FiscalNumberVoidError('FISCAL_VOID_CONCURRENT_UPDATE');
    await ctx.audit({
      action: 'fiscal.void.result', resource: 'fiscal_number_void', recordId: current.id,
      summary: `Resultado do pedido de inutilização: ${next.state}.`,
      before: { state: current.state }, after: { state: row2.state, protocol: proof?.protocol ?? null, errorCode: next.code },
    }, tx);
    return next.error ? { row: row2, error: next.error } : { row: row2 };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

type SendResult = {
  event?: ProviderEventOutcome;
  error?: Error & { code: string };
  notReached: boolean;
  /** Vale também para quem já tinha tentado: a faixa não foi inutilizada. */
  certain?: boolean;
};

/** Situações em que a autoridade já usou o número. */
const ISSUED: ReadonlySet<string> = new Set(['autorizada', 'cancelamento_pendente', 'cancelada', 'denegada']);

/**
 * Lacunas da série pelo cliente do `open_notas_br` v2 (`GET /v2/{modelo}/series/{serie}` → `lacunas`: números soltos).
 * Cliente sem o método (a Focus) → 409 FISCAL_VOID_GAPS_UNAVAILABLE (o pedido explícito continua valendo).
 */
export const seriesGapsFromProvider: NumberVoidGapsReader = async (resolved, req) => {
  const client = resolved.client as unknown as { series?: (ctx: unknown, input: { type: DocumentKind; series: string }) => Promise<Record<string, unknown>> };
  if (typeof client.series !== 'function') throw new FiscalNumberVoidError('FISCAL_VOID_GAPS_UNAVAILABLE');
  const body = await client.series(resolved.context, req);
  const list: unknown[] = Array.isArray(body.lacunas) ? body.lacunas : [];
  return list.filter((value): value is number => typeof value === 'number' && Number.isSafeInteger(value));
};

function rejectionError(rejection: { code: string; message: string } | null): FiscalNumberVoidError {
  const code = rejection?.code ?? 'rejeitado';
  if (code === '998') {
    return new FiscalNumberVoidError('FISCAL_VOID_SERVICE_DISABLED', `${ERRORS.FISCAL_VOID_SERVICE_DISABLED.message} ${VOID_NT_NOTICE}`, { authorityCode: code, source: VOID_NT_SOURCE });
  }
  const message = rejection?.message ? `A autoridade recusou a inutilização: ${rejection.message} A faixa continua livre.` : undefined;
  return new FiscalNumberVoidError('FISCAL_VOID_REJECTED', message, { authorityCode: code });
}

const settledBy = (row: NumberVoidRow | null): OutsideOutcome => (row?.state === 'homologada' ? { state: 'enviado' }
  : { state: 'nao_saiu', code: row?.state === 'rejeitada' ? 'FISCAL_VOID_REJECTED' : 'FISCAL_VOID_NOT_SENT' });

export function viewOf(row: NumberVoidRow, sending?: FiscalEventSending | null): NumberVoidView {
  const type: DocumentKind = row.model === '65' ? 'nfce' : 'nfe';
  return {
    id: row.id, establishmentId: row.establishmentId, model: row.model, type, series: row.series, from: row.from, to: row.to, count: row.to - row.from + 1,
    justification: row.justification, origin: row.origin, providerId: row.providerId, environment: row.environment, state: row.state, protocol: row.protocol,
    registeredAt: row.registeredAt, rejection: row.rejection ? { ...row.rejection } : null, requestedBy: row.requestedBy, createdAt: row.createdAt, concludedAt: row.concludedAt,
    ...(sending === undefined ? {} : { sending }),
  };
}

/** Hash do pedido: o lugar, a faixa, a origem e a justificativa (a prévia não entra: pedir de novo depois de prévia velha é o MESMO pedido). */
export function voidRequestHash(checked: Pick<Checked, 'slot' | 'range' | 'origin'>, justification: string): string {
  return sha256Hex(canonicalJson({
    operation: 'void-numbers', establishmentId: checked.slot.establishmentId.toLowerCase(), type: checked.slot.type, series: checked.range.series,
    from: checked.range.from, to: checked.range.to, origin: checked.origin, justification,
  }));
}

/**
 * `previewHash` da prévia: o pedido, a conexão (provedor e ambiente), a disponibilidade do serviço (inclusive a data final do
 * emissor) e as inutilizações ativas da série. Se qualquer uma mudar depois da prévia, a confirmação é recusada.
 */
export function voidPreviewHashOf(
  checked: Pick<Checked, 'slot' | 'range' | 'origin'>,
  resolved: Pick<ResolvedFiscalProvider, 'providerId' | 'environment'>,
  availability: Pick<VoidAvailability, 'available' | 'until'>,
  active: ReadonlyArray<Pick<NumberVoidRow, 'id' | 'from' | 'to' | 'state'>>,
): string {
  return sha256Hex(canonicalJson({
    operation: 'void-numbers-preview', establishmentId: checked.slot.establishmentId.toLowerCase(), type: checked.slot.type, series: checked.range.series,
    from: checked.range.from, to: checked.range.to, origin: checked.origin, providerId: resolved.providerId, environment: resolved.environment,
    available: availability.available, until: availability.until,
    active: active.map((item) => ({ id: item.id, from: item.from, to: item.to, state: item.state })).sort((a, b) => a.from - b.from || a.id.localeCompare(b.id)),
  }));
}
