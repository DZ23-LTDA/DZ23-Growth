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
 *   - "pode ter saído" (nota em `enviando`, `processando`, `situacao_incerta`, contingência) ou erro inesperado → o cursor
 *     NÃO anda; a próxima rodada consulta a MESMA chave (a reconsulta da D4 resolve a nota) antes de seguir;
 *   - `finance.settlement.reversed` → nunca cancela: pendência "avalie cancelar ou devolver" para cada nota viva da operação.
 * Configuração ligada numa filial (só a matriz emite enquanto a venda não tem estabelecimento) → pendência visível, nunca "done" mudo.
 * Evento gravado antes da autorização vigente não emite. Autorização revogada, de outro escopo ou de outro estabelecimento
 * → não emite (pendência "a autorização não confere").
 *
 * Nada aqui lê o navegador; nenhuma rota chama este consumidor (só a rotina `emissao-automatica` do worker fiscal).
 */

import { isPendingFiscalStatus, isRetryableFiscalStatus } from '../issuance/state-machine.js';
import { autoIssuePendingId } from './auto-issue.repository.js';
import {
  AUTO_ISSUE_ACTOR,
  AUTO_ISSUE_EVENT_GRACE_MS,
  AUTO_ISSUE_PAGE,
  AUTO_ISSUE_PENDING_PREFIX,
  autoIssueKey,
} from './auto-issue.types.js';

import type { FiscalActorContext, FiscalDocumentV2, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { AutoIssueBackend } from './auto-issue.repository.js';
import type { AutoIssueAudit, AutoIssueEvent, AutoIssueModel, AutoIssuePendingKind, AutoIssueTrigger, FinanceDocumentOrigin } from './auto-issue.types.js';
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
}

export type AutoIssueRunReport = { processed: number; issued: number; pendings: number; blocked: boolean; failed: number; cursor: string };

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

export class FiscalAutoIssueConsumer<Tx = unknown> {
  constructor(private readonly deps: AutoIssueConsumerDeps<Tx>) {}

  async run(scope: FiscalScope, options: { audit: AutoIssueAudit; issueAudit: FiscalActorContext['audit'] }): Promise<AutoIssueRunReport> {
    const { backend } = this.deps;
    const report: AutoIssueRunReport = { processed: 0, issued: 0, pendings: 0, blocked: false, failed: 0, cursor: '0' };
    const recordedBefore = new Date(this.deps.clock.now().getTime() - (this.deps.graceMs ?? AUTO_ISSUE_EVENT_GRACE_MS));
    const start = await backend.transaction(scope, async (tx) => ({
      cursor: await backend.repository.readCursor(tx, scope),
      enabled: (await backend.repository.listEnabledSettings(tx, scope)).length > 0,
    }));
    report.cursor = start.cursor;
    if (!start.enabled) {
      // Nada ligado: o histórico não fica esperando (ligar depois nunca emite nota de recebimento antigo).
      report.cursor = await backend.transaction(scope, async (tx) => {
        const last = await backend.repository.lastEventSeq(tx, scope, recordedBefore);
        if (last === null || BigInt(last) <= BigInt(start.cursor)) return start.cursor;
        return (await backend.repository.advanceCursor(tx, scope, start.cursor, last)) ? last : start.cursor;
      });
      return report;
    }
    const events = await backend.transaction(scope, (tx) => backend.repository.listEvents(tx, scope, { afterSeq: start.cursor, limit: AUTO_ISSUE_PAGE, recordedBefore }));
    let cursor = start.cursor;
    const ctx = this.actorContext(scope, options.issueAudit);
    for (const event of events) {
      let outcome: Outcome;
      try {
        outcome = await this.handle(ctx, event, options.audit, report);
      } catch (error) {
        report.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.auto_issue.failed', eventSeq: event.seq, code: (error as { code?: string }).code ?? null },
          'emissão automática parou neste evento; a próxima rodada tenta de novo (o cursor não andou)');
        outcome = 'blocked';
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
    return report;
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
      // A venda mudou entre a prévia e a emissão: a próxima rodada calcula de novo (nada foi enviado).
      if (code === 'FISCAL_PREVIEW_STALE') return 'blocked';
      if (!isDomainError(error)) throw error;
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

  private async pending(scope: FiscalScope, audit: AutoIssueAudit, report: AutoIssueRunReport, input: {
    kind: AutoIssuePendingKind; establishmentId: string; event: AutoIssueEvent; dedupeKey: string; reasonCode: string; message: string;
    origin: AutoIssueOrigin | null; salesDocumentId: string | null; fiscalDocumentId: string | null; standingApprovalId: string | null;
  }): Promise<void> {
    const { backend } = this.deps;
    const id = autoIssuePendingId(scope, input.event.id, input.dedupeKey);
    const reasonCode = /^[A-Z0-9_]{2,80}$/u.test(input.reasonCode) ? input.reasonCode : 'AUTO_ISSUE_NOT_ISSUED';
    await backend.transaction(scope, async (tx) => {
      const inserted = await backend.repository.insertPending(tx, scope, {
        id, establishmentId: input.establishmentId, eventId: input.event.id, eventSeq: input.event.seq, dedupeKey: input.dedupeKey, kind: input.kind, reasonCode,
        message: clip(input.message), originKind: input.origin?.kind ?? null, originId: input.origin?.id ?? null, salesDocumentId: input.salesDocumentId,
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
