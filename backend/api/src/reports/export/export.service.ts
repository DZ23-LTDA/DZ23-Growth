import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { reportDeniedMessage } from '../library/denied-message.js';
import { AuditWriteError } from '../../audit-trail/audit-writer.js';
import { buildContentDisposition } from '../../storage/validation/file-content-validation.js';
import { MAX_REPORT_PAGE_SIZE, ReportEngineError, assertReportResult, reportOwnOnly, reportRunContextOf, reportScopeOf, resolveBaseFilters } from '../engine/index.js';
import { coversExportAccess, exportAccessScopeOf } from './access-scope.js';
import {
  EXPORT_ASYNC_MAX_ROWS, EXPORT_CONTENT_TYPES, EXPORT_DOWNLOAD_TTL_SECONDS, EXPORT_MAX_FILTERS_BYTES, EXPORT_SYNC_MAX_ROWS, EXPORT_TTL_MS,
  REPORT_EXPORT_FORMATS, canonicalJson, exportFileName, exportObjectKey, renderReportExport, sha256Hex,
} from './export-files.js';
import { withHiddenCells } from './hidden-cells.js';

import type { AccessTarget } from '../../access-control/access-policy.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent, AuditRequest, AuditSink } from '../../audit-trail/audit-trail.service.js';
import type { AnyLibraryReport, MetricLookup, ReportReadExecutor, ReportScope } from '../engine/index.js';
import type { ReportResult, ReportRunContext } from '../types.js';
import type { ExportDocument, RenderedExport, ReportExportFormat } from './export-files.js';
import type { ExportScope, ExportStatus, ReportExportBackend, ReportExportRow } from './export.repository.js';

/**
 * F6-D2 (REQ-F6-014, REQ-F6-016, REQ-F6-017, REQ-F6-037, REQ-F6-054; ADR-0009 §2.8): exportação de relatório.
 *
 * - Na hora (`exportNow`): até 5.000 linhas (acima → 422 `REPORT_EXPORT_TOO_LARGE_SYNC`, antes de gerar arquivo). Lê o
 *   relatório inteiro (todas as páginas) numa ÚNICA transação `READ ONLY REPEATABLE READ` do motor, com o acesso de quem
 *   pede; gera o arquivo, guarda no armazenamento e grava a linha `pronto` + a trilha `reports.export.created` (relatório,
 *   versão, filtros normalizados + hash, formato, linhas, bytes, SHA-256 — nunca o conteúdo) na MESMA transação. Se a
 *   transação falha, o objeto é apagado.
 * - Em segundo plano (`requestExport` → `generatePending`): pedido idempotente (`pendente`, trilha
 *   `reports.export.requested`); a rotina `exportacoes-pendentes` pega um pedido por vez (`FOR UPDATE SKIP LOCKED`) e gera
 *   com o acesso de quem pediu RECONFERIDO NA HORA (saiu da empresa ou perdeu o acesso → `falhou: REPORT_EXPORT_SEM_ACESSO`).
 *   Falha passageira (banco, armazenamento, trilha) deixa o pedido para a próxima janela; depois de `EXPORT_MAX_ATTEMPTS`
 *   tentativas → `falhou: REPORT_EXPORT_DESISTIU` (nenhum pedido fica `gerando` para sempre).
 * - Lista e detalhe: as próprias; quem tem relatórios: autorizar (sem "só os seus") vê todas da empresa. Outra pessoa ou
 *   outra empresa → o mesmo 404 do inexistente.
 * - Download: confere inquilino, empresa, quem pediu (ou autorizar) e o acesso ao relatório DE NOVO; vencido → 410; o acesso de agora
 *   tem de cobrir o recorte com que o arquivo foi gerado (`access-scope.ts`; senão 403 ACCESS_SCOPE_DENIED); só então o link assinado de 5 min e a trilha `reports.export.downloaded`.
 * - Vencimento: 7 dias; a rotina `limpeza-exportacoes` apaga o objeto, marca `expirado` e grava `reports.export.expired`.
 * - Armazenamento fora do ar/sem configuração → 503 `REPORT_EXPORT_STORAGE_UNAVAILABLE` (na rotina: tenta de novo).
 */

export type ReportExportServiceErrorCode =
  | 'REPORT_EXPORT_FORMAT_INVALID'
  | 'REPORT_EXPORT_REQUEST_INVALID'
  | 'REPORT_EXPORT_TOO_LARGE_SYNC'
  | 'REPORT_EXPORT_TOO_LARGE'
  | 'REPORT_EXPORT_NOT_FOUND'
  | 'REPORT_EXPORT_NOT_READY'
  | 'REPORT_EXPORT_EXPIRED'
  | 'REPORT_EXPORT_STORAGE_UNAVAILABLE'
  | 'REPORT_EXPORT_SEM_ACESSO'
  | 'REPORT_EXPORT_SOURCE_GONE'
  | 'REPORT_EXPORT_DESISTIU'
  | 'REPORT_IDEMPOTENCY_CONFLICT';

