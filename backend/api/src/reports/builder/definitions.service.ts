import { hash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { canonicalJson } from '../../purchases/purchase-fingerprint.js';
import { reportOwnOnly } from '../engine/index.js';
import { compileDefinition, isUuid } from './compile.js';
import { ReportBuilderError } from './dataset.types.js';
import { REPORT_DATASETS } from './datasets/index.js';
import { parseReportDefinition } from './definition.schema.js';
import { runDefinition } from './run-definition.js';

import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { Period } from '../../../../shared/src/report-period.js';
import type { AccessAction } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/audit-trail.service.js';
import type { ReportScope } from '../engine/index.js';
import type { ReportResult } from '../types.js';
import type { Dataset } from './dataset.types.js';
import type { DefinitionsRepository, ReportVisibility, StoredDefinition } from './definitions.repository.js';
import type { BuilderRow, RunDefinitionOptions } from './run-definition.js';

/*
 * F6-D1 (REQ-F6-010, REQ-F6-011, REQ-F6-012, REQ-F6-013, REQ-F6-036; ADR-0009 §2.6 e §2.7): definições VERSIONADAS do
 * construtor. Regras (A1, R-F6-01, decisão 3 do plano):
 * - criar exige relatórios: criar (a rota decide antes do corpo); o conjunto é decidido com o acesso de quem cria ANTES de
 *   olhar a definição (403 REPORT_DATASET_DENIED → só depois 400 REPORT_DEFINITION_INVALID); nasce PRIVADA, com a versão 1
 *   gravada junto (exportação e agendamento apontam para a versão — B1);
 * - todo POST que cria aceita `idempotencyKey` (16–128): mesma chave + mesmo corpo → `replayed`; outro corpo → 409;
 * - ABRIR (ver, executar) o que a empresa compartilhou não passa o dono para a checagem (contrato da A1): basta ser da
 *   empresa; a privada de outra pessoa é inexistente (404) para quem não edita qualquer uma;
 * - EDITAR e ARQUIVAR: "só os seus" (`reportOwnOnly` do motor): o dono do item com a ação, ou quem tem a ação sem "só os
 *   seus" (dono e administrador); senão 403 ACCESS_OWN_ONLY;
 * - COMPARTILHAR com a empresa: só dono e administrador (relatórios: editar sem "só os seus", R-F6-01), com prévia e
 *   `previewHash` (mudou depois da prévia → 409 REPORT_PREVIEW_STALE); editar o conteúdo volta para "privada";
 * - `PATCH` com `expectedVersion` velho → 409 REPORT_CONCURRENT_UPDATE; cada edição grava a versão nova; apagar = arquivar;
 * - trilha `reports.definition.created|updated|shared|archived` na MESMA transação (falhou a trilha → nada gravado);
 * - executar SEMPRE com o acesso de quem abre (o compartilhamento leva a configuração, nunca a permissão).
 * As tabelas não passam pelo caminho dos registros de workspace (aviso da TRIAGEM-W2 #19): o "só os seus" é decidido aqui.
 * Este arquivo fica em `reports/builder/` (vigiado pelo "relatório só lê"): ele não grava nada sozinho — chama a porta do
 * repositório, cuja gravação no Postgres mora em `reports/views/views.repository.ts`.
 */

export type ReportBuilderServiceErrorCode =
  | 'REPORT_DEFINITION_NOT_FOUND'
  | 'REPORT_VIEW_NOT_FOUND'
  | 'REPORT_REQUEST_INVALID'
  | 'REPORT_IDEMPOTENCY_CONFLICT'
  | 'REPORT_CONCURRENT_UPDATE'
  | 'REPORT_PREVIEW_STALE'
  | 'REPORT_NAME_TAKEN'
  | 'REPORT_VIEW_DEFINITION_PRIVATE';

const STATUS: Readonly<Record<ReportBuilderServiceErrorCode, number>> = Object.freeze({
  REPORT_DEFINITION_NOT_FOUND: 404,
  REPORT_VIEW_NOT_FOUND: 404,
  REPORT_REQUEST_INVALID: 400,
  REPORT_IDEMPOTENCY_CONFLICT: 409,
  REPORT_CONCURRENT_UPDATE: 409,
  REPORT_PREVIEW_STALE: 409,
  REPORT_NAME_TAKEN: 409,
  REPORT_VIEW_DEFINITION_PRIVATE: 409,
});

const MESSAGES: Readonly<Record<ReportBuilderServiceErrorCode, string>> = Object.freeze({
  REPORT_DEFINITION_NOT_FOUND: 'Relatório personalizado não encontrado. Volte à lista de relatórios e escolha um que você possa abrir.',
  REPORT_VIEW_NOT_FOUND: 'Visão salva não encontrada. Volte à lista de visões e escolha uma que você possa abrir.',
  REPORT_REQUEST_INVALID: 'Pedido fora do formato. Confira os campos informados e tente de novo.',
  REPORT_IDEMPOTENCY_CONFLICT: 'Esta chave de envio já foi usada com outro conteúdo. Gere uma chave nova para um pedido diferente.',
  REPORT_CONCURRENT_UPDATE: 'Outra pessoa mudou este item depois que você abriu. Recarregue a página e refaça a alteração.',
  REPORT_PREVIEW_STALE: 'O item mudou depois da prévia. Abra a prévia de novo, confira e confirme.',
  REPORT_NAME_TAKEN: 'Você já tem um relatório com este nome. Escolha outro nome.',
  REPORT_VIEW_DEFINITION_PRIVATE: 'O relatório personalizado desta visão ainda é privado. Compartilhe o relatório com a empresa antes da visão.',
});

/** Erro das definições e visões: `{ code, message }` em português com a próxima ação; `details` sem o texto do usuário. */
export class ReportBuilderServiceError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ReportBuilderServiceErrorCode, readonly details: Record<string, unknown> = {}) {
    super(MESSAGES[code]);
    this.name = 'ReportBuilderServiceError';
    this.statusCode = STATUS[code];
  }
}

