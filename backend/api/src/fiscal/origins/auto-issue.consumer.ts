/**
 * F4-H2 (REQ-F4-051): consumidor `fiscal` do log `accounting_events` (outbox da F3, ADR-0003) — emissão automática ao
 * receber (ou ao confirmar a venda), SÓ onde o dono ligou, com a autorização permanente gravada em cada nota.
 *
 * Por empresa, em ordem de `seq`, a partir do cursor `accounting_event_cursors(consumer = 'fiscal')`:
 *   - nenhum estabelecimento ligado → o cursor pula para o fim (nada do histórico é emitido ao ligar depois);
 *   - `finance.settlement.created` (gatilho `ao_receber`) / `finance.document.created` (gatilho `ao_confirmar_venda`) de título
 *     com origem `venda` ou `contrato`: acha a operação (venda ou ciclo do contrato), e para cada grupo de itens (produto →
 *     NF-e; serviço → NFS-e municipal ou Nacional) com modelo no escopo: nota viva do grupo já existe → nada; senão prévia
 *     (o MESMO cálculo da tela) e emissão da D4 com `standingApprovalId` e `idempotencyKey = auto:<evento>:<grupo>`;
 *   - lacuna (cadastro, regra faltando ou da empresa sem validação do contador, emissor não conectado, recusa) → NÃO emite: pendência
 *     "Nota não emitida automaticamente: <motivo>" e o cursor anda;
 *   - "pode ter saído" (nota em `enviando`, `processando`, `situacao_incerta`, contingência) → o cursor NÃO anda; a próxima
 *     rodada consulta a MESMA chave (a reconsulta da D4 resolve a nota) antes de seguir;
 *   - erro inesperado → o cursor não anda e a próxima rodada tenta de novo, até `AUTO_ISSUE_MAX_ATTEMPTS` rodadas seguidas; aí
 *     vira pendência "Nota não emitida automaticamente: erro inesperado…" (o sino conta) e o cursor segue para os próximos
 *     (FIX-O16, M-3: um evento quebrado não para a emissão automática da empresa nem some só no log);
 *   - `finance.settlement.reversed` → nunca cancela: pendência "avalie cancelar ou devolver" para cada nota viva da operação.
 * Limite seguro do cursor (FIX-O16, M-3): `seq` é IDENTITY (nasce no INSERT, antes do COMMIT), então uma transação longa da F3
 * confirma um `seq` MENOR depois que um maior já ficou visível; ler só `seq > cursor` pularia esse evento para sempre. O cursor só
 * anda até o maior `seq` que já não pode mais ganhar vizinho abaixo. A regra e a prova são as mesmas da conferência da liquidação
 * (FIX-O17, `accounting-events/event-cursor.ts`).
 * Fim da rodada: a conferência (`auto-issue.review.ts`) confere que o que o cursor passou tem nota ou pendência; nunca emite.
 * Configuração ligada numa filial (só a matriz emite enquanto a venda não tem estabelecimento) → pendência visível, nunca "done" mudo.
 * Evento gravado antes da autorização vigente não emite. Autorização revogada, de outro escopo ou de outro estabelecimento
 * → não emite (pendência "a autorização não confere").
 *
 * Nada aqui lê o navegador; nenhuma rota chama este consumidor (só a rotina `emissao-automatica` do worker fiscal).
 */

import {
  EVENT_TRANSIENT_MAX_ROUNDS, eventConsumerState, eventErrorCode, eventScopeKey, safeEventCursorBound,
} from '../../accounting-events/event-cursor.js';
import { isTransientDatabaseError } from '../../database/transient-error.js';
import { isPendingFiscalStatus, isRetryableFiscalStatus } from '../issuance/state-machine.js';
import { capabilityErrorCode } from '../providers/capability-error-code.js';
import { autoIssuePendingId, isUuid } from './auto-issue.repository.js';
import { AUTO_ISSUE_REVIEW_REASON, AutoIssueReview } from './auto-issue.review.js';
import {
  AUTO_ISSUE_ACTOR,
  AUTO_ISSUE_EVENT_GRACE_MS,
  AUTO_ISSUE_MAX_ATTEMPTS,
  AUTO_ISSUE_PAGE,
  AUTO_ISSUE_PENDING_PREFIX,
  AUTO_ISSUE_REVIEW_CONSUMER,
  AUTO_ISSUE_WATERMARK_ALERT_MS,
  autoIssueKey,
} from './auto-issue.types.js';