const ERRORS: Readonly<Record<ReportExportServiceErrorCode, { status: number; message: string }>> = Object.freeze({
  REPORT_EXPORT_FORMAT_INVALID: { status: 400, message: 'Formato de exportação fora da lista. Use csv (planilha simples), xlsx (Excel) ou pdf (para ler e imprimir).' },
  REPORT_EXPORT_REQUEST_INVALID: {
    status: 400,
    message: 'Pedido de exportação fora do formato. Confira a fonte, o formato, os filtros e a chave de repetição (16 a 128 caracteres, sem espaço).',
  },
  REPORT_EXPORT_TOO_LARGE_SYNC: {
    status: 422,
    message: `O relatório tem mais de ${EXPORT_SYNC_MAX_ROWS.toLocaleString('pt-BR')} linhas para baixar na hora. Peça a exportação em segundo plano (aba Exportações): o arquivo fica pronto em alguns minutos.`,
  },
  REPORT_EXPORT_TOO_LARGE: {
    status: 422,
    message: `O relatório passa de ${EXPORT_ASYNC_MAX_ROWS.toLocaleString('pt-BR')} linhas. Escolha um período menor ou mais filtros e peça de novo.`,
  },
  REPORT_EXPORT_NOT_FOUND: { status: 404, message: 'Exportação não encontrada nesta empresa. Confira a lista de exportações.' },
  REPORT_EXPORT_NOT_READY: { status: 409, message: 'O arquivo desta exportação não está pronto (ainda gerando ou a geração falhou). Confira a situação na lista de exportações.' },
  REPORT_EXPORT_EXPIRED: { status: 410, message: 'O arquivo desta exportação venceu (ele fica 7 dias). Peça a exportação de novo.' },
  REPORT_EXPORT_STORAGE_UNAVAILABLE: {
    status: 503,
    message: 'O armazenamento de arquivos não está disponível, então nada foi exportado. Tente de novo em instantes; se continuar, avise o suporte.',
  },
  REPORT_EXPORT_SEM_ACESSO: { status: 403, message: 'Quem pediu a exportação não tem mais acesso a este relatório; o arquivo não foi gerado.' },
  REPORT_EXPORT_SOURCE_GONE: { status: 404, message: 'O relatório desta exportação não existe mais; o arquivo não foi gerado.' },
  REPORT_EXPORT_DESISTIU: { status: 503, message: 'O arquivo não pôde ser gerado depois de várias tentativas. Peça a exportação de novo; se continuar, avise o suporte.' },
  REPORT_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Essa chave de repetição já foi usada num pedido diferente. Gere outra chave para um pedido novo.' },
});

export class ReportExportServiceError extends Error {
  readonly statusCode: number;
  /** As mensagens são para a tela, também no 503. */
  readonly expose = true;

  constructor(readonly code: ReportExportServiceErrorCode, readonly details: Record<string, unknown> = {}) {
    super(ERRORS[code].message);
    this.name = 'ReportExportServiceError';
    this.statusCode = ERRORS[code].status;
  }
}

/** O pedaço do armazenamento que a exportação usa (o `StorageService` da F0 cumpre). */
export interface ReportExportStorage {
  putObject(input: { key: string; body: Uint8Array; contentType: string }): Promise<unknown>;
  deleteObject(key: string): Promise<unknown>;
  createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentType?: string; contentDisposition?: string }): Promise<string>;
}

/** Relatório personalizado (D1) como fonte: devolve o relatório executável da versão pedida (ou a atual), ou `null`. */
export type DefinitionExportResolver = (scope: ReportScope, definitionId: string, version?: number) => Promise<{ report: AnyLibraryReport; definitionVersion: number } | null>;

export type RequesterAccess = { access: EffectiveAccess; businessUnitIds: string[] };
/** O acesso ATUAL de quem pediu (vínculo ativo, perfil e unidades); `null` = não é mais membro ativo da empresa. */
export type RequesterAccessResolver = (scope: ExportScope, userId: string) => Promise<RequesterAccess | null>;

export type ExportAuditContext = { sink: AuditSink | undefined; request: AuditRequest };
export type ExportContext = { scope: ReportScope; audit: ExportAuditContext };

export type ExportSourceRef = { kind: 'biblioteca'; reportKey: string } | { kind: 'personalizado'; definitionId: string; definitionVersion?: number };

export interface ExportJobInput {
  scope: ExportScope & { timeZone: string };
  now: Date;
  audit: ExportAuditContext;
  requesterAccess: RequesterAccessResolver;
  /** Pedidos por rodada (padrão 20). */
  limit?: number;
  checkpoint?: () => Promise<void>;
}

export interface ReportExportView {
  id: string;
  sourceKind: ReportExportRow['sourceKind'];
  reportKey: string | null;
  definitionId: string | null;
  definitionVersion: number | null;
  format: string;
  status: ExportStatus;
  requestedBy: string;
  filters: Record<string, unknown> | null;
  filtersHash: string;
  rowCount: number | null;
  byteSize: number | null;
  sha256: string | null;
  errorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

/** FIX-F6-RISCO c: a exportação com o que a rota aceita desta pessoa agora (`download`: a mesma conferência do download). */
export type ReportExportItemView = ReportExportView & { capabilities: { download: boolean } };

export interface ReportExportServiceDeps<Tx> {
  backend: ReportExportBackend<Tx>;
  storage: ReportExportStorage;
  executor: ReportReadExecutor;
  reports: readonly AnyLibraryReport[];
  metricLookup?: MetricLookup;
  clock: () => Date;
  /** Nome da empresa no cabeçalho do PDF, lido na transação do relatório. Sem ele, o PDF sai sem a linha da empresa. */
  companyName?: (tx: ReportRunContext['tx'], scope: ExportScope) => Promise<string | null>;
  /** Fonte "personalizado" (junção da D1). Sem ela, todo relatório personalizado é o mesmo 404 do inexistente. */
  definitions?: DefinitionExportResolver;
  /** Módulo ligado na empresa (só na API; a rotina não confere). */
  moduleEnabled?: (scope: ExportScope, moduleId: string) => Promise<boolean>;
  /** Tempo-limite da exportação na hora (padrão do motor, 15 s) e da rotina (padrão 120 s). */
  statementTimeoutMs?: number;
  workerStatementTimeoutMs?: number;
  ids?: () => string;
  /** Milissegundos decorridos num relógio que só anda para a frente (padrão: `performance.now`). */
  elapsedMs?: () => number;
}

export const EXPORT_GENERATE_SYSTEM_ACTOR = 'sistema:exportacoes-pendentes';
export const EXPORT_CLEANUP_SYSTEM_ACTOR = 'sistema:limpeza-exportacoes';
/** Um `gerando` parado há mais que isto (o processo caiu no meio) volta a ser pego. */
export const EXPORT_STALE_GENERATING_MS = 15 * 60_000;
/** Tentativas da rotina num pedido (uma a cada 15 min: cerca de 2 h 30) antes de desistir dele. */
export const EXPORT_MAX_ATTEMPTS = 10;
export const EXPORT_WORKER_STATEMENT_TIMEOUT_MS = 120_000;

const VIEW_REPORTS: AccessTarget = { resource: 'reports', action: 'view' };
const APPROVE_REPORTS: AccessTarget = { resource: 'reports', action: 'approve' };
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{16,128}$/u;
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,80}$/u;
/** Erros de que a rotina não se recupera tentando de novo: o pedido vira `falhou` com o código. */
const PERMANENT_CODES: ReadonlySet<string> = new Set([
  'REPORT_EXPORT_SEM_ACESSO', 'REPORT_EXPORT_SOURCE_GONE', 'REPORT_EXPORT_DESISTIU', 'REPORT_EXPORT_TOO_LARGE', 'REPORT_EXPORT_FORMAT_INVALID', 'REPORT_QUERY_INVALID',
  'REPORT_PAGE_INVALID', 'REPORT_PERIOD_INVALID', 'REPORT_PERIOD_TOO_LONG', 'REPORT_TIMEOUT', 'REPORT_ENGINE_CONTRACT', 'REPORT_VALUE_UNSAFE',
  'REPORT_EXPORT_CELL_TYPE', 'REPORT_EXPORT_META_INVALID', 'REPORT_EXPORT_ZIP_ENTRY', 'REPORT_METRIC_NOT_FOUND',
]);