/** Quem age e a trilha da mesma transação (o `tx` é o do repositório; a rota decide se é Postgres). */
export interface ReportActor {
  scope: ReportScope;
  audit: (event: AuditEvent, tx: unknown) => Promise<void>;
}

/* ------------------------------------------------------------------------------------------------
 * Acesso (relatórios) — compartilhado com as visões
 * ---------------------------------------------------------------------------------------------- */

const SHARE_MESSAGE = 'Só o dono e o administrador compartilham com a empresa. Peça a um deles para compartilhar.';

/** A pessoa tem a ação em relatórios (sem olhar dono). */
export function reportsActionAllowed(scope: Pick<ReportScope, 'actorId' | 'access'>, action: AccessAction): boolean {
  return decideAccess(scope.actorId, scope.access, { resource: 'reports', action }).allowed;
}

/** A pessoa age sobre o item de QUALQUER dono: dono da empresa, ou a ação sem "só os seus" (`reportOwnOnly` do motor). */
export function reportsActsOnAnyOwner(scope: Pick<ReportScope, 'actorId' | 'access'>, action: AccessAction): boolean {
  if (scope.access?.isOwner === true) return true;
  return reportsActionAllowed(scope, action) && !reportOwnOnly(scope.access, 'reports', action);
}

/** "Só os seus" para editar e arquivar: o próprio item com a ação, ou qualquer item sem "só os seus". */
export function reportsTouchAllowed(scope: Pick<ReportScope, 'actorId' | 'access'>, ownerId: string, action: AccessAction): boolean {
  return (ownerId === scope.actorId && reportsActionAllowed(scope, action)) || reportsActsOnAnyOwner(scope, action);
}

export function assertReportsTouch(scope: Pick<ReportScope, 'actorId' | 'access'>, ownerId: string, action: AccessAction): void {
  if (reportsTouchAllowed(scope, ownerId, action)) return;
  const code = reportsActionAllowed(scope, action) ? 'ACCESS_OWN_ONLY' : 'ACCESS_ACTION_DENIED';
  throw new AccessDeniedError(code, accessDeniedMessage(code, { resource: 'reports', action }));
}

