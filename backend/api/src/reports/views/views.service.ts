import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { resolvePeriod } from '../../../../shared/src/report-period.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import {
  IDEMPOTENCY_KEY, ReportBuilderServiceError, assertReportsShare, assertReportsTouch, definitionCapabilities, parseRequest, reportFingerprint, reportsActionAllowed, reportsItemVisible,
} from '../builder/definitions.service.js';
import { isUuid } from '../builder/compile.js';
import { MAX_REPORT_PAGE_SIZE, ReportEngineError, parsePageRequest, resolveBaseFilters, runReport } from '../engine/index.js';

import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { Period } from '../../../../shared/src/report-period.js';
import type { CompanyScope } from '../builder/definitions.repository.js';
import type { ReportActor, ReportDefinitionsService, ReportItemCapabilities, ReportItemFacts } from '../builder/definitions.service.js';
import type { AnyLibraryReport, MetricLookup, ReportReadExecutor, ReportScope } from '../engine/index.js';
import type { ReportResult } from '../types.js';
import type { StoredView, ViewTarget, ViewsRepository } from './views.repository.js';

/*
 * F6-D1 (REQ-F6-012, REQ-F6-013, REQ-F6-036; ADR-0009 §2.6 decisão 3 e §2.7): VISÕES SALVAS — filtros e comparação de um
 * relatório da biblioteca OU de um relatório personalizado, privadas ou da empresa.
 * - Executadas SEMPRE com o acesso de QUEM ABRE: a visão leva só a configuração (o que filtrar e comparar), nunca a
 *   permissão de quem a criou. A vendedora que abre a visão do dono vê só as vendas dela.
 * - Salvar visão PRIVADA = relatórios: ver (A1); editar e arquivar: o dono da visão privada com relatórios: ver, ou as regras
 *   de "só os seus" de relatórios: editar/excluir (`reportOwnOnly`); compartilhar: só dono e administrador (R-F6-01), com
 *   prévia + `previewHash`; editar volta para "privada"; a visão de um personalizado só é compartilhada se o relatório já for
 *   da empresa.
 * - Alvo da biblioteca: o mesmo acesso da biblioteca (relatório desconhecido, sem a ação na fonte ou de módulo desligado → o
 *   mesmo 404 REPORT_NOT_FOUND; fonte restrita → 403); filtros validados pelo próprio relatório com o "hoje" da empresa.
 * - Idempotência no criar; `expectedVersion` no editar; apagar = arquivar; trilha `reports.view.*` na MESMA transação.
 * As tabelas não passam pelo caminho dos registros de workspace (aviso da TRIAGEM-W2 #19).
 */

const RESERVED_LIBRARY_KEYS: ReadonlySet<string> = new Set(['comparison', 'page', 'pageSize', 'cursor', 'companyId']);
const MAX_FILTER_BYTES = 8192;
const COMPARISONS = ['nenhuma', 'periodo_anterior', 'ano_anterior'] as const satisfies readonly ComparisonMode[];

const NAME = z.string().trim().min(1).max(120);
const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const QUERY_VALUE = z.union([z.string().max(200), z.array(z.string().max(200)).max(100)]);
const LIBRARY_FILTERS = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u), QUERY_VALUE);
const CUSTOM_FILTERS = z.strictObject({
  period: z.union([
    z.strictObject({ preset: z.enum(['hoje', 'ontem', 'ultimos_7_dias', 'ultimos_30_dias', 'mes_atual', 'mes_anterior', 'trimestre_atual', 'ano_atual', 'ano_anterior']) }),
    z.strictObject({ from: ISO_DATE, to: ISO_DATE }),
  ]).optional(),
});
const TARGET = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('biblioteca'), reportKey: z.string().regex(/^[a-z][a-z0-9_]{2,60}$/u) }),
  z.strictObject({ kind: z.literal('personalizado'), definitionId: z.string().regex(/^[0-9a-fA-F-]{36}$/u) }),
]);
const createBody = z.strictObject({
  name: NAME, target: TARGET, filters: z.record(z.string(), z.unknown()).default({}), comparison: z.enum(COMPARISONS).default('nenhuma'), idempotencyKey: IDEMPOTENCY_KEY.optional(),
});
const editBody = z.strictObject({ expectedVersion: z.number().int().min(1), name: NAME.optional(), filters: z.record(z.string(), z.unknown()).optional(), comparison: z.enum(COMPARISONS).optional() })
  .refine((body) => body.name !== undefined || body.filters !== undefined || body.comparison !== undefined, { message: 'nada a mudar' });