function codeOf(error: unknown, fallback = 'REPORT_EXPORT_FAILED'): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : fallback;
}

const notFoundExport = () => new ReportExportServiceError('REPORT_EXPORT_NOT_FOUND');
const notFoundReport = () => new ReportEngineError('REPORT_NOT_FOUND');
const denied = (code: 'ACCESS_ACTION_DENIED' | 'ACCESS_OWN_ONLY' | 'ACCESS_SCOPE_DENIED') => new AccessDeniedError(code, accessDeniedMessage(code, VIEW_REPORTS));
const WIDER_FILE_MESSAGE = 'Este arquivo foi gerado com um acesso maior que o seu de agora. Exporte o relatório de novo para baixar o que você pode ver.';
/** A fonte não existe (ou não é visível) para a pessoa; falha do banco não é isto e sobe como veio. */
const isMissingSource = (error: unknown): boolean => error instanceof ReportEngineError && error.code === 'REPORT_NOT_FOUND';

/** A visão para a API: nunca a chave do objeto, a chave de idempotência nem o escopo. Vencido pelo relógio aparece `expirado`. */
export function exportViewOf(row: ReportExportRow, now: Date): ReportExportView {
  const expired = row.status === 'pronto' && row.expiresAt !== null && row.expiresAt <= now.toISOString();
  return {
    id: row.id, sourceKind: row.sourceKind, reportKey: row.reportKey, definitionId: row.definitionId, definitionVersion: row.definitionVersion,
    format: row.format, status: expired ? 'expirado' : row.status, requestedBy: row.requestedBy, filters: row.filters, filtersHash: row.filtersHash,
    rowCount: row.rowCount, byteSize: row.byteSize, sha256: row.sha256, errorCode: row.errorCode, createdAt: row.createdAt, finishedAt: row.finishedAt,
    expiresAt: row.expiresAt,
  };
}

type ResolvedSource = { report: AnyLibraryReport; reportKey: string | null; definitionId: string | null; definitionVersion: number | null };

function refOf(row: ReportExportRow): ExportSourceRef {
  return row.sourceKind === 'personalizado'
    ? { kind: 'personalizado', definitionId: row.definitionId ?? '', ...(row.definitionVersion === null ? {} : { definitionVersion: row.definitionVersion }) }
    : { kind: 'biblioteca', reportKey: row.reportKey ?? '' };
}

function documentOf(result: ReportResult<unknown>, rows: readonly unknown[], companyName: string | null): ExportDocument {
  const records = rows.map((row) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'linha_nao_objeto' });
    return withHiddenCells(row as Record<string, unknown>);
  });
  return {
    title: result.title, reportKey: result.reportKey, period: result.period, timeZone: result.timeZone, generatedAt: result.generatedAt,
    dataAsOf: result.dataAsOf, partial: result.partial, restricted: [...result.restricted],
    columns: result.columns.map((column) => ({ key: column.key, label: column.label, kind: column.kind })), rows: records,
    totals: { ...result.totals }, companyName,
    reconciliation: result.reconciliation.map((line) => ({ ...line })), limitations: [...result.limitations],
  };
}

function periodOfRow(row: ReportExportRow): { from: string; to: string } {
  const from = typeof row.filters?.from === 'string' ? row.filters.from : row.createdAt.slice(0, 10);
  const to = typeof row.filters?.to === 'string' ? row.filters.to : row.createdAt.slice(0, 10);
  return { from, to };
}

export class ReportExportService<Tx> {
  private readonly now: () => Date;
  private readonly ids: () => string;
  private readonly elapsedMs: () => number;

  constructor(private readonly deps: ReportExportServiceDeps<Tx>) {
    this.now = deps.clock;
    this.ids = deps.ids ?? (() => randomUUID());
    this.elapsedMs = deps.elapsedMs ?? (() => performance.now());
  }

  /* -------------------------------- na hora -------------------------------- */