/** R-F6-01: compartilhar com a empresa = relatórios: editar SEM "só os seus" (dono e administrador). */
export function assertReportsShare(scope: Pick<ReportScope, 'actorId' | 'access'>): void {
  if (reportsActsOnAnyOwner(scope, 'edit')) return;
  if (reportsActionAllowed(scope, 'edit')) throw new AccessDeniedError('ACCESS_OWN_ONLY', SHARE_MESSAGE);
  throw new AccessDeniedError('ACCESS_ACTION_DENIED', SHARE_MESSAGE);
}

/**
 * O que a pessoa pode fazer, dito PELO SERVIDOR com as mesmas regras das rotas (JUNCAO-W6, F2B): a tela só mostra o botão que vier `true`.
 * `canWrite` é o RBAC de gravação da empresa, que toda rota de escrita exige antes do perfil. As rotas conferem tudo de novo.
 */
export interface ReportItemCapabilities { open: boolean; edit: boolean; archive: boolean; share: boolean }
export interface ReportListCapabilities { create: boolean; saveView: boolean }
/** `canWrite`: o papel grava na empresa. `opens`: a pessoa abre os dados do item (`openChecker`), a mesma conferência de executar e exportar. */
export interface ReportItemFacts { canWrite: boolean; opens: boolean }

/**
 * F6-FIX-EXPORTA (J2-D25): sem acesso aos dados, a tela não oferece abrir, editar nem compartilhar; arquivar continua, porque o autor precisa
 * poder tirar da lista o que é dele. É só o que se OFERECE: as respostas das rotas não mudam.
 */
export function definitionCapabilities(scope: Pick<ReportScope, 'actorId' | 'access'>, item: { ownerId: string; archivedAt: string | null }, facts: ReportItemFacts): ReportItemCapabilities {
  const open = facts.opens && item.archivedAt === null;
  const active = facts.canWrite && item.archivedAt === null;
  return {
    open,
    edit: open && active && reportsTouchAllowed(scope, item.ownerId, 'edit'),
    archive: active && reportsTouchAllowed(scope, item.ownerId, 'delete'),
    share: open && active && reportsActsOnAnyOwner(scope, 'edit'),
  };
}

/** Por que a lista não oferece "criar" a quem poderia criar: nenhuma fonte de dados ao alcance da pessoa (J2-D26). */
export type ReportCreateBlocked = 'sem_fonte';

/** "Criar" exige ao menos uma fonte; o motivo só sai para quem criaria se tivesse uma. */
export async function reportListCapabilities(scope: Pick<ReportScope, 'actorId' | 'access'>, canWrite: boolean, hasSource: () => Promise<boolean>): Promise<{ capabilities: ReportListCapabilities; createBlocked?: ReportCreateBlocked }> {
  const mayCreate = canWrite && reportsActionAllowed(scope, 'create');
  const create = mayCreate && await hasSource();
  return { capabilities: { create, saveView: canWrite && reportsActionAllowed(scope, 'view') }, ...(mayCreate && !create ? { createBlocked: 'sem_fonte' as const } : {}) };
}

/** Item que a pessoa pode ABRIR: o próprio, o da empresa, ou qualquer um para quem edita qualquer um. Sem passar o dono. */
export function reportsItemVisible(scope: Pick<ReportScope, 'actorId' | 'access'>, item: { ownerId: string; visibility: ReportVisibility }): boolean {
  return item.ownerId === scope.actorId || item.visibility === 'empresa' || reportsActsOnAnyOwner(scope, 'edit');
}

/* ------------------------------------------------------------------------------------------------
 * Corpo dos pedidos (zod estrito; erro sem ecoar o texto)
 * ---------------------------------------------------------------------------------------------- */

export const IDEMPOTENCY_KEY = z.string().trim().min(16).max(128);
const NAME = z.string().trim().min(1).max(120);
const DESCRIPTION = z.string().trim().max(2000).nullable();
const DEFINITION_OBJECT = z.record(z.string(), z.unknown());
const PREVIEW_HASH = z.string().regex(/^[0-9a-f]{64}$/u);