const shareBody = z.strictObject({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u) });

export interface ViewOutput {
  id: string;
  name: string;
  target: ViewTarget;
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  visibility: 'privada' | 'empresa';
  version: number;
  ownerId: string;
  isMine: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ViewSharePreview {
  viewId: string;
  version: number;
  name: string;
  target: ViewTarget;
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  audience: 'empresa';
  notice: string;
}

export interface ReportViewsServiceOptions<Tx> {
  repository: ViewsRepository<Tx>;
  /** As definições do construtor (abrir e executar a definição de uma visão "personalizado"). */
  definitions: Pick<ReportDefinitionsService<unknown>, 'openable' | 'openChecker' | 'run'>;
  /** A biblioteca: os relatórios (padrão da rota: `REPORTS_LIBRARY`) e o módulo ligado na empresa. */
  library: { reports: readonly AnyLibraryReport[]; moduleEnabled: (scope: CompanyScope, moduleId: string) => Promise<boolean> };
  /** Execução da visão da biblioteca pelo motor da B2. */
  run: { executor: ReportReadExecutor; statementTimeoutMs?: number; metricLookup?: MetricLookup };
  now?: () => Date;
  newId?: () => string;
}

const notFound = (): ReportBuilderServiceError => new ReportBuilderServiceError('REPORT_VIEW_NOT_FOUND');

function outputOf(view: StoredView, scope: Pick<ReportScope, 'actorId'>): ViewOutput {
  return {
    id: view.id, name: view.name, target: { ...view.target }, filters: view.filters, comparison: view.comparison, visibility: view.visibility, version: view.version,
    ownerId: view.ownerId, isMine: view.ownerId === scope.actorId, archivedAt: view.archivedAt, createdAt: view.createdAt, updatedAt: view.updatedAt,
  };
}

/** Editar/arquivar: a própria visão PRIVADA com relatórios: ver (A1); senão "só os seus" de relatórios: editar/excluir. */
type ViewOwnership = Pick<StoredView, 'ownerId' | 'visibility'>;
const ownPrivateView = (scope: Pick<ReportScope, 'actorId' | 'access'>, view: ViewOwnership): boolean =>
  view.ownerId === scope.actorId && view.visibility === 'privada' && reportsActionAllowed(scope, 'view');

function assertViewTouch(scope: ReportScope, view: StoredView, action: 'edit' | 'delete'): void {
  if (ownPrivateView(scope, view)) return;
  assertReportsTouch(scope, view.ownerId, action);
}

/** O que a pessoa pode fazer com a visão, pelas mesmas regras de `assertViewTouch` e `assertReportsShare` (JUNCAO-W6, F2B). */
export function viewCapabilities(scope: Pick<ReportScope, 'actorId' | 'access'>, view: ViewOwnership & Pick<StoredView, 'archivedAt'>, facts: ReportItemFacts): ReportItemCapabilities {
  const rules = definitionCapabilities(scope, view, facts);
  const own = facts.canWrite && view.archivedAt === null && ownPrivateView(scope, view);
  return { ...rules, edit: rules.edit || (own && rules.open), archive: rules.archive || own };
}

export class ReportViewsService<Tx> {
  private readonly repository: ViewsRepository<Tx>;
  private readonly definitions: ReportViewsServiceOptions<Tx>['definitions'];
  private readonly library: ReportViewsServiceOptions<Tx>['library'];
  private readonly runOptions: ReportViewsServiceOptions<Tx>['run'];
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(options: ReportViewsServiceOptions<Tx>) {
    this.repository = options.repository;
    this.definitions = options.definitions;
    this.library = options.library;
    this.runOptions = options.run;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
  }