import type { FiscalActorContext, FiscalDocumentV2, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { AutoIssueBackend } from './auto-issue.repository.js';
import type {
  AutoIssueAudit, AutoIssueEvent, AutoIssueModel, AutoIssuePendingKind, AutoIssueTrigger, FinanceDocumentOrigin, StandingApprovalRow,
} from './auto-issue.types.js';
import type { SalesOriginRef } from './origin-fiscal.service.js';
import type { OriginDocumentType, OriginItemGroup } from './origin.types.js';
import type { ActiveApproval, StandingApprovalService } from './standing-approval.service.js';

export type AutoIssueOrigin = { kind: Extract<SalesOriginRef['kind'], 'venda' | 'contrato_ciclo'>; id: string };

/** O que o consumidor precisa da emissão (a junção liga as peças da H1/D4; os testes, as mesmas em memória). */
export interface AutoIssuePort {
  /** Estabelecimento que emite a nota da venda (hoje a matriz, como a rota da H1). */
  headOffice(scope: FiscalScope): Promise<{ id: string } | null>;
  /** Operação de origem do título: `null` = não emite por aqui (outra origem); `problem` = vira pendência. */
  resolveOrigin(scope: FiscalScope, finance: FinanceDocumentOrigin): Promise<{ origin: AutoIssueOrigin; salesDocumentId: string } | { problem: string } | null>;
  /** Grupos de itens da operação e os modelos que servem a cada um. Erro de domínio (4xx) = lacuna. */
  groups(ctx: FiscalActorContext, origin: AutoIssueOrigin): Promise<Array<{ group: OriginItemGroup; types: readonly OriginDocumentType[] }>>;
  /** A nota já criada com esta chave de idempotência (repetição do mesmo evento). */
  findByKey(scope: FiscalScope, key: string): Promise<FiscalDocumentV2 | null>;
  /** Notas vivas da operação (qualquer modelo). */
  liveDocuments(scope: FiscalScope, origin: AutoIssueOrigin): Promise<FiscalDocumentV2[]>;
  /** Notas vivas ou canceladas da operação (a conferência): a recusada e a que não saiu não são nota. */
  documents(scope: FiscalScope, origin: AutoIssueOrigin): Promise<FiscalDocumentV2[]>;
  /** Prévia (o MESMO cálculo da tela). `unvalidatedRules`: regras da empresa usadas no cálculo ainda sem a validação do contador. */
  preview(ctx: FiscalActorContext, origin: AutoIssueOrigin, input: { type: OriginDocumentType; establishmentId: string }):
    Promise<{ previewHash: string; warnings: string[]; unvalidatedRules: string[] }>;
  issue(ctx: FiscalActorContext, origin: AutoIssueOrigin, input: {
    type: OriginDocumentType; establishmentId: string; previewHash: string; idempotencyKey: string; standingApprovalId: string;
  }): Promise<FiscalDocumentV2>;
}

export interface AutoIssueConsumerDeps<Tx = unknown> {
  backend: AutoIssueBackend<Tx>;
  approvals: Pick<StandingApprovalService<Tx>, 'activeApproval'>;
  port: AutoIssuePort;
  clock: { now(): Date };
  logger?: { error(context: Record<string, unknown>, message: string): void };
  /** Folga antes de ler um evento (padrão 2 min). */
  graceMs?: number;
  /** Eventos conferidos por rodada (padrão `AUTO_ISSUE_REVIEW_PAGE`). */
  reviewPageSize?: number;
}

/**
 * `failed` conta todo erro da rodada (inclusive o que já virou pendência e deixou o cursor andar). FIX-O21 (Q1): `stoppedByError`
 * = o cursor parou POR ERRO (ainda nas tentativas, passageiro, ou sem conseguir gravar a pendência) — só ele deixa a rotina com falha
 * na saúde; parar esperando a reconsulta de uma nota ("pode ter saído") não é falha.
 */
export type AutoIssueRunReport = { processed: number; issued: number; pendings: number; blocked: boolean; failed: number; stoppedByError: boolean; cursor: string };

type Outcome = 'done' | 'blocked';
type Domain = Error & { code: string; statusCode: number; mayHaveReachedProvider?: boolean };

/** Erro "a pessoa resolve" (4xx do domínio, nada chegou ao emissor): vira pendência. O resto bloqueia o cursor. */
function isDomainError(error: unknown): error is Domain {
  if (!(error instanceof Error)) return false;
  const value = error as Partial<Domain>;
  return typeof value.code === 'string' && typeof value.statusCode === 'number'
    && value.statusCode >= 400 && value.statusCode < 500 && value.mayHaveReachedProvider !== true;
}

const MAX_MESSAGE = 1000;
const clip = (text: string) => (text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text);
/**
 * Só o código estável do erro vai para log e pendência (a mensagem crua pode trazer dado interno). FIX-O19 (T8): um só leitor de
 * código, que procura também na causa (o Drizzle embrulha o erro do `pg`) — o mesmo da conferência da liquidação.
 */
const errorCode = eventErrorCode;
/** FIX-O21 (V2) + FIX-O22 (P4): a operação mudou entre a prévia e a emissão, ou outra gravação andou junto (nada foi enviado). */
const OPERATION_MOVED_CODES: ReadonlySet<string> = new Set(['FISCAL_PREVIEW_STALE', 'FISCAL_DOCUMENT_CONCURRENT_UPDATE']);

/**
 * Estado do processo por backend (o worker monta o runtime a cada rodada; o backend do banco é um só): a marca do limite seguro e
 * as rodadas seguidas com erro (inesperado e passageiro) por evento. FIX-O17: o mesmo estado e o mesmo limite de todo consumidor do
 * log contábil.
 */
const stateOf = eventConsumerState;
const scopeKey = eventScopeKey;
const minSeq = (a: string, b: string) => (BigInt(a) <= BigInt(b) ? a : b);

export class FiscalAutoIssueConsumer<Tx = unknown> {
  constructor(private readonly deps: AutoIssueConsumerDeps<Tx>) {}

  async run(scope: FiscalScope, options: { audit: AutoIssueAudit; issueAudit: FiscalActorContext['audit'] }): Promise<AutoIssueRunReport> {
    const { backend } = this.deps;
    const report: AutoIssueRunReport = { processed: 0, issued: 0, pendings: 0, blocked: false, failed: 0, stoppedByError: false, cursor: '0' };
    const recordedBefore = new Date(this.deps.clock.now().getTime() - (this.deps.graceMs ?? AUTO_ISSUE_EVENT_GRACE_MS));
    const start = await backend.transaction(scope, async (tx) => {
      const approvals = await backend.repository.listApprovals(tx, scope);
      const cursor = await backend.repository.readCursor(tx, scope);
      return {
        cursor, approvals, enabled: (await backend.repository.listEnabledSettings(tx, scope)).length > 0,
        // Sem autorização nenhuma, nada a conferir (nem cursor da conferência).
        reviewed: approvals.length > 0 ? await backend.repository.readCursor(tx, scope, AUTO_ISSUE_REVIEW_CONSUMER) : cursor,
      };
    });
    report.cursor = start.cursor;
    // A conferência nunca passa do cursor `fiscal`: um limite provado a partir dela vale para os dois.
    const bound = await this.safeBound(scope, minSeq(start.cursor, start.reviewed));
    await this.consume(scope, options, report, { ...start, bound, recordedBefore });
    await this.review(scope, options, report, { ...start, bound });
    return report;
  }

  private async consume(scope: FiscalScope, options: { audit: AutoIssueAudit; issueAudit: FiscalActorContext['audit'] }, report: AutoIssueRunReport,
    start: { cursor: string; enabled: boolean; bound: string; recordedBefore: Date }): Promise<void> {
    const { backend } = this.deps;
    const { bound, recordedBefore } = start;
    if (!start.enabled) {
      // Nada ligado: o histórico não fica esperando (ligar depois nunca emite nota de recebimento antigo). Mesmo aqui o cursor
      // não passa do limite seguro: um evento ainda aberto pode ser de depois da autorização que está sendo gravada agora.
      report.cursor = await backend.transaction(scope, async (tx) => {
        const last = await backend.repository.lastEventSeq(tx, scope, { afterSeq: start.cursor, recordedBefore });
        if (last === null) return start.cursor;
        const target = minSeq(last, bound);
        if (BigInt(target) <= BigInt(start.cursor)) return start.cursor;
        return (await backend.repository.advanceCursor(tx, scope, start.cursor, target)) ? target : start.cursor;
      });
      return;
    }
    const events = BigInt(bound) <= BigInt(start.cursor) ? [] : await backend.transaction(scope, (tx) => backend.repository.listEvents(tx, scope,
      { afterSeq: start.cursor, upToSeq: bound, limit: AUTO_ISSUE_PAGE, recordedBefore }));
    let cursor = start.cursor;
    const ctx = this.actorContext(scope, options.issueAudit);
    const { failures, transient } = stateOf(backend.repository);
    for (const event of events) {
      let outcome: Outcome;
      try {
        outcome = await this.handle(ctx, event, options.audit, report);
        failures.delete(`${scopeKey(scope)}|${event.id}`);
        transient.delete(`${scopeKey(scope)}|${event.id}`);
      } catch (error) {
        report.failed += 1;
        outcome = await this.failed(scope, event, error, options.audit, report);
        if (outcome === 'blocked') report.stoppedByError = true;
      }
      if (outcome === 'blocked') {
        report.blocked = true;
        break;
      }
      const from = cursor;
      const moved = await backend.transaction(scope, (tx) => backend.repository.advanceCursor(tx, scope, from, event.seq));
      if (!moved) {
        // Outro consumidor andou antes: para aqui (a próxima rodada relê do cursor dele).
        report.blocked = true;
        break;
      }
      cursor = event.seq;
      report.processed += 1;
    }
    report.cursor = cursor;
  }

  /**
   * A conferência não segura a emissão: erro inesperado nela fica no log (só o código) e deixa a rotina com falha na saúde; o cursor
   * dela não anda e a próxima rodada confere a mesma página.
   */
  private async review(scope: FiscalScope, options: { audit: AutoIssueAudit; issueAudit: FiscalActorContext['audit'] }, report: AutoIssueRunReport,
    start: { reviewed: string; approvals: StandingApprovalRow[]; bound: string }): Promise<void> {
    if (start.approvals.length === 0) return;
    try {
      await new AutoIssueReview<Tx>({ backend: this.deps.backend, port: this.deps.port, ...(this.deps.reviewPageSize ? { pageSize: this.deps.reviewPageSize } : {}) })
        .run(this.actorContext(scope, options.issueAudit), {
          cursor: start.reviewed, upToSeq: minSeq(report.cursor, start.bound), approvals: start.approvals,
          record: (finding) => this.pending(scope, options.audit, report, {
            kind: 'nao_emitida', establishmentId: finding.establishmentId, event: finding.event, dedupeKey: 'conferencia', reasonCode: AUTO_ISSUE_REVIEW_REASON,
            message: finding.message, origin: finding.origin, salesDocumentId: finding.salesDocumentId, fiscalDocumentId: null, standingApprovalId: finding.approvalId,
          }),
        });
    } catch (error) {
      report.failed += 1;
      report.stoppedByError = true;
      this.deps.logger?.error({ event: 'fiscal.auto_issue.review_failed', cursor: start.reviewed, code: errorCode(error) },
        'conferência dos recebimentos sem nota não terminou; a próxima rodada confere a mesma página (a emissão automática seguiu)');
    }
  }

  /**
   * FIX-O16 (M-3): maior `seq` até onde o cursor pode andar sem pular evento de transação ainda aberta (ver o cabeçalho).
   * Devolve o próprio cursor quando ainda não dá para andar (a marca desta rodada vale na próxima).
   */
  private async safeBound(scope: FiscalScope, cursor: string): Promise<string> {
    const { backend } = this.deps;
    const { bound, waitingMs } = await safeEventCursorBound({
      state: stateOf(backend.repository), key: scopeKey(scope), cursor, nowMs: this.deps.clock.now().getTime(),
      read: () => backend.eventWatermark(scope, cursor),
    });
    if (waitingMs >= AUTO_ISSUE_WATERMARK_ALERT_MS) {
      this.deps.logger?.error({ event: 'fiscal.auto_issue.waiting_open_transaction', cursor, waitingMs },
        'emissão automática esperando uma transação de escrita aberta há muito tempo no banco (o cursor não passa dela para não pular evento)');
    }
    return bound;
  }

  /**
   * FIX-O16 (M-3): erro inesperado num evento. Até `AUTO_ISSUE_MAX_ATTEMPTS` rodadas seguidas o cursor espera (falha passageira
   * se resolve sozinha); depois vira pendência visível (o sino conta) e o cursor segue. Se nem a pendência grava, espera.
   * FIX-O18 (S1) + FIX-O19 (T2): erro passageiro do banco tem contador próprio — não conta tentativa, mas depois de
   * `EVENT_TRANSIENT_MAX_ROUNDS` rodadas seguidas no mesmo evento segue o mesmo caminho da desistência (pendência e o cursor anda).
   */
  private async failed(scope: FiscalScope, event: AutoIssueEvent, error: unknown, audit: AutoIssueAudit, report: AutoIssueRunReport): Promise<Outcome> {
    const { failures, transient } = stateOf(this.deps.backend.repository);
    const key = `${scopeKey(scope)}|${event.id}`;
    const code = errorCode(error);
    const transientRounds = isTransientDatabaseError(error) ? (transient.get(key) ?? 0) + 1 : 0;
    let attempts: number;
    if (transientRounds > 0) {
      if (transientRounds <= EVENT_TRANSIENT_MAX_ROUNDS) {
        transient.set(key, transientRounds);
        this.deps.logger?.error({ event: 'fiscal.auto_issue.transient', eventSeq: event.seq, code, rounds: transientRounds },
          'emissão automática: erro passageiro do banco neste evento; a fila espera a próxima rodada (não conta como tentativa)');
        return 'blocked';
      }
      attempts = transientRounds;
      this.deps.logger?.error({ event: 'fiscal.auto_issue.transient_exhausted', eventSeq: event.seq, code, rounds: transientRounds },
        'emissão automática: o erro "passageiro" do banco se repetiu em rodadas demais neste evento; segue como erro inesperado (pendência)');
    } else {
      attempts = (failures.get(key) ?? 0) + 1;
      if (attempts < AUTO_ISSUE_MAX_ATTEMPTS) {
        failures.set(key, attempts);
        this.deps.logger?.error({ event: 'fiscal.auto_issue.failed', eventSeq: event.seq, code, attempts },
          'emissão automática falhou neste evento; a próxima rodada tenta de novo (o cursor não andou)');
        return 'blocked';
      }
    }
    try {
      const where = await this.whereBestEffort(scope, event);
      await this.pending(scope, audit, report, {
        kind: 'nao_emitida', establishmentId: where.establishmentId, event, dedupeKey: 'erro', reasonCode: 'AUTO_ISSUE_UNEXPECTED_ERROR',
        origin: where.origin, salesDocumentId: where.salesDocumentId, fiscalDocumentId: null, standingApprovalId: null,
        // FIX-O22 (P4): quando o código diz o que houve (a operação mudou ou outra gravação andou junto), o texto diz; o `reasonCode` é o mesmo.
        message: `${AUTO_ISSUE_PENDING_PREFIX}${code !== null && OPERATION_MOVED_CODES.has(code)
          ? 'a operação mudou ou outra gravação andou junto enquanto a nota era preparada'
          : 'erro inesperado ao processar este evento'}${code ? ` (código ${code})` : ''}, depois de ${attempts} tentativas. `
          + 'A emissão automática seguiu para os próximos. Confira em Notas fiscais se a nota desta operação já saiu antes de emitir à mão.',
      });
    } catch (pendingError) {
      // O contador continua esgotado: a próxima rodada vai direto à pendência de novo.
      if (transientRounds > 0) transient.set(key, transientRounds);
      else failures.set(key, attempts);
      this.deps.logger?.error({ event: 'fiscal.auto_issue.failed', eventSeq: event.seq, code, attempts, pendingCode: errorCode(pendingError) },
        'emissão automática não conseguiu registrar a pendência deste evento; a próxima rodada tenta de novo (o cursor não andou)');
      return 'blocked';
    }
    failures.delete(key);
    transient.delete(key);
    this.deps.logger?.error({ event: 'fiscal.auto_issue.gave_up', eventSeq: event.seq, code, attempts },
      'emissão automática desistiu deste evento: virou pendência e o cursor segue');
    return 'done';
  }

  /** Estabelecimento e operação do evento para a pendência de erro, quando dá para saber (o erro pode ter vindo daqui). */
  private async whereBestEffort(scope: FiscalScope, event: AutoIssueEvent):
    Promise<{ establishmentId: string | null; origin: AutoIssueOrigin | null; salesDocumentId: string | null }> {
    const { backend, port } = this.deps;
    const where: { establishmentId: string | null; origin: AutoIssueOrigin | null; salesDocumentId: string | null } =
      { establishmentId: null, origin: null, salesDocumentId: null };
    try {
      const head = await port.headOffice(scope);
      where.establishmentId = head ? head.id.toLowerCase() : null;
    } catch (error) {
      // sem a matriz: a pendência fica sem estabelecimento (o sino conta as sem estabelecimento em todos). FIX-O18 (R4): avisa no
      // log, só com o código.
      this.deps.logger?.error({ event: 'fiscal.auto_issue.pending_head_office_unavailable', eventSeq: event.seq, code: capabilityErrorCode(error) },
        'aviso: a pendência da emissão automática sai sem o estabelecimento (não foi possível ler a matriz agora)');
    }
    try {
      const finance = event.financeDocumentId
        ? await backend.transaction(scope, (tx) => backend.repository.financeDocument(tx, scope, event.financeDocumentId!)) : null;
      if (finance && (finance.origin === 'venda' || finance.origin === 'contrato') && finance.originRef) {
        const resolved = await port.resolveOrigin(scope, finance);
        if (resolved && !('problem' in resolved)) Object.assign(where, { origin: resolved.origin, salesDocumentId: resolved.salesDocumentId });
      }
    } catch (error) {
      // sem a operação: a pendência sai mesmo assim, com o evento. FIX-O18 (R4): avisa no log, só com o código.
      this.deps.logger?.error({ event: 'fiscal.auto_issue.pending_origin_unavailable', eventSeq: event.seq, code: capabilityErrorCode(error) },
        'aviso: a pendência da emissão automática sai sem a operação de origem (não foi possível lê-la agora)');
    }
    return where;
  }

  private actorContext(scope: FiscalScope, audit: FiscalActorContext['audit']): FiscalActorContext {
    return { ...scope, actorId: AUTO_ISSUE_ACTOR, actorKind: 'sistema', ownOnly: false, audit };
  }

  private async handle(ctx: FiscalActorContext, event: AutoIssueEvent, audit: AutoIssueAudit, report: AutoIssueRunReport): Promise<Outcome> {
    const { backend, port } = this.deps;
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    if (!event.financeDocumentId) return 'done';
    const finance = await backend.transaction(scope, (tx) => backend.repository.financeDocument(tx, scope, event.financeDocumentId!));
    if (!finance || (finance.origin !== 'venda' && finance.origin !== 'contrato') || !finance.originRef) return 'done';
    const head = await port.headOffice(scope);
    if (!head) return 'done';
    const establishmentId = head.id.toLowerCase();
    const wanted = event.type === 'finance.settlement.created' ? 'ao_receber' : event.type === 'finance.document.created' ? 'ao_confirmar_venda' : null;
    // FIX-O9 (item 3): a operação do documento financeiro é resolvida uma vez só (e só quando alguém precisa dela).
    let resolving: ReturnType<AutoIssuePort['resolveOrigin']> | undefined;
    const resolveOrigin = () => (resolving ??= port.resolveOrigin(scope, finance));
    await this.flagBranchSettings(scope, audit, report, event, establishmentId, wanted, resolveOrigin);
    const active: ActiveApproval = await backend.transaction(scope, (tx) => this.deps.approvals.activeApproval(tx, scope, establishmentId));
    if (active.state === 'off') return 'done';
    const since = active.state === 'on' ? active.approval.approvedAt : active.settings.enabledAt;
    if (since === null || Date.parse(event.recordedAt) < Date.parse(since)) return 'done';

    const pending = (input: { kind?: AutoIssuePendingKind; dedupeKey: string; reasonCode: string; message: string; origin?: AutoIssueOrigin | null;
      salesDocumentId?: string | null; fiscalDocumentId?: string | null }) => this.pending(scope, audit, report, {
      kind: input.kind ?? 'nao_emitida', establishmentId, event, dedupeKey: input.dedupeKey, reasonCode: input.reasonCode, message: input.message,
      origin: input.origin ?? null, salesDocumentId: input.salesDocumentId ?? null, fiscalDocumentId: input.fiscalDocumentId ?? null,
      standingApprovalId: active.state === 'on' ? active.approval.id : null,
    });

    if (active.state === 'mismatch') {
      if (wanted !== null && wanted !== active.settings.trigger) return 'done';
      await pending({ dedupeKey: 'autorizacao', reasonCode: 'AUTO_ISSUE_APPROVAL_MISMATCH',
        message: `${AUTO_ISSUE_PENDING_PREFIX}a autorização permanente não confere com a configuração (revogada ou de outro escopo). `
          + 'Nada foi emitido; confirme de novo a emissão automática em Configurações fiscais ou emita a nota à mão.' });
      return 'done';
    }

    const resolved = await resolveOrigin();
    if (resolved === null) return 'done';
    if ('problem' in resolved) {
      await pending({ dedupeKey: 'operacao', reasonCode: 'AUTO_ISSUE_ORIGIN_NOT_FOUND', message: `${AUTO_ISSUE_PENDING_PREFIX}${resolved.problem}` });
      return 'done';
    }
    const { origin, salesDocumentId } = resolved;

    if (event.type === 'finance.settlement.reversed') {
      for (const document of await port.liveDocuments(scope, origin)) {
        await pending({ kind: 'estorno_avaliar', dedupeKey: `estorno:${document.id}`, reasonCode: 'AUTO_ISSUE_SETTLEMENT_REVERSED', origin, salesDocumentId,
          fiscalDocumentId: document.id,
          message: 'Recebimento estornado numa operação com nota emitida: avalie cancelar a nota ou emitir a devolução. Nada foi cancelado automaticamente.' });
      }
      return 'done';
    }
    if (wanted !== active.scope.trigger) return 'done';

    let groups: Array<{ group: OriginItemGroup; types: readonly OriginDocumentType[] }>;
    try {
      groups = await port.groups(ctx, origin);
    } catch (error) {
      if (!isDomainError(error)) throw error;
      await pending({ dedupeKey: 'operacao', reasonCode: error.code, origin, salesDocumentId, message: `${AUTO_ISSUE_PENDING_PREFIX}${error.message}` });
      return 'done';
    }

    for (const entry of groups) {
      const type = entry.types.find((candidate) => (active.scope.models as readonly string[]).includes(candidate)) as (AutoIssueModel & OriginDocumentType) | undefined;
      if (!type) continue;
      const outcome = await this.issueGroup(ctx, { event, origin, salesDocumentId, establishmentId, group: entry.group, types: entry.types, type,
        standingApprovalId: active.approval.id, pending, report });
      if (outcome === 'blocked') return 'blocked';
    }
    return 'done';
  }

  /**
   * FIX-O8 (defesa em profundidade): a venda ainda não registra o estabelecimento, então a nota automática sai só pela matriz
   * e a rota recusa ligar fora dela. Configuração ligada numa filial (gravada antes dessa trava) nunca é ignorada em silêncio:
   * cada evento do gatilho dela vira pendência visível no estabelecimento da filial ("ligue na matriz ou emita à mão").
   * FIX-O9 (item 3): a pendência aponta a operação (origem e venda) quando o documento financeiro a resolve.
   */
  private async flagBranchSettings(scope: FiscalScope, audit: AutoIssueAudit, report: AutoIssueRunReport, event: AutoIssueEvent, headOfficeId: string,
    wanted: AutoIssueTrigger | null, resolveOrigin: () => ReturnType<AutoIssuePort['resolveOrigin']>): Promise<void> {
    if (wanted === null) return;
    const { backend } = this.deps;
    const branches = (await backend.transaction(scope, (tx) => backend.repository.listEnabledSettings(tx, scope)))
      .filter((settings) => settings.establishmentId.toLowerCase() !== headOfficeId && settings.trigger === wanted);
    if (branches.length === 0) return;
    const resolved = await resolveOrigin();
    const known = resolved !== null && !('problem' in resolved) ? resolved : null;
    for (const settings of branches) {
      await this.pending(scope, audit, report, {
        kind: 'nao_emitida', establishmentId: settings.establishmentId.toLowerCase(), event, dedupeKey: `filial:${settings.establishmentId.toLowerCase()}`,
        reasonCode: 'AUTO_ISSUE_HEAD_OFFICE_ONLY', origin: known?.origin ?? null, salesDocumentId: known?.salesDocumentId ?? null, fiscalDocumentId: null,
        standingApprovalId: null,
        message: `${AUTO_ISSUE_PENDING_PREFIX}a emissão automática está ligada numa filial, mas por enquanto só a matriz emite a nota automática `
          + '(a venda ainda não registra o estabelecimento). Ligue a emissão automática na matriz e desligue a da filial em Configurações fiscais, '
          + 'ou emita esta nota à mão.',
      });
    }
  }

  private async issueGroup(ctx: FiscalActorContext, input: {
    event: AutoIssueEvent; origin: AutoIssueOrigin; salesDocumentId: string; establishmentId: string; group: OriginItemGroup;
    types: readonly OriginDocumentType[]; type: OriginDocumentType; standingApprovalId: string; report: AutoIssueRunReport;
    pending: (input: { dedupeKey: string; reasonCode: string; message: string; origin?: AutoIssueOrigin | null; salesDocumentId?: string | null;
      fiscalDocumentId?: string | null }) => Promise<void>;
  }): Promise<Outcome> {
    const { port } = this.deps;
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const key = autoIssueKey(input.event.id, input.group);
    const gap = (code: string, message: string, fiscalDocumentId: string | null = null) => input.pending({
      dedupeKey: input.group, reasonCode: code, message: `${AUTO_ISSUE_PENDING_PREFIX}${message}`, origin: input.origin,
      salesDocumentId: input.salesDocumentId, fiscalDocumentId,
    });

    // O mesmo evento de novo (cursor parado em "pode ter saído"): a nota desta chave decide, nunca outra emissão.
    const existing = await port.findByKey(scope, key);
    if (existing) return this.settle(existing, gap);
    if ((await port.liveDocuments(scope, input.origin)).some((document) => input.types.includes(document.type as OriginDocumentType))) return 'done';

    let preview: { previewHash: string; warnings: string[]; unvalidatedRules: string[] };
    try {
      preview = await port.preview(ctx, input.origin, { type: input.type, establishmentId: input.establishmentId });
    } catch (error) {
      if (!isDomainError(error)) throw error;
      // PEND-226: alguém já disse que esta venda não tem nota por aqui; não há o que avisar.
      if (error.code === 'FISCAL_SALE_MARKED') return 'done';
      await gap(error.code, error.message);
      return 'done';
    }
    if (preview.unvalidatedRules.length > 0) {
      // Regra da empresa sem a validação do contador: a nota automática não sai (na manual, quem emite lê o aviso antes).
      // Os demais avisos do cálculo (pendências de fonte já conhecidas) ficam no cálculo gravado da nota e não a impedem.
      await gap('AUTO_ISSUE_RULES_NOT_VALIDATED', `regra(s) da empresa ainda não validada(s) pelo contador: ${preview.unvalidatedRules.join('; ')}. `
        + 'Peça ao contador para validar em Configurações fiscais ou emita esta nota à mão.');
      return 'done';
    }
    let document: FiscalDocumentV2;
    try {
      document = await port.issue(ctx, input.origin, {
        type: input.type, establishmentId: input.establishmentId, previewHash: preview.previewHash, idempotencyKey: key,
        standingApprovalId: input.standingApprovalId,
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'FISCAL_DOCUMENT_ALREADY_ISSUED') return 'done';
      // A venda mudou entre a prévia e a emissão (ou outra gravação andou junto): nada foi enviado e a próxima rodada calcula de novo.
      // FIX-O21 (V2): como os demais erros — conta rodada do evento (log com o código, rotina com falha na saúde) e, esgotadas as
      // tentativas, vira a pendência de erro inesperado com o código e a fila segue (antes parava em silêncio, sem teto).
      if (code !== undefined && OPERATION_MOVED_CODES.has(code)) throw error;
      if (!isDomainError(error)) throw error;
      if (error.code === 'FISCAL_SALE_MARKED') return 'done';
      await gap(error.code, error.message);
      return 'done';
    }
    input.report.issued += 1;
    return this.settle(document, gap);
  }

  /** Situação da nota automática: pendente ("pode ter saído") bloqueia; recusada vira pendência; o resto segue. */
  private async settle(document: FiscalDocumentV2, gap: (code: string, message: string, fiscalDocumentId?: string | null) => Promise<void>): Promise<Outcome> {
    if (isPendingFiscalStatus(document.status)) return 'blocked';
    if (isRetryableFiscalStatus(document.status)) {
      const reason = document.rejection ? `${document.rejection.code} — ${document.rejection.message}` : document.status;
      await gap('AUTO_ISSUE_PROVIDER_REFUSED', `o emissor não autorizou a nota (${reason}). Confira os dados e emita de novo pela operação.`, document.id);
    }
    return 'done';
  }

  /** PEND-393: a venda do evento, também quando o motivo apareceu antes de achar a operação: é por ela que a marcação é conferida. */
  private async saleOf(scope: FiscalScope, event: AutoIssueEvent): Promise<string | null> {
    if (!event.financeDocumentId) return null;
    const { backend } = this.deps;
    try {
      const finance = await backend.transaction(scope, (tx) => backend.repository.financeDocument(tx, scope, event.financeDocumentId!));
      const sale = finance && (finance.origin === 'venda' || finance.origin === 'contrato') ? finance.originRef?.toLowerCase() ?? '' : '';
      return isUuid(sale) ? sale : null;
    } catch (error) {
      // sem a venda, a pendência sai mesmo assim: avisar a mais é melhor que esconder. Só o código vai para o log.
      this.deps.logger?.error({ event: 'fiscal.auto_issue.pending_sale_unavailable', eventSeq: event.seq, code: capabilityErrorCode(error) },
        'aviso: a pendência da emissão automática sai sem a venda (não foi possível lê-la agora)');
      return null;
    }
  }

  private async pending(scope: FiscalScope, audit: AutoIssueAudit, report: AutoIssueRunReport, input: {
    kind: AutoIssuePendingKind; establishmentId: string | null; event: AutoIssueEvent; dedupeKey: string; reasonCode: string; message: string;
    origin: AutoIssueOrigin | null; salesDocumentId: string | null; fiscalDocumentId: string | null; standingApprovalId: string | null;
  }): Promise<void> {
    const { backend } = this.deps;
    const id = autoIssuePendingId(scope, input.event.id, input.dedupeKey);
    const reasonCode = /^[A-Z0-9_]{2,80}$/u.test(input.reasonCode) ? input.reasonCode : 'AUTO_ISSUE_NOT_ISSUED';
    const salesDocumentId = input.salesDocumentId ?? await this.saleOf(scope, input.event);
    await backend.transaction(scope, async (tx) => {
      const inserted = await backend.repository.insertPending(tx, scope, {
        id, establishmentId: input.establishmentId, eventId: input.event.id, eventSeq: input.event.seq, dedupeKey: input.dedupeKey, kind: input.kind, reasonCode,
        message: clip(input.message), originKind: input.origin?.kind ?? null, originId: input.origin?.id ?? null, salesDocumentId,
        fiscalDocumentId: input.fiscalDocumentId, standingApprovalId: input.standingApprovalId, createdBy: AUTO_ISSUE_ACTOR,
      });
      if (!inserted) return;
      report.pendings += 1;
      await audit(scope, {
        action: input.kind === 'estorno_avaliar' ? 'fiscal.auto_issue.reversal_pending' : 'fiscal.auto_issue.pending', resource: 'fiscal_auto_issue_pendings',
        recordId: id, summary: clip(input.message).slice(0, 300),
        after: { kind: input.kind, reasonCode, eventId: input.event.id, originKind: input.origin?.kind ?? null, originId: input.origin?.id ?? null,
          fiscalDocumentId: input.fiscalDocumentId },
      }, tx);
    });
  }
}