const createBody = z.strictObject({ name: NAME, description: DESCRIPTION.optional(), definition: DEFINITION_OBJECT, idempotencyKey: IDEMPOTENCY_KEY.optional() });
const editBody = z.strictObject({ expectedVersion: z.number().int().min(1), name: NAME.optional(), description: DESCRIPTION.optional(), definition: DEFINITION_OBJECT.optional() })
  .refine((body) => body.name !== undefined || body.description !== undefined || body.definition !== undefined, { message: 'nada a mudar' });
const shareBody = z.strictObject({ previewHash: PREVIEW_HASH });
const previewBody = z.strictObject({ definition: DEFINITION_OBJECT, page: z.union([z.number(), z.string()]).optional(), pageSize: z.union([z.number(), z.string()]).optional() });

/** FIX-REV-C 1B-4: o caminho do primeiro texto que o Postgres não grava (caractere nulo ou metade de par UTF-16), ou null. */
export function unstorableTextPath(raw: unknown): string[] | null {
  const unstorable = /\0|\p{Surrogate}/u;
  const pending: Array<{ value: unknown; path: string[] }> = [{ value: raw, path: [] }];
  while (pending.length > 0) {
    const { value, path } = pending.pop()!;
    if (typeof value === 'string' && unstorable.test(value)) return path;
    if (typeof value !== 'object' || value === null) continue;
    for (const [key, item] of Object.entries(value)) {
      if (unstorable.test(key)) return path;
      pending.push({ value: item, path: [...path, key] });
    }
  }
  return null;
}

/** Valida o corpo: inválido → 400 REPORT_REQUEST_INVALID só com caminho e código (nunca o valor). */
export function parseRequest<T>(schema: z.ZodType<T>, raw: unknown): T {
  const bad = unstorableTextPath(raw);
  if (bad !== null) throw new ReportBuilderServiceError('REPORT_REQUEST_INVALID', { issues: [{ path: bad.join('.').slice(0, 80), code: 'invalid_text' }] });
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.map(String).join('.').slice(0, 80), code: issue.code }));
  throw new ReportBuilderServiceError('REPORT_REQUEST_INVALID', { issues });
}

/** Impressão SHA-256 (hex) do JSON canônico: idempotência ("mesmo corpo") e `previewHash` da confirmação vinculada. */
export function reportFingerprint(value: unknown): string {
  return hash('sha256', canonicalJson(value), 'hex');
}

/* ------------------------------------------------------------------------------------------------
 * Saída
 * ---------------------------------------------------------------------------------------------- */

export interface DefinitionView {
  id: string;
  name: string;
  description: string | null;
  dataset: string;
  definition: Record<string, unknown>;
  version: number;
  visibility: ReportVisibility;
  ownerId: string;
  isMine: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DatasetSummary {
  key: string;
  label: string;
  module: string;
  periodBasis: string;
  periodGrain: 'dia' | 'mes';
  dimensions: Array<{ key: string; label: string; kind: string }>;
  measures: Array<{ key: string; label: string; kind: string; metricKey: string }>;
  filters: Array<{ key: string; label: string; kind: string; valueType: string; allowedValues?: string[] }>;
  limitations: string[];
}

/** A prévia do compartilhamento (o que vai, para quem). */
export interface DefinitionSharePreview {
  definitionId: string;
  version: number;
  name: string;
  description: string | null;
  dataset: string;
  datasetLabel: string;
  dimensions: string[];
  measures: string[];
  filters: string[];
  period: unknown;
  comparison: ComparisonMode;
  audience: 'empresa';
  notice: string;
}

function viewOf(definition: StoredDefinition, scope: Pick<ReportScope, 'actorId'>): DefinitionView {
  return {
    id: definition.id, name: definition.name, description: definition.description, dataset: definition.datasetKey, definition: definition.definition,
    version: definition.version, visibility: definition.visibility, ownerId: definition.ownerId, isMine: definition.ownerId === scope.actorId,
    archivedAt: definition.archivedAt, createdAt: definition.createdAt, updatedAt: definition.updatedAt,
  };
}

function summaryOf(dataset: Dataset): DatasetSummary {
  return {
    key: dataset.key, label: dataset.label, module: dataset.module, periodBasis: dataset.periodBasis, periodGrain: dataset.periodGrain,
    dimensions: dataset.dimensions.map((dimension) => ({ key: dimension.key, label: dimension.label, kind: dimension.kind })),
    measures: dataset.measures.map((measure) => ({ key: measure.key, label: measure.label, kind: measure.kind, metricKey: measure.metricKey })),
    filters: dataset.filters.map((filter) => ({ key: filter.key, label: filter.label, kind: filter.kind, valueType: filter.valueType,
      ...(filter.allowedValues ? { allowedValues: [...filter.allowedValues] } : {}) })),
    limitations: [...dataset.limitations],
  };
}

const notFound = (): ReportBuilderServiceError => new ReportBuilderServiceError('REPORT_DEFINITION_NOT_FOUND');

export interface ReportDefinitionsServiceOptions<Tx> {
  repository: DefinitionsRepository<Tx>;
  /** Conjuntos do construtor (padrão: `REPORT_DATASETS`, arquivo de junção da B3). */
  datasets?: readonly Dataset[];
  now?: () => Date;
  newId?: () => string;
  /** Execução (motor da B2). Sem ela, executar e pré-visualizar recusam (erro de programação). */
  run?: RunDefinitionOptions;
  /**
   * O módulo do conjunto está ligado na empresa? (a rota passa o `workspaceModuleAccess`). Desligado → 403
   * REPORT_DATASET_DENIED. Roda SEMPRE antes de abrir a transação (nunca uma segunda conexão com a transação aberta).
   */
  datasetEnabled?: (scope: ReportScope, dataset: Dataset) => Promise<boolean>;
}

export class ReportDefinitionsService<Tx> {
  private readonly repository: DefinitionsRepository<Tx>;
  private readonly datasets: readonly Dataset[];
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly runOptions: RunDefinitionOptions | undefined;
  private readonly datasetEnabled: ReportDefinitionsServiceOptions<Tx>['datasetEnabled'];