  /** O relatório da biblioteca com o acesso de quem age (as mesmas respostas da rota da biblioteca). */
  private async libraryReport(scope: ReportScope, key: string): Promise<AnyLibraryReport> {
    const report = this.library.reports.find((candidate) => candidate.key === key);
    if (!report) throw new ReportEngineError('REPORT_NOT_FOUND');
    const decision = report.access(scope.actorId, scope.access);
    if (!decision.allowed) {
      if (decision.code === 'ACCESS_ACTION_DENIED') throw new ReportEngineError('REPORT_NOT_FOUND');
      throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'reports', action: 'view' }));
    }
    if (!(await this.library.moduleEnabled(scope, report.module))) throw new ReportEngineError('REPORT_NOT_FOUND');
    return report;
  }

  /**
   * A pessoa abre o relatório desta visão agora? A mesma conferência de `run`, sem executar: na biblioteca, o acesso e o módulo; no
   * personalizado, a definição ainda visível e os dados dela. Cada relatório é conferido uma vez por conferente (um por pedido).
   */
  openChecker(scope: ReportScope): (target: ViewTarget) => Promise<boolean> {
    const known = new Map<string, Promise<boolean>>();
    const opensDefinition = this.definitions.openChecker(scope);
    const opens = async (target: ViewTarget): Promise<boolean> => {
      try {
        if (target.kind === 'biblioteca') return Boolean(await this.libraryReport(scope, target.reportKey));
        return await opensDefinition((await this.definitions.openable(scope, target.definitionId)).definition);
      } catch (error) {
        const status = (error as { statusCode?: unknown })?.statusCode;
        if (status === 403 || status === 404) return false;
        throw error;
      }
    };
    return (target) => {
      const key = target.kind === 'biblioteca' ? `biblioteca:${target.reportKey}` : `personalizado:${target.definitionId}`;
      const found = known.get(key) ?? opens(target);
      known.set(key, found);
      return found;
    };
  }

  /** Valida os filtros da visão contra o alvo, com o acesso de quem age; devolve os filtros a guardar. */
  private async checkedFilters(scope: ReportScope, target: ViewTarget, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_FILTER_BYTES) throw new ReportBuilderServiceError('REPORT_REQUEST_INVALID', { path: 'filters', code: 'too_big' });
    if (target.kind === 'biblioteca') {
      const report = await this.libraryReport(scope, target.reportKey);
      const reserved = Object.keys(raw).find((key) => RESERVED_LIBRARY_KEYS.has(key));
      if (reserved !== undefined) throw new ReportBuilderServiceError('REPORT_REQUEST_INVALID', { path: `filters.${reserved.slice(0, 40)}`, code: 'reservado' });
      const filters = parseRequest(LIBRARY_FILTERS, raw);
      const { base, rest } = resolveBaseFilters(filters, scope.today, MAX_REPORT_PAGE_SIZE, { longPeriod: report.longPeriod });
      const parsed = report.filters.safeParse({ ...rest, ...base });
      if (!parsed.success) {
        throw new ReportEngineError('REPORT_QUERY_INVALID', { issues: parsed.error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code })) });
      }
      return { ...filters };
    }
    await this.definitions.openable(scope, target.definitionId);
    const filters = parseRequest(CUSTOM_FILTERS, raw);
    if (filters.period) this.customPeriod(scope, filters.period);
    return filters.period ? { period: { ...filters.period } } : {};
  }

  /** O período da visão de um personalizado, no "hoje" da empresa (preset) ou fixo; impossível → 422. */
  private customPeriod(scope: Pick<ReportScope, 'today'>, period: unknown): Period {
    const value = parseRequest(CUSTOM_FILTERS, { period }).period;
    if (!value) throw new ReportBuilderServiceError('REPORT_REQUEST_INVALID', { path: 'filters.period' });
    return 'preset' in value ? resolvePeriod({ preset: value.preset }, scope.today) : resolvePeriod({ preset: 'personalizado', from: value.from, to: value.to }, scope.today);
  }

  private async openableView(scope: ReportScope, id: string): Promise<StoredView> {
    const viewId = String(id).toLowerCase();
    if (!isUuid(viewId)) throw notFound();
    const found = await this.repository.transaction(scope, (tx) => this.repository.findView(tx, scope, viewId));
    if (!found || found.archivedAt !== null || !reportsItemVisible(scope, found)) throw notFound();
    return found;
  }

  async create(actor: ReportActor, body: unknown): Promise<{ view: ViewOutput; replayed: boolean }> {
    const request = parseRequest(createBody, body);
    const { scope } = actor;
    const target: ViewTarget = request.target.kind === 'biblioteca'
      ? { kind: 'biblioteca', reportKey: request.target.reportKey }
      : { kind: 'personalizado', definitionId: request.target.definitionId.toLowerCase() };
    if (target.kind === 'personalizado' && !isUuid(target.definitionId)) throw new ReportBuilderServiceError('REPORT_DEFINITION_NOT_FOUND');
    // Alvo e filtros conferidos ANTES da transação da escrita (leituras curtas, nenhuma aninhada).
    const filters = await this.checkedFilters(scope, target, request.filters);
    const key = request.idempotencyKey ?? null;
    const fingerprint = key === null ? null : reportFingerprint({ name: request.name, target, filters, comparison: request.comparison });
    const replay = (existing: StoredView) => {
      if (existing.requestFingerprint !== fingerprint) throw new ReportBuilderServiceError('REPORT_IDEMPOTENCY_CONFLICT');
      return { view: outputOf(existing, scope), replayed: true };
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await this.repository.transaction(scope, async (tx) => {
        if (key !== null) {
          const existing = await this.repository.findViewByKey(tx, scope, scope.actorId, key);
          if (existing) return replay(existing);
        }
        const outcome = await this.repository.createView(tx, scope, {
          id: this.newId(), ownerId: scope.actorId, name: request.name, target, filters, comparison: request.comparison,
          idempotencyKey: key, requestFingerprint: fingerprint, actorId: scope.actorId, at: this.now(),
        });
        if (outcome.kind === 'idempotency_taken') return null;
        const created = outcome.view;
        await actor.audit({
          action: 'reports.view.created', resource: 'report_saved_views', recordId: created.id,
          summary: `Visão salva "${created.name}" criada (privada).`,
          after: { name: created.name, target: created.target, comparison: created.comparison, visibility: created.visibility, version: 1 },
          scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
        }, tx);
        return { view: outputOf(created, scope), replayed: false };
      });
      if (result) return result;
    }
    throw new ReportBuilderServiceError('REPORT_IDEMPOTENCY_CONFLICT');
  }

  async list(scope: ReportScope): Promise<ViewOutput[]> {
    const views = await this.repository.transaction(scope, (tx) => this.repository.listViews(tx, scope, { actorId: scope.actorId }));
    return views.map((view) => outputOf(view, scope));
  }

  async get(scope: ReportScope, id: string): Promise<ViewOutput> {
    return outputOf(await this.openableView(scope, id), scope);
  }

  async edit(actor: ReportActor, id: string, body: unknown): Promise<{ view: ViewOutput }> {
    const request = parseRequest(editBody, body);
    const { scope } = actor;
    const current = await this.openableView(scope, id);
    assertViewTouch(scope, current, 'edit');
    if (current.version !== request.expectedVersion) throw new ReportBuilderServiceError('REPORT_CONCURRENT_UPDATE');
    const filters = request.filters === undefined ? current.filters : await this.checkedFilters(scope, current.target, request.filters);
    return this.repository.transaction(scope, async (tx) => {
      const outcome = await this.repository.changeView(tx, scope, current.id, {
        expectedVersion: request.expectedVersion, name: request.name ?? current.name, filters, comparison: request.comparison ?? current.comparison,
        visibility: 'privada', actorId: scope.actorId, at: this.now(),
      });
      if (outcome.kind === 'not_found') throw notFound();
      if (outcome.kind === 'version_conflict') throw new ReportBuilderServiceError('REPORT_CONCURRENT_UPDATE');
      const changed = outcome.view;
      await actor.audit({
        action: 'reports.view.updated', resource: 'report_saved_views', recordId: changed.id,
        summary: `Visão salva "${changed.name}" alterada (versão ${changed.version}).`,
        before: { name: current.name, filters: current.filters, comparison: current.comparison, visibility: current.visibility, version: current.version },
        after: { name: changed.name, filters: changed.filters, comparison: changed.comparison, visibility: changed.visibility, version: changed.version },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
      }, tx);
      return { view: outputOf(changed, scope) };
    });
  }

  async archive(actor: ReportActor, id: string): Promise<{ view: ViewOutput; replayed: boolean }> {
    const { scope } = actor;
    const viewId = String(id).toLowerCase();
    if (!isUuid(viewId)) throw notFound();
    return this.repository.transaction(scope, async (tx) => {
      const current = await this.repository.findView(tx, scope, viewId);
      if (!current || !reportsItemVisible(scope, current)) throw notFound();
      assertViewTouch(scope, current, 'delete');
      if (current.archivedAt !== null) return { view: outputOf(current, scope), replayed: true };
      const archived = await this.repository.archiveView(tx, scope, viewId, { actorId: scope.actorId, at: this.now() });
      if (!archived) throw notFound();
      await actor.audit({
        action: 'reports.view.archived', resource: 'report_saved_views', recordId: archived.id,
        summary: `Visão salva "${archived.name}" arquivada.`, before: { archivedAt: null }, after: { archivedAt: archived.archivedAt },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
      }, tx);
      return { view: outputOf(archived, scope), replayed: false };
    });
  }

  private previewOf(view: StoredView): { preview: ViewSharePreview; previewHash: string } {
    const preview: ViewSharePreview = {
      viewId: view.id, version: view.version, name: view.name, target: { ...view.target }, filters: view.filters, comparison: view.comparison, audience: 'empresa',
      notice: 'Compartilhar leva só a configuração (filtros e comparação): cada pessoa vê o relatório com o próprio acesso.',
    };
    const previewHash = reportFingerprint({ kind: 'report_view_share', viewId: view.id, version: view.version, name: view.name, target: view.target,
      filters: view.filters, comparison: view.comparison, audience: 'empresa' });
    return { preview, previewHash };
  }

  /** A visão de um personalizado só vai para a empresa se o relatório já for da empresa. */
  private async assertShareableTarget(scope: ReportScope, view: StoredView): Promise<void> {
    if (view.target.kind !== 'personalizado') return;
    const definition = await this.definitions.openable(scope, view.target.definitionId);
    if (definition.visibility !== 'empresa') throw new ReportBuilderServiceError('REPORT_VIEW_DEFINITION_PRIVATE');
  }

  async sharePreview(scope: ReportScope, id: string): Promise<{ preview: ViewSharePreview; previewHash: string }> {
    assertReportsShare(scope);
    const view = await this.openableView(scope, id);
    await this.assertShareableTarget(scope, view);
    return this.previewOf(view);
  }

  async share(actor: ReportActor, id: string, body: unknown): Promise<{ view: ViewOutput; replayed: boolean }> {
    const { scope } = actor;
    assertReportsShare(scope);
    const request = parseRequest(shareBody, body);
    const view = await this.openableView(scope, id);
    await this.assertShareableTarget(scope, view);
    return this.repository.transaction(scope, async (tx) => {
      const current = await this.repository.findView(tx, scope, view.id);
      if (!current || current.archivedAt !== null) throw notFound();
      if (this.previewOf(current).previewHash !== request.previewHash) throw new ReportBuilderServiceError('REPORT_PREVIEW_STALE');
      if (current.visibility === 'empresa') return { view: outputOf(current, scope), replayed: true };
      const outcome = await this.repository.shareView(tx, scope, current.id, { expectedVersion: current.version, actorId: scope.actorId, at: this.now() });
      if (outcome.kind === 'not_found') throw notFound();
      if (outcome.kind !== 'changed') throw new ReportBuilderServiceError('REPORT_PREVIEW_STALE');
      const shared = outcome.view;
      await actor.audit({
        action: 'reports.view.shared', resource: 'report_saved_views', recordId: shared.id,
        summary: `Visão salva "${shared.name}" compartilhada com a empresa.`,
        before: { visibility: current.visibility }, after: { visibility: shared.visibility, version: shared.version, previewHash: request.previewHash },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
      }, tx);
      return { view: outputOf(shared, scope), replayed: false };
    });
  }

  /** Abre a visão com o acesso de QUEM ABRE (decisão 3): a visão leva a configuração, nunca a permissão. */
  async run(scope: ReportScope, id: string, query: unknown): Promise<{ view: ViewOutput; report: ReportResult<unknown> }> {
    const view = await this.openableView(scope, id);
    const pageQuery = typeof query === 'object' && query !== null && !Array.isArray(query) ? query as Record<string, unknown> : {};
    const unknownKey = Object.keys(pageQuery).find((key) => key !== 'page' && key !== 'pageSize' && key !== 'cursor' && key !== 'companyId');
    if (unknownKey !== undefined) throw new ReportEngineError('REPORT_QUERY_INVALID', { field: unknownKey.slice(0, 64) });
    const page = parsePageRequest({ page: pageQuery.page, pageSize: pageQuery.pageSize });
    if (view.target.kind === 'biblioteca') {
      const report = await this.libraryReport(scope, view.target.reportKey);
      const result = await runReport(report, scope, { ...view.filters, comparison: view.comparison, page: String(page.page), pageSize: String(page.pageSize),
        ...(pageQuery.cursor === undefined ? {} : { cursor: pageQuery.cursor }) }, {
        executor: this.runOptions.executor, now: this.now,
        ...(this.runOptions.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: this.runOptions.statementTimeoutMs }),
        ...(this.runOptions.metricLookup ? { metricLookup: this.runOptions.metricLookup } : {}),
      });
      return { view: outputOf(view, scope), report: result };
    }
    if (pageQuery.cursor !== undefined) throw new ReportEngineError('REPORT_CURSOR_INVALID', { reason: 'relatorio_sem_cursor' });
    const period = view.filters.period === undefined ? undefined : this.customPeriod(scope, view.filters.period);
    const { report } = await this.definitions.run(scope, view.target.definitionId, { page: page.page, pageSize: page.pageSize }, {
      ...(period ? { period } : {}), comparison: view.comparison,
    });
    return { view: outputOf(view, scope), report };
  }
}