  async exportNow(ctx: ExportContext, ref: ExportSourceRef, rawQuery: unknown, format: unknown): Promise<{
    export: ReportExportView; file: { body: Uint8Array; contentType: string; fileName: string };
  }> {
    const chosen = this.formatOf(format);
    const source = await this.resolveSource(ctx.scope, ref);
    await this.assertCanExport(ctx.scope, source.report, 'exportar');
    const filters = this.normalizeFilters(ctx.scope, source.report, rawQuery);
    const collected = await this.collect(source.report, ctx.scope, filters, EXPORT_SYNC_MAX_ROWS, 'REPORT_EXPORT_TOO_LARGE_SYNC', this.deps.statementTimeoutMs);
    const rendered = await renderReportExport(chosen, documentOf(collected.result, collected.rows, collected.companyName));
    const now = this.now();
    const id = this.ids();
    const storageKey = exportObjectKey({ tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, exportId: id, format: chosen });
    const row = this.newRow(ctx.scope, source, filters, chosen, now, id, {
      status: 'pronto', rowCount: rendered.rowCount, byteSize: rendered.byteSize, sha256: rendered.sha256, storageKey,
      expiresAt: new Date(now.getTime() + EXPORT_TTL_MS).toISOString(), finishedAt: now.toISOString(), accessScope: exportAccessScopeOf(ctx.scope),
    });
    await this.put(storageKey, rendered);
    try {
      await this.deps.backend.transaction(ctx.scope, async (tx) => {
        if (!(await this.deps.backend.repository.insert(tx, row))) throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'insercao_recusada' });
        await this.audit(ctx.audit, this.createdEvent(row, 'na_hora'), tx);
      });
    } catch (error) {
      // Nada de arquivo sem linha: a transação voltou, o objeto sai (melhor esforço; a limpeza não o veria).
      await this.deps.storage.deleteObject(storageKey).catch(() => undefined);
      throw error;
    }
    return {
      export: exportViewOf(row, now),
      file: { body: rendered.body, contentType: rendered.contentType, fileName: exportFileName({ reportKey: source.reportKey ?? 'personalizado', period: collected.result.period, format: chosen }) },
    };
  }

  /* ------------------------------ segundo plano ------------------------------ */

  async requestExport(ctx: ExportContext, input: { source: ExportSourceRef; query: unknown; format: unknown; idempotencyKey?: string }): Promise<{ export: ReportExportItemView; replayed: boolean }> {
    const chosen = this.formatOf(input.format);
    const key = input.idempotencyKey;
    if (key !== undefined && (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key))) throw new ReportExportServiceError('REPORT_EXPORT_REQUEST_INVALID', { field: 'idempotencyKey' });
    const source = await this.resolveSource(ctx.scope, input.source);
    await this.assertCanExport(ctx.scope, source.report, 'exportar');
    const filters = this.normalizeFilters(ctx.scope, source.report, input.query);
    const fingerprint = sha256Hex(canonicalJson({
      source: { reportKey: source.reportKey, definitionId: source.definitionId, definitionVersion: source.definitionVersion }, format: chosen, filters,
    }));
    const now = this.now();
    const row = this.newRow(ctx.scope, source, filters, chosen, now, this.ids(), {
      status: 'pendente', rowCount: null, byteSize: null, sha256: null, storageKey: null, expiresAt: null, finishedAt: null,
      idempotencyKey: key ?? null, requestFingerprint: key === undefined ? null : fingerprint,
    });
    const repository = this.deps.backend.repository;
    const saved = await this.deps.backend.transaction(ctx.scope, async (tx) => {
      const replay = async () => {
        const existing = key === undefined ? null : await repository.findByIdempotency(tx, ctx.scope, ctx.scope.actorId, key);
        if (!existing) return null;
        if (existing.requestFingerprint !== fingerprint) throw new ReportExportServiceError('REPORT_IDEMPOTENCY_CONFLICT');
        return { row: existing, replayed: true };
      };
      const before = await replay();
      if (before) return before;
      if (!(await repository.insert(tx, row))) {
        const raced = await replay();
        if (raced) return raced;
        throw new ReportExportServiceError('REPORT_IDEMPOTENCY_CONFLICT');
      }
      await this.audit(ctx.audit, {
        action: 'reports.export.requested', resource: 'report_exports', recordId: row.id, scope: { tenantId: row.tenantId, companyId: row.companyId },
        summary: `Exportação ${chosen.toUpperCase()} pedida em segundo plano.`,
        after: this.sourceFields(row),
      }, tx);
      return { row, replayed: false };
    });
    // Fora da transação: conferir o acesso ao relatório personalizado abre outra leitura.
    return { export: await this.itemOf(ctx.scope, saved.row, now), replayed: saved.replayed };
  }

  /**
   * Rotina `exportacoes-pendentes`: gera os pedidos de UMA empresa, um por transação.
   * `failed` conta os pedidos que não foram gerados nesta rodada; `retried` é a parte deles que continua `gerando` para nova
   * tentativa (falha que não é do pedido: armazenamento, banco, trilha) — a rotina degrada a saúde por esses.
   * O pedido é marcado com a hora em que foi PEGO (começo da rodada + tempo decorrido): numa rodada longa, outra rotina não o
   * toma por parado antes dos 15 minutos.
   */
  async generatePending(job: ExportJobInput): Promise<{ processed: number; failed: number; retried: number; codes: string[] }> {
    const report = { processed: 0, failed: 0, retried: 0, codes: [] as string[] };
    const scope = { tenantId: job.scope.tenantId, companyId: job.scope.companyId };
    const repository = this.deps.backend.repository;
    const limit = job.limit ?? 20;
    const started = this.elapsedMs();
    for (let index = 0; index < limit; index += 1) {
      if (index > 0 && job.checkpoint) await job.checkpoint();
      const claimedAt = new Date(job.now.getTime() + Math.max(0, this.elapsedMs() - started));
      const claimed = await this.deps.backend.transaction(scope, (tx) => repository.claimNext(tx, scope, {
        now: claimedAt, staleBefore: new Date(claimedAt.getTime() - EXPORT_STALE_GENERATING_MS), actor: EXPORT_GENERATE_SYSTEM_ACTOR,
      }));
      if (!claimed) break;
      const outcome = await this.generateOne(job, claimed);
      if (outcome.ok) report.processed += 1;
      else {
        report.failed += 1;
        if (outcome.retry) report.retried += 1;
        report.codes.push(outcome.code);
      }
    }
    return report;
  }

  /* --------------------------------- leitura --------------------------------- */

  async list(ctx: ExportContext, options: { limit?: number } = {}): Promise<{ items: ReportExportItemView[]; timeZone: string; capabilities: { seeAll: boolean } }> {
    this.assertView(ctx.scope);
    const all = this.seesAll(ctx.scope);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const now = this.now();
    const rows = await this.deps.backend.transaction(ctx.scope, (tx) => this.deps.backend.repository.list(tx, ctx.scope,
      { limit, ...(all ? {} : { requestedBy: ctx.scope.actorId }) }));
    const known = new Map<string, Promise<boolean>>();
    const items: ReportExportItemView[] = [];
    for (const row of rows) items.push(await this.itemOf(ctx.scope, row, now, known));
    return { items, timeZone: ctx.scope.timeZone, capabilities: { seeAll: all } };
  }

  async get(ctx: ExportContext, id: string): Promise<{ export: ReportExportItemView }> {
    const row = await this.visibleRow(ctx.scope, id);
    return { export: await this.itemOf(ctx.scope, row, this.now()) };
  }

  /** Link assinado de 5 min, depois de conferir de novo o acesso ao relatório. Grava `reports.export.downloaded`. */
  async download(ctx: ExportContext, id: string): Promise<{ url: string; expiresInSeconds: number; expiresAt: string; export: ReportExportView }> {
    const row = await this.visibleRow(ctx.scope, id);
    const now = this.now();
    if (row.status === 'expirado' || (row.status === 'pronto' && row.expiresAt !== null && row.expiresAt <= now.toISOString())) {
      throw new ReportExportServiceError('REPORT_EXPORT_EXPIRED');
    }
    if (row.status !== 'pronto' || row.storageKey === null) throw new ReportExportServiceError('REPORT_EXPORT_NOT_READY', { status: row.status });
    await this.assertCanDownload(ctx.scope, row);
    const format = REPORT_EXPORT_FORMATS.find((candidate) => candidate === row.format);
    const fileName = format ? exportFileName({ reportKey: row.reportKey ?? 'personalizado', period: periodOfRow(row), format }) : `relatorio-${row.id}`;
    let url: string;
    try {
      url = await this.deps.storage.createSignedDownloadUrl({
        key: row.storageKey, ttlSeconds: EXPORT_DOWNLOAD_TTL_SECONDS, ...(format ? { contentType: EXPORT_CONTENT_TYPES[format] } : {}),
        contentDisposition: buildContentDisposition(fileName, 'attachment'),
      });
    } catch {
      throw new ReportExportServiceError('REPORT_EXPORT_STORAGE_UNAVAILABLE');
    }
    await this.deps.backend.transaction(ctx.scope, (tx) => this.audit(ctx.audit, {
      action: 'reports.export.downloaded', resource: 'report_exports', recordId: row.id, scope: { tenantId: row.tenantId, companyId: row.companyId },
      summary: `Arquivo da exportação ${row.format.toUpperCase()} baixado (link de ${EXPORT_DOWNLOAD_TTL_SECONDS / 60} minutos).`,
      after: { ...this.sourceFields(row), sha256: row.sha256, byteSize: row.byteSize, rowCount: row.rowCount },
    }, tx));
    return { url, expiresInSeconds: EXPORT_DOWNLOAD_TTL_SECONDS, expiresAt: new Date(now.getTime() + EXPORT_DOWNLOAD_TTL_SECONDS * 1000).toISOString(), export: exportViewOf(row, now) };
  }

  /** A pessoa de `ctx` baixaria este arquivo agora? A mesma conferência do download; falha do banco sobe (não é "não"). */
  async canDownload(ctx: Pick<ExportContext, 'scope'>, id: string): Promise<boolean> {
    try {
      await this.assertCanDownload(ctx.scope, await this.visibleRow(ctx.scope, id));
      return true;
    } catch (error) {
      if (error instanceof AccessDeniedError || (error instanceof ReportExportServiceError && error.code === 'REPORT_EXPORT_NOT_FOUND')) return false;
      throw error;
    }
  }

  /**
   * F7-FIX-K4 (PEND-211, item 5): a pessoa ainda alcança este relatório? Para o link de arquivo entregue a uma IA, que é aberto depois. Exportação
   * guardada segue a regra do download; relatório baixado na hora, a da exportação.
   */
  async mayOpen({ scope }: Pick<ExportContext, 'scope'>, source: ExportSourceRef | { kind: 'exportacao'; exportId: string }): Promise<boolean> {
    if (source.kind === 'exportacao') return this.canDownload({ scope }, source.exportId);
    try {
      this.assertView(scope);
      await this.assertCanExport(scope, (await this.resolveSource(scope, source)).report, 'baixar');
      return true;
    } catch (error) {
      if (error instanceof AccessDeniedError || isMissingSource(error)) return false;
      throw error;
    }
  }

  /** Rotina `limpeza-exportacoes`: apaga o objeto de cada pronto vencido, marca `expirado` e grava a trilha. */
  async purgeExpired(job: Pick<ExportJobInput, 'scope' | 'now' | 'audit' | 'checkpoint'> & { limit?: number }): Promise<{ expired: number; failed: number; codes: string[] }> {
    const report = { expired: 0, failed: 0, codes: [] as string[] };
    const scope = { tenantId: job.scope.tenantId, companyId: job.scope.companyId };
    const repository = this.deps.backend.repository;
    const limit = job.limit ?? 200;
    for (let index = 0; index < limit; index += 1) {
      if (index > 0 && index % 50 === 0 && job.checkpoint) await job.checkpoint();
      let done: boolean;
      try {
        done = await this.deps.backend.transaction(scope, async (tx) => {
          const row = await repository.nextExpired(tx, scope, job.now);
          if (!row) return true;
          // Apaga o objeto ANTES de marcar: se o apagar falha, a linha continua pronta (vencida) e a próxima rodada tenta.
          if (row.storageKey !== null) {
            try {
              await this.deps.storage.deleteObject(row.storageKey);
            } catch {
              throw new ReportExportServiceError('REPORT_EXPORT_STORAGE_UNAVAILABLE');
            }
          }
          if (!(await repository.markExpired(tx, scope, row.id, { at: job.now.toISOString(), actor: EXPORT_CLEANUP_SYSTEM_ACTOR }))) return false;
          await this.audit(job.audit, {
            action: 'reports.export.expired', resource: 'report_exports', recordId: row.id, scope, actorKind: 'system', actorId: EXPORT_CLEANUP_SYSTEM_ACTOR,
            summary: 'Arquivo de exportação vencido (7 dias) apagado do armazenamento.',
            after: { ...this.sourceFields(row), sha256: row.sha256, expiresAt: row.expiresAt },
          }, tx);
          report.expired += 1;
          return false;
        });
      } catch (error) {
        report.failed += 1;
        report.codes.push(codeOf(error));
        break;
      }
      if (done) break;
    }
    return report;
  }

  /* -------------------------------- internos -------------------------------- */

  private async generateOne(job: ExportJobInput, row: ReportExportRow): Promise<{ ok: true } | { ok: false; retry: boolean; code: string }> {
    const scope = { tenantId: row.tenantId, companyId: row.companyId };
    try {
      // Passou do teto sem terminar (o processo caiu em todas): não executa de novo o que o derruba.
      if (row.attempts > EXPORT_MAX_ATTEMPTS) throw new ReportExportServiceError('REPORT_EXPORT_DESISTIU');
      const resolved = await job.requesterAccess(scope, row.requestedBy);
      if (!resolved) throw new ReportExportServiceError('REPORT_EXPORT_SEM_ACESSO');
      const requester = reportScopeOf({
        ...scope, actorId: row.requestedBy, access: resolved.access, memberBusinessUnitIds: resolved.businessUnitIds, timeZone: job.scope.timeZone, now: job.now,
      });
      const source = await this.resolveSource(requester, refOf(row)).catch((error: unknown) => {
        throw isMissingSource(error) ? new ReportExportServiceError('REPORT_EXPORT_SOURCE_GONE') : error;
      });
      await this.assertCanExport(requester, source.report, 'baixar').catch((error: unknown) => {
        throw error instanceof AccessDeniedError ? new ReportExportServiceError('REPORT_EXPORT_SEM_ACESSO') : error;
      });
      const format = REPORT_EXPORT_FORMATS.find((candidate) => candidate === row.format);
      if (!format) throw new ReportExportServiceError('REPORT_EXPORT_FORMAT_INVALID');
      if (row.filters === null) throw new ReportEngineError('REPORT_QUERY_INVALID', { reason: 'pedido_sem_filtros' });
      const collected = await this.collect(source.report, requester, row.filters, EXPORT_ASYNC_MAX_ROWS, 'REPORT_EXPORT_TOO_LARGE',
        this.deps.workerStatementTimeoutMs ?? EXPORT_WORKER_STATEMENT_TIMEOUT_MS, job.now);
      const rendered = await renderReportExport(format, documentOf(collected.result, collected.rows, collected.companyName));
      const storageKey = exportObjectKey({ ...scope, exportId: row.id, format });
      await this.put(storageKey, rendered);
      const finishedAt = job.now.toISOString();
      const ready = { ...row, status: 'pronto' as const, rowCount: rendered.rowCount, byteSize: rendered.byteSize, sha256: rendered.sha256, storageKey,
        expiresAt: new Date(job.now.getTime() + EXPORT_TTL_MS).toISOString(), finishedAt };
      await this.deps.backend.transaction(scope, async (tx) => {
        const marked = await this.deps.backend.repository.markReady(tx, scope, row.id, {
          rowCount: rendered.rowCount, byteSize: rendered.byteSize, sha256: rendered.sha256, storageKey, expiresAt: ready.expiresAt, finishedAt,
          accessScope: exportAccessScopeOf(requester), actor: EXPORT_GENERATE_SYSTEM_ACTOR,
        });
        if (!marked) throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'pedido_mudou_de_estado' });
        await this.audit(job.audit, { ...this.createdEvent(ready, 'segundo_plano'), actorKind: 'system', actorId: EXPORT_GENERATE_SYSTEM_ACTOR }, tx);
      });
      return { ok: true };
    } catch (error) {
      const cause = codeOf(error);
      // Falha passageira: fica `gerando` e volta a ser pego depois da janela (sem laço apertado), até o teto de tentativas.
      if (!PERMANENT_CODES.has(cause) && row.attempts < EXPORT_MAX_ATTEMPTS) return { ok: false, retry: true, code: cause };
      const code = PERMANENT_CODES.has(cause) ? cause : 'REPORT_EXPORT_DESISTIU';
      const failed = await this.deps.backend.transaction(scope, async (tx) => {
        if (!(await this.deps.backend.repository.markFailed(tx, scope, row.id, { errorCode: code, finishedAt: job.now.toISOString(), actor: EXPORT_GENERATE_SYSTEM_ACTOR }))) return false;
        await this.audit(job.audit, {
          action: 'reports.export.failed', resource: 'report_exports', recordId: row.id, scope, actorKind: 'system', actorId: EXPORT_GENERATE_SYSTEM_ACTOR,
          summary: `Exportação em segundo plano não gerada (${code}).`,
          after: { ...this.sourceFields(row), errorCode: code, ...(cause === code ? {} : { cause }) },
        }, tx);
        return true;
      }).catch(() => false);
      // Uma tentativa anterior pode ter guardado o arquivo e caído antes de fechar a linha: sem linha pronta, ninguém o apagaria.
      const format = REPORT_EXPORT_FORMATS.find((candidate) => candidate === row.format);
      if (failed && format) await this.deps.storage.deleteObject(exportObjectKey({ ...scope, exportId: row.id, format })).catch(() => undefined);
      return { ok: false, retry: false, code };
    }
  }

  /** `known`: numa lista, o acesso a cada fonte é conferido uma vez. Falha do banco sobe: não é um "não pode". */
  private async itemOf(scope: ReportScope, row: ReportExportRow, now: Date, known = new Map<string, Promise<boolean>>()): Promise<ReportExportItemView> {
    const view = exportViewOf(row, now);
    if (view.status !== 'pronto' || row.storageKey === null || !coversExportAccess(scope, row.accessScope, row.requestedBy)) return { ...view, capabilities: { download: false } };
    const key = canonicalJson(refOf(row));
    const allowed = known.get(key) ?? this.assertCanDownloadSource(scope, row).then(() => true, (error: unknown) => {
      if (error instanceof AccessDeniedError) return false;
      throw error;
    });
    known.set(key, allowed);
    return { ...view, capabilities: { download: await allowed } };
  }

  private async assertCanDownload(scope: ReportScope, row: ReportExportRow): Promise<void> {
    await this.assertCanDownloadSource(scope, row);
    // O arquivo é uma foto do acesso de quem pediu: quem vê menos hoje não o baixa.
    if (!coversExportAccess(scope, row.accessScope, row.requestedBy)) throw new AccessDeniedError('ACCESS_SCOPE_DENIED', WIDER_FILE_MESSAGE);
  }

  private async assertCanDownloadSource(scope: ReportScope, row: ReportExportRow): Promise<void> {
    // O acesso ao relatório é conferido DE NOVO (pode ter mudado desde a exportação): sem ele, 403.
    const source = await this.resolveSource(scope, refOf(row)).catch((error: unknown) => {
      throw isMissingSource(error) ? denied('ACCESS_ACTION_DENIED') : error;
    });
    await this.assertCanExport(scope, source.report, 'baixar');
  }

  private formatOf(format: unknown): ReportExportFormat {
    const chosen = REPORT_EXPORT_FORMATS.find((candidate) => candidate === format);
    if (!chosen) throw new ReportExportServiceError('REPORT_EXPORT_FORMAT_INVALID');
    return chosen;
  }

  private async resolveSource(scope: ReportScope, ref: ExportSourceRef): Promise<ResolvedSource> {
    if (ref.kind === 'biblioteca') {
      const report = this.deps.reports.find((candidate) => candidate.key === ref.reportKey);
      if (!report) throw notFoundReport();
      return { report, reportKey: report.key, definitionId: null, definitionVersion: null };
    }
    if (!this.deps.definitions || !UUID_TEXT.test(ref.definitionId)) throw notFoundReport();
    const resolved = await this.deps.definitions(scope, ref.definitionId, ref.definitionVersion);
    if (!resolved) throw notFoundReport();
    return { report: resolved.report, reportKey: null, definitionId: ref.definitionId, definitionVersion: resolved.definitionVersion };
  }

  private assertView(scope: ReportScope): void {
    const decision = decideAccess(scope.actorId, scope.access, VIEW_REPORTS);
    if (!decision.allowed) throw denied(decision.code);
  }

  /** Relatórios: autorizar sem "só os seus" → vê todas as exportações da empresa. */
  private seesAll(scope: ReportScope): boolean {
    return decideAccess(scope.actorId, scope.access, APPROVE_REPORTS).allowed && !reportOwnOnly(scope.access, 'reports', 'approve');
  }

  /**
   * Exportar: relatórios: ver + o acesso da fonte + módulo ligado. Sem a fonte (ou módulo desligado) → o mesmo 404 do
   * relatório inexistente; fonte restrita ("só os seus"/escopo) → 403 com o código. Baixar: tudo 403 (a pessoa sabe que a
   * exportação existe; o que mudou foi o acesso).
   */
  private async assertCanExport(scope: ReportScope, report: AnyLibraryReport, mode: 'exportar' | 'baixar'): Promise<void> {
    this.assertView(scope);
    const decision = report.access(scope.actorId, scope.access);
    if (!decision.allowed) {
      if (mode === 'exportar' && decision.code === 'ACCESS_ACTION_DENIED') throw notFoundReport();
      throw new AccessDeniedError(decision.code, reportDeniedMessage(report.key, decision.code));
    }
    if (this.deps.moduleEnabled && !(await this.deps.moduleEnabled({ tenantId: scope.tenantId, companyId: scope.companyId }, report.module))) {
      if (mode === 'exportar') throw notFoundReport();
      throw denied('ACCESS_ACTION_DENIED');
    }
  }

  private async visibleRow(scope: ReportScope, id: string): Promise<ReportExportRow> {
    this.assertView(scope);
    if (typeof id !== 'string' || !UUID_TEXT.test(id)) throw notFoundExport();
    const row = await this.deps.backend.transaction(scope, (tx) => this.deps.backend.repository.get(tx, scope, id));
    if (!row || (row.requestedBy !== scope.actorId && !this.seesAll(scope))) throw notFoundExport();
    return row;
  }

  /**
   * Filtros normalizados do pedido: o período resolvido em datas fixas (o "mês atual" de hoje continua o mesmo quando a
   * rotina gerar), a granularidade e os filtros próprios do relatório. Página e comparação não entram (a exportação leva
   * todas as linhas do período). Conferidos pelo esquema do relatório ANTES de gravar.
   */
  private normalizeFilters(scope: ReportScope, report: AnyLibraryReport, rawQuery: unknown): Record<string, unknown> {
    const query = typeof rawQuery === 'object' && rawQuery !== null && !Array.isArray(rawQuery) ? { ...(rawQuery as Record<string, unknown>) } : {};
    delete query.page;
    delete query.pageSize;
    delete query.cursor;
    delete query.comparison;
    const { base, rest } = resolveBaseFilters(query, scope.today, MAX_REPORT_PAGE_SIZE, { longPeriod: report.longPeriod });
    const normalized: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, rest,
      { preset: 'personalizado', from: base.period.from, to: base.period.to, granularity: base.granularity });
    const parsed = report.filters.safeParse({ ...rest, ...base, comparison: 'nenhuma', page: 1, pageSize: MAX_REPORT_PAGE_SIZE });
    if (!parsed.success) {
      throw new ReportEngineError('REPORT_QUERY_INVALID', { issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code })) });
    }
    const plain = JSON.parse(canonicalJson(normalized)) as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(plain), 'utf8') > EXPORT_MAX_FILTERS_BYTES) throw new ReportEngineError('REPORT_QUERY_INVALID', { reason: 'filtros_grandes_demais' });
    return plain;
  }

  /** Todas as linhas do período numa transação só (o motor: READ ONLY REPEATABLE READ, tempo-limite, uma conexão). */
  private async collect(report: AnyLibraryReport, scope: ReportScope, filters: Record<string, unknown>, maxRows: number,
    tooLarge: 'REPORT_EXPORT_TOO_LARGE_SYNC' | 'REPORT_EXPORT_TOO_LARGE', statementTimeoutMs: number | undefined, now?: Date): Promise<{ result: ReportResult<unknown>; rows: unknown[]; companyName: string | null }> {
    const { base, rest } = resolveBaseFilters(filters, scope.today, MAX_REPORT_PAGE_SIZE, { longPeriod: report.longPeriod });
    const parsed = report.filters.safeParse({ ...rest, ...base, comparison: 'nenhuma', page: 1, pageSize: MAX_REPORT_PAGE_SIZE });
    if (!parsed.success) throw new ReportEngineError('REPORT_QUERY_INVALID', { reason: 'filtros_do_relatorio' });
    const first = parsed.data;
    return this.deps.executor.run({
      tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scope.businessUnitIds,
      statementTimeoutMs: statementTimeoutMs ?? 15_000,
    }, async (snapshot) => {
      const ctx = reportRunContextOf(scope, snapshot, now ?? this.now());
      const expected = { reportKey: report.key, ctx, maxPageSize: MAX_REPORT_PAGE_SIZE, period: base.period, ...(this.deps.metricLookup ? { lookup: this.deps.metricLookup } : {}) };
      const head = await report.run(ctx, first);
      assertReportResult(head, expected);
      const rows: unknown[] = [...head.rows];
      const companyName = (await this.deps.companyName?.(ctx.tx, scope)) ?? null;
      if (head.page === null) {
        if (rows.length > maxRows) throw new ReportExportServiceError(tooLarge, { limit: maxRows });
        return { result: head, rows, companyName };
      }
      const total = head.page.total;
      if (total > maxRows) throw new ReportExportServiceError(tooLarge, { limit: maxRows, rows: total });
      for (let page = 2; rows.length < total; page += 1) {
        const next = await report.run(ctx, { ...first, page });
        assertReportResult(next, expected);
        if (next.rows.length === 0) break;
        rows.push(...next.rows);
        if (rows.length > maxRows) throw new ReportExportServiceError(tooLarge, { limit: maxRows });
      }
      // FIX-REV-C 1B-1: o arquivo leva TODAS as linhas que o relatório diz ter, ou não sai (nunca "pronto" pela metade).
      if (rows.length !== total) throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'linhas_incompletas', rows: rows.length, total });
      return { result: head, rows, companyName };
    });
  }

  private async put(key: string, rendered: RenderedExport): Promise<void> {
    try {
      await this.deps.storage.putObject({ key, body: rendered.body, contentType: rendered.contentType });
    } catch {
      throw new ReportExportServiceError('REPORT_EXPORT_STORAGE_UNAVAILABLE');
    }
  }

  private async audit(context: ExportAuditContext, event: AuditEvent, tx: Tx): Promise<void> {
    if (!context.sink) throw new AuditWriteError();
    try {
      await this.deps.backend.recordAudit(context.sink, context.request, event, tx);
    } catch (error) {
      throw error instanceof AuditWriteError ? error : new AuditWriteError(error);
    }
  }

  private newRow(scope: ReportScope, source: ResolvedSource, filters: Record<string, unknown>, format: ReportExportFormat, now: Date, id: string,
    state: Pick<ReportExportRow, 'status' | 'rowCount' | 'byteSize' | 'sha256' | 'storageKey' | 'expiresAt' | 'finishedAt'>
      & Partial<Pick<ReportExportRow, 'idempotencyKey' | 'requestFingerprint' | 'accessScope'>>): ReportExportRow {
    return {
      id, tenantId: scope.tenantId, companyId: scope.companyId, requestedBy: scope.actorId,
      sourceKind: source.definitionId === null ? 'biblioteca' : 'personalizado', reportKey: source.reportKey, definitionId: source.definitionId,
      definitionVersion: source.definitionVersion, filters, filtersHash: sha256Hex(canonicalJson(filters)), format, errorCode: null,
      idempotencyKey: state.idempotencyKey ?? null, requestFingerprint: state.requestFingerprint ?? null,
      status: state.status, rowCount: state.rowCount, byteSize: state.byteSize, sha256: state.sha256, storageKey: state.storageKey,
      expiresAt: state.expiresAt, finishedAt: state.finishedAt, accessScope: state.accessScope ?? null, attempts: 0, createdAt: now.toISOString(), updatedAt: now.toISOString(), createdBy: scope.actorId, updatedBy: null,
    };
  }

  /** Campos da fonte para a trilha: relatório, versão, formato, filtros normalizados e hash, quem pediu. Nunca linhas. */
  private sourceFields(row: ReportExportRow): Record<string, unknown> {
    return {
      reportKey: row.reportKey, definitionId: row.definitionId, definitionVersion: row.definitionVersion, format: row.format,
      filters: row.filters, filtersHash: row.filtersHash, requestedBy: row.requestedBy,
    };
  }

  private createdEvent(row: ReportExportRow, mode: 'na_hora' | 'segundo_plano'): AuditEvent {
    return {
      action: 'reports.export.created', resource: 'report_exports', recordId: row.id, scope: { tenantId: row.tenantId, companyId: row.companyId },
      summary: `Exportação ${row.format.toUpperCase()} gerada ${mode === 'na_hora' ? 'na hora' : 'em segundo plano'} (${String(row.rowCount)} linhas).`,
      after: { ...this.sourceFields(row), mode, rowCount: row.rowCount, byteSize: row.byteSize, sha256: row.sha256, expiresAt: row.expiresAt },
    };
  }
}