  constructor(options: ReportDefinitionsServiceOptions<Tx>) {
    this.repository = options.repository;
    this.datasets = options.datasets ?? REPORT_DATASETS;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.runOptions = options.run;
    this.datasetEnabled = options.datasetEnabled;
  }

  /** Módulo do conjunto desligado → 403 REPORT_DATASET_DENIED (antes de qualquer transação). */
  private async assertDatasetEnabled(scope: ReportScope, dataset: Dataset): Promise<void> {
    if (this.datasetEnabled && !(await this.datasetEnabled(scope, dataset))) {
      throw new ReportBuilderError('REPORT_DATASET_DENIED', { dataset: dataset.key, reason: 'modulo_desligado' });
    }
  }

  /** Os conjuntos cujo acesso a pessoa tem (o módulo ligado é conferido em `availableDatasets`). Nada de SQL na resposta. */
  datasetsFor(scope: ReportScope): DatasetSummary[] {
    return this.datasets.filter((dataset) => dataset.access(scope.actorId, scope.access).allowed).map(summaryOf);
  }

  /** Os conjuntos que a pessoa pode usar agora: com acesso e com o módulo ligado na empresa. */
  async availableDatasets(scope: ReportScope): Promise<DatasetSummary[]> {
    const available: DatasetSummary[] = [];
    for (const summary of this.datasetsFor(scope)) {
      const dataset = this.datasets.find((candidate) => candidate.key === summary.key);
      if (dataset && (!this.datasetEnabled || await this.datasetEnabled(scope, dataset))) available.push(summary);
    }
    return available;
  }

  /**
   * A pessoa abre os dados desta definição agora? Pergunta à MESMA conferência de executar (`compileDefinition`: conjunto, medida restrita,
   * filtro fora do escopo) e ao módulo, sem consultar o relatório. Só recusa de ACESSO é "não"; período ou outro problema da definição continua
   * abrindo, e a rota explica. O módulo de cada conjunto é lido uma vez por conferente (um por pedido).
   */
  openChecker(scope: ReportScope): (definition: Record<string, unknown>) => Promise<boolean> {
    const enabled = new Map<string, Promise<boolean>>();
    return async (definition) => {
      const dataset = this.datasets.find((candidate) => candidate.key === definition.dataset);
      if (!dataset) return false;
      try {
        compileDefinition(dataset, definition, scope);
      } catch (error) {
        const status = (error as { statusCode?: unknown })?.statusCode;
        if (status === 403) return false;
        if (typeof status !== 'number' || status >= 500) throw error;
      }
      if (!this.datasetEnabled) return true;
      const known = enabled.get(dataset.key) ?? this.datasetEnabled(scope, dataset);
      enabled.set(dataset.key, known);
      return known;
    };
  }

  /** O conjunto declarado na definição (chave da lista fechada; desconhecido → 400 REPORT_DEFINITION_INVALID). */
  datasetFor(definition: unknown): Dataset {
    const key = typeof definition === 'object' && definition !== null ? (definition as { dataset?: unknown }).dataset : undefined;
    const dataset = typeof key === 'string' ? this.datasets.find((candidate) => candidate.key === key) : undefined;
    if (!dataset) throw new ReportBuilderError('REPORT_DEFINITION_INVALID', { path: 'dataset' });
    return dataset;
  }

  /** Valida com o acesso de quem age (403 → 400 → 422) e devolve a definição NORMALIZADA. */
  private normalized(scope: ReportScope, definition: unknown): { dataset: Dataset; definition: Record<string, unknown> } {
    const dataset = this.datasetFor(definition);
    compileDefinition(dataset, definition, scope);
    const normalized: Record<string, unknown> = parseReportDefinition(definition);
    return { dataset, definition: normalized };
  }

  private executor(): RunDefinitionOptions {
    if (!this.runOptions) throw new Error('REPORT_BUILDER_EXECUTOR_NOT_CONFIGURED');
    return this.runOptions;
  }

  /** Executa sem salvar (relatórios: ver + acesso do conjunto). */
  async preview(scope: ReportScope, body: unknown): Promise<ReportResult<BuilderRow>> {
    const request = parseRequest(previewBody, body);
    const dataset = this.datasetFor(request.definition);
    await this.assertDatasetEnabled(scope, dataset);
    return runDefinition({
      dataset, definition: request.definition, scope, query: { ...(request.page === undefined ? {} : { page: request.page }), ...(request.pageSize === undefined ? {} : { pageSize: request.pageSize }) },
      title: 'Prévia do relatório personalizado',
    }, this.executor());
  }

  async create(actor: ReportActor, body: unknown): Promise<{ definition: DefinitionView; replayed: boolean }> {
    const request = parseRequest(createBody, body);
    const { scope } = actor;
    const { dataset, definition } = this.normalized(scope, request.definition);
    await this.assertDatasetEnabled(scope, dataset);
    const description = request.description ?? null;
    const key = request.idempotencyKey ?? null;
    const fingerprint = key === null ? null : reportFingerprint({ name: request.name, description, definition });
    const replay = (existing: StoredDefinition) => {
      if (existing.requestFingerprint !== fingerprint) throw new ReportBuilderServiceError('REPORT_IDEMPOTENCY_CONFLICT');
      return { definition: viewOf(existing, scope), replayed: true };
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await this.repository.transaction(scope, async (tx) => {
        if (key !== null) {
          const existing = await this.repository.findDefinitionByKey(tx, scope, scope.actorId, key);
          if (existing) return replay(existing);
        }
        const outcome = await this.repository.createDefinition(tx, scope, {
          id: this.newId(), ownerId: scope.actorId, name: request.name, description, datasetKey: dataset.key, definition,
          idempotencyKey: key, requestFingerprint: fingerprint, actorId: scope.actorId, at: this.now(),
        });
        if (outcome.kind === 'idempotency_taken') return null; // corrida com a mesma chave: relê numa transação nova
        if (outcome.kind === 'name_taken') throw new ReportBuilderServiceError('REPORT_NAME_TAKEN');
        const created = outcome.definition;
        await actor.audit({
          action: 'reports.definition.created', resource: 'report_definitions', recordId: created.id,
          summary: `Relatório personalizado "${created.name}" criado (versão 1, privado).`,
          after: { name: created.name, dataset: created.datasetKey, version: 1, visibility: created.visibility },
          scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
        }, tx);
        return { definition: viewOf(created, scope), replayed: false };
      });
      if (result) return result;
    }
    throw new ReportBuilderServiceError('REPORT_IDEMPOTENCY_CONFLICT');
  }

  async list(scope: ReportScope): Promise<DefinitionView[]> {
    const items = await this.repository.transaction(scope, (tx) => this.repository.listDefinitions(tx, scope, { actorId: scope.actorId, includeOthersPrivate: false }));
    return items.map((item) => viewOf(item, scope));
  }

  /** A definição que a pessoa pode ABRIR (não arquivada; própria, da empresa ou de quem edita qualquer uma). */
  async openable(scope: ReportScope, id: string): Promise<StoredDefinition> {
    if (!isUuid(String(id).toLowerCase())) throw notFound();
    const found = await this.repository.transaction(scope, (tx) => this.repository.findDefinition(tx, scope, String(id).toLowerCase()));
    if (!found || found.archivedAt !== null || !reportsItemVisible(scope, found)) throw notFound();
    return found;
  }

  async get(scope: ReportScope, id: string): Promise<DefinitionView> {
    return viewOf(await this.openable(scope, id), scope);
  }

  async edit(actor: ReportActor, id: string, body: unknown): Promise<{ definition: DefinitionView }> {
    const request = parseRequest(editBody, body);
    const { scope } = actor;
    const definitionId = String(id).toLowerCase();
    if (!isUuid(definitionId)) throw notFound();
    if (request.definition !== undefined) await this.assertDatasetEnabled(scope, this.datasetFor(request.definition));
    return this.repository.transaction(scope, async (tx) => {
      const current = await this.repository.findDefinition(tx, scope, definitionId);
      if (!current || current.archivedAt !== null || !reportsItemVisible(scope, current)) throw notFound();
      assertReportsTouch(scope, current.ownerId, 'edit');
      if (current.version !== request.expectedVersion) throw new ReportBuilderServiceError('REPORT_CONCURRENT_UPDATE');
      const content = request.definition === undefined
        ? { dataset: this.datasetFor(current.definition), definition: current.definition }
        : this.normalized(scope, request.definition);
      const outcome = await this.repository.changeDefinition(tx, scope, definitionId, {
        expectedVersion: request.expectedVersion, name: request.name ?? current.name,
        description: request.description === undefined ? current.description : request.description,
        datasetKey: content.dataset.key, definition: content.definition, visibility: 'privada', actorId: scope.actorId, at: this.now(),
      });
      if (outcome.kind === 'not_found') throw notFound();
      if (outcome.kind === 'version_conflict') throw new ReportBuilderServiceError('REPORT_CONCURRENT_UPDATE');
      if (outcome.kind === 'name_taken') throw new ReportBuilderServiceError('REPORT_NAME_TAKEN');
      const changed = outcome.definition;
      await actor.audit({
        action: 'reports.definition.updated', resource: 'report_definitions', recordId: changed.id,
        summary: `Relatório personalizado "${changed.name}" alterado (versão ${changed.version}).`,
        before: { name: current.name, description: current.description, dataset: current.datasetKey, version: current.version, visibility: current.visibility },
        after: { name: changed.name, description: changed.description, dataset: changed.datasetKey, version: changed.version, visibility: changed.visibility },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
      }, tx);
      return { definition: viewOf(changed, scope) };
    });
  }

  async archive(actor: ReportActor, id: string): Promise<{ definition: DefinitionView; replayed: boolean }> {
    const { scope } = actor;
    const definitionId = String(id).toLowerCase();
    if (!isUuid(definitionId)) throw notFound();
    return this.repository.transaction(scope, async (tx) => {
      const current = await this.repository.findDefinition(tx, scope, definitionId);
      if (!current || !reportsItemVisible(scope, current)) throw notFound();
      assertReportsTouch(scope, current.ownerId, 'delete');
      if (current.archivedAt !== null) return { definition: viewOf(current, scope), replayed: true };
      const archived = await this.repository.archiveDefinition(tx, scope, definitionId, { actorId: scope.actorId, at: this.now() });
      if (!archived) throw notFound();
      await actor.audit({
        action: 'reports.definition.archived', resource: 'report_definitions', recordId: archived.id,
        summary: `Relatório personalizado "${archived.name}" arquivado.`,
        before: { archivedAt: null }, after: { archivedAt: archived.archivedAt, version: archived.version },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
      }, tx);
      return { definition: viewOf(archived, scope), replayed: false };
    });
  }

  /** O que vai para a empresa (a configuração, nunca a permissão) e o hash que a confirmação tem de trazer. */
  private previewOf(definition: StoredDefinition): { preview: DefinitionSharePreview; previewHash: string } {
    const dataset = this.datasetFor(definition.definition);
    const parsed = parseReportDefinition(definition.definition);
    const labelOf = (list: ReadonlyArray<{ key: string; label: string }>, key: string) => list.find((item) => item.key === key)?.label ?? key;
    const preview = {
      definitionId: definition.id, version: definition.version, name: definition.name, description: definition.description,
      dataset: dataset.key, datasetLabel: dataset.label,
      dimensions: parsed.dimensions.map((key) => labelOf(dataset.dimensions, key)),
      measures: parsed.measures.map((key) => labelOf(dataset.measures, key)),
      filters: parsed.filters.map((filter) => labelOf(dataset.filters, filter.key)),
      period: parsed.period, comparison: parsed.comparison, audience: 'empresa' as const,
      notice: 'Compartilhar leva só a configuração: cada pessoa vê o relatório com o próprio acesso.',
    };
    const previewHash = reportFingerprint({
      kind: 'report_definition_share', definitionId: definition.id, version: definition.version, name: definition.name, description: definition.description,
      datasetKey: definition.datasetKey, definition: definition.definition, audience: 'empresa',
    });
    return { preview, previewHash };
  }

  async sharePreview(scope: ReportScope, id: string): Promise<{ preview: DefinitionSharePreview; previewHash: string }> {
    assertReportsShare(scope);
    return this.previewOf(await this.openable(scope, id));
  }

  async share(actor: ReportActor, id: string, body: unknown): Promise<{ definition: DefinitionView; replayed: boolean }> {
    const { scope } = actor;
    assertReportsShare(scope);
    const request = parseRequest(shareBody, body);
    const definitionId = String(id).toLowerCase();
    if (!isUuid(definitionId)) throw notFound();
    return this.repository.transaction(scope, async (tx) => {
      const current = await this.repository.findDefinition(tx, scope, definitionId);
      if (!current || current.archivedAt !== null || !reportsItemVisible(scope, current)) throw notFound();
      if (this.previewOf(current).previewHash !== request.previewHash) throw new ReportBuilderServiceError('REPORT_PREVIEW_STALE');
      if (current.visibility === 'empresa') return { definition: viewOf(current, scope), replayed: true };
      const outcome = await this.repository.shareDefinition(tx, scope, definitionId, { expectedVersion: current.version, actorId: scope.actorId, at: this.now() });
      if (outcome.kind === 'not_found') throw notFound();
      if (outcome.kind !== 'changed') throw new ReportBuilderServiceError('REPORT_PREVIEW_STALE');
      const shared = outcome.definition;
      await actor.audit({
        action: 'reports.definition.shared', resource: 'report_definitions', recordId: shared.id,
        summary: `Relatório personalizado "${shared.name}" compartilhado com a empresa (versão ${shared.version}).`,
        before: { visibility: current.visibility }, after: { visibility: shared.visibility, version: shared.version, previewHash: request.previewHash },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: scope.actorId,
      }, tx);
      return { definition: viewOf(shared, scope), replayed: false };
    });
  }

  /** Executa a definição guardada com o acesso de QUEM ABRE; a visão pode trocar o período e a comparação. */
  async run(scope: ReportScope, id: string, query: unknown, overrides?: { period?: Period; comparison?: ComparisonMode }): Promise<{ definition: DefinitionView; report: ReportResult<BuilderRow> }> {
    const definition = await this.openable(scope, id);
    const dataset = this.datasetFor(definition.definition);
    await this.assertDatasetEnabled(scope, dataset);
    const report = await runDefinition({
      dataset, definition: definition.definition, scope, query, title: definition.name, ...(overrides ? { overrides } : {}),
    }, this.executor());
    return { definition: viewOf(definition, scope), report };
  }
}
