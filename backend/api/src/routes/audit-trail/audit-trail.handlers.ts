import { Readable } from 'node:stream';

import {
  AUDIT_CSV_BOM,
  AUDIT_CSV_HEADER,
  AUDIT_CSV_LINE_END,
  AUDIT_EXPORT_PAGE_SIZE,
  auditChangesForCatalogCost,
  auditChangesForCost,
  auditCsvLine,
  encodeAuditCursor,
  parseAuditExportQuery,
  parseAuditListQuery,
  redactAnonymizedAuditEvent,
  restrictedAuditSummary,
} from '../../audit-trail/index.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication } from '../../security/index.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  AnonymizedSubjectResolver,
  AuditSink,
  AuditTrailCursor,
  AuditTrailEvent,
  AuditTrailFilters,
  AuditTrailListedEvent,
  AuditTrailQueryRepository,
  AuditTrailRepository,
  AuditTrailScope,
  AuditViewAccess,
} from '../../audit-trail/index.js';

/**
 * F1-D2: `GET /api/audit` e `GET /api/audit/export.csv`. Os dois exigem `audit.view`; o escopo
 * (inquilino e empresa) é sempre o da sessão. A exportação grava `audit.export` ANTES de mandar
 * qualquer linha: se a auditoria da própria exportação falhar, nada sai (falha fechada).
 */
export type AuditTrailRouteDependencies = {
  auditTrail: AuditSink;
  queryRepository: AuditTrailQueryRepository;
  access: AuditViewAccess;
  now: () => Date;
  /** F1-D3: histórico de um registro (`listByRecord`). */
  recordRepository: Pick<AuditTrailRepository, 'listByRecord'>;
  /**
   * F1-D3: decide se a pessoa pode VER o registro (o perfil dela naquele registro) e devolve o
   * escopo da sessão. Nega com 403/404.
   */
  authorizeRecord: (request: FastifyRequest, resource: string, recordId: string) => Promise<AuditTrailScope & { resource: string; id: string }>;
  /** F1-D3: nome de exibição de quem agiu (só o nome; null quando não há ou é o sistema). */
  actorNames: AuditActorNameResolver;
  /**
   * F2-FIX8 (LGPD): eventos ligados a pessoa anonimizada (H3). Eles saem com o resumo genérico e os
   * valores pessoais de `changes` como "[anonimizado LGPD]" em TODA leitura (lista, histórico, CSV).
   */
  anonymizedSubjects: AnonymizedSubjectResolver;
};

/** Nome de cada ator pedido (`null` quando não há nome para mostrar). */
export type AuditActorNameResolver = (actorIds: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

/**
 * F1-D3: nome a partir do usuário (perfil → nome de exibição). Nunca o e-mail nem outro dado.
 * Erro ao ler um usuário vira "sem nome" (a trilha continua legível).
 */
export function userDisplayNameResolver(
  users: { getUserById(userId: string): Promise<{ profile?: { displayName?: string | null } | null } | undefined> } | undefined,
): AuditActorNameResolver {
  return async (actorIds) => {
    const names = new Map<string, string | null>();
    await Promise.all([...new Set(actorIds)].map(async (actorId) => {
      if (!users || !actorId || actorId === 'system') {
        names.set(actorId, null);
        return;
      }
      try {
        const name = (await users.getUserById(actorId))?.profile?.displayName?.trim();
        names.set(actorId, name ? name.slice(0, 120) : null);
      } catch {
        names.set(actorId, null);
      }
    }));
    return names;
  };
}

export class AuditAccessDeniedError extends Error {
  readonly statusCode = 403;
  readonly code = 'ACCESS_ACTION_DENIED';

  constructor() {
    super('Seu perfil não permite ver a auditoria desta empresa. Peça acesso ao dono ou a um administrador.');
    this.name = 'AuditAccessDeniedError';
  }
}

export type AuditTrailItem = {
  id: string;
  occurredAt: string;
  actorId: string;
  /** F1-D3: nome de exibição de quem agiu, ou null. */
  actorName: string | null;
  actorKind: string;
  action: string;
  resource: string;
  recordId: string | null;
  summary: string;
  changes: Record<string, [unknown, unknown]> | null;
  /**
   * F1-FIX5: true quando o perfil não vê a área do evento: `summary` vira genérico ("Registro de
   * Vendas alterado"), `changes` e `recordId` saem null. Quem, quando, ação e área continuam.
   */
  restricted: boolean;
  requestId: string | null;
  ipHash: string | null;
};

export async function handleListAuditTrail(request: FastifyRequest, dependencies: AuditTrailRouteDependencies) {
  const scope = await authorizeAuditView(request, dependencies);
  const query = parseAuditListQuery(request.query);
  // F1-FIX5: conteúdo só das áreas que o perfil vê inteiras.
  const canSeeContent = await dependencies.access.contentVisibility(request);
  // Junção O3 (R-F5-08): custo do estoque na trilha só para quem pode ver custo.
  const canSeeCost = await dependencies.access.costVisibility(request);
  // F5-J2D (I2): custo cadastrado do catálogo só para quem pode ver esse custo.
  const canSeeCatalogCost = await dependencies.access.catalogCostVisibility(request);
  // Um a mais que o limite: diz se há próxima página sem uma consulta extra.
  const page = await dependencies.queryRepository.list(scope, query.filters, query.after, query.limit + 1);
  const listed = page.slice(0, query.limit);
  const nextCursor = page.length > query.limit ? encodeAuditCursor(listed.at(-1)!.cursor) : null;
  const items = await withoutAnonymizedSubjects(scope, listed, dependencies);
  const names = await dependencies.actorNames(items.map((item) => item.actorId));
  return successResponse({
    items: items.map((item) => {
      const full = toItem(item, item.cursor.occurredAt, names.get(item.actorId) ?? null);
      return canSeeContent(item.resource)
        ? { ...full, changes: auditChangesForCatalogCost(full.resource, auditChangesForCost(full.resource, full.changes, canSeeCost), canSeeCatalogCost) }
        : restrictItem(full);
    }),
    nextCursor,
  }, request.id);
}

/**
 * F1-D3: `GET /api/audit/records/:resource/:recordId`. Histórico de UM registro para quem pode
 * VER o registro (não exige `audit.view`). Até 100 eventos, mais novos primeiro.
 */
export async function handleRecordHistory(request: FastifyRequest, dependencies: AuditTrailRouteDependencies) {
  const params = (request.params ?? {}) as { resource?: unknown; recordId?: unknown };
  const target = await dependencies.authorizeRecord(
    request,
    typeof params.resource === 'string' ? params.resource : '',
    typeof params.recordId === 'string' ? params.recordId : '',
  );
  const scope = { tenantId: target.tenantId, companyId: target.companyId };
  const events = await withoutAnonymizedSubjects(scope, await dependencies.recordRepository.listByRecord(
    scope,
    target.resource,
    target.id,
    AUDIT_RECORD_HISTORY_LIMIT,
  ), dependencies);
  const names = await dependencies.actorNames(events.map((event) => event.actorId));
  // Junção O3 (R-F5-08): no histórico de um registro do estoque, custo só para quem pode ver custo.
  const canSeeCost = await dependencies.access.costVisibility(request);
  // F5-J2D (I2, R-F5-08): no histórico do item do catálogo, o custo cadastrado só para quem pode ver esse custo.
  const canSeeCatalogCost = await dependencies.access.catalogCostVisibility(request);
  return successResponse({
    items: events.map((event) => {
      const item = toItem(event, event.occurredAt.toISOString(), names.get(event.actorId) ?? null);
      return { ...item, changes: auditChangesForCatalogCost(item.resource, auditChangesForCost(item.resource, item.changes, canSeeCost), canSeeCatalogCost) };
    }),
  }, request.id);
}

export const AUDIT_RECORD_HISTORY_LIMIT = 100;

export async function handleExportAuditTrail(
  request: FastifyRequest,
  reply: FastifyReply,
  dependencies: AuditTrailRouteDependencies,
) {
  const scope = await authorizeAuditView(request, dependencies);
  const { filters } = parseAuditExportQuery(request.query, dependencies.now());
  const lastDay = new Date(filters.to.getTime() - 1);

  reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="auditoria-${brasiliaIsoDate(filters.from)}-a-${brasiliaIsoDate(lastDay)}.csv"`)
    .header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff');

  // HEAD (gerado pelo Fastify para todo GET) só confere permissão e filtros: não exporta nem audita.
  if (request.method === 'HEAD') return reply.send('');

  await dependencies.auditTrail.record(request, {
    action: 'audit.export',
    resource: 'audit',
    summary: `Exportou a auditoria de ${brasiliaDisplayDate(filters.from)} a ${brasiliaDisplayDate(lastDay)}`,
    after: { filtros: describeFilters(filters) },
  });

  const canSeeContent = await dependencies.access.contentVisibility(request);
  return reply.send(Readable.from(csvChunks(scope, filters, dependencies, canSeeContent)));
}

/**
 * F2-FIX8: troca os eventos ligados a pessoa anonimizada pela versão redigida (a linha no banco não
 * muda). Erro ao resolver propaga: nada sai em vez de sair com o dado pessoal.
 */
async function withoutAnonymizedSubjects<T extends AuditTrailEvent>(
  scope: AuditTrailScope,
  events: readonly T[],
  dependencies: Pick<AuditTrailRouteDependencies, 'anonymizedSubjects'>,
): Promise<T[]> {
  if (events.length === 0) return [];
  const anonymized = await dependencies.anonymizedSubjects(scope, events);
  return events.map((event) => (anonymized.has(event.id) ? redactAnonymizedAuditEvent(event) : event));
}

/** F1-FIX5: evento de área que o perfil não vê — sem conteúdo, com quem, quando, ação e área. */
function restrictItem(item: AuditTrailItem): AuditTrailItem {
  return { ...item, summary: restrictedAuditSummary(item.resource, item.action), changes: null, recordId: null, restricted: true };
}

async function authorizeAuditView(request: FastifyRequest, dependencies: AuditTrailRouteDependencies): Promise<AuditTrailScope> {
  const actor = requireAuthentication(request);
  const tenantId = (request.membershipContext?.tenantId ?? actor.tenantId)?.trim();
  const companyId = (request.membershipContext?.companyId ?? actor.companyId)?.trim();
  if (!tenantId || !companyId) throw new AuditAccessDeniedError();
  const scope = { tenantId, companyId };
  if (!(await dependencies.access.canView(request, scope))) throw new AuditAccessDeniedError();
  return scope;
}

async function* csvChunks(
  scope: AuditTrailScope,
  filters: AuditTrailFilters,
  dependencies: Pick<AuditTrailRouteDependencies, 'queryRepository' | 'anonymizedSubjects'>,
  canSeeContent: (resource: string) => boolean,
): AsyncGenerator<string> {
  yield `${AUDIT_CSV_BOM}${AUDIT_CSV_HEADER}${AUDIT_CSV_LINE_END}`;
  let after: AuditTrailCursor | null = null;
  for (;;) {
    const listed: AuditTrailListedEvent[] = await dependencies.queryRepository.list(scope, filters, after, AUDIT_EXPORT_PAGE_SIZE);
    if (listed.length === 0) return;
    // F2-FIX8: pessoa anonimizada sai redigida também no arquivo (o cursor segue o da página lida).
    const page = await withoutAnonymizedSubjects(scope, listed, dependencies);
    // F1-FIX5: o CSV não tem `changes`; de área que o perfil não vê, sai sem registro e com resumo genérico.
    yield page.map((event) => {
      const visible = canSeeContent(event.resource);
      return `${auditCsvLine({
        occurredAt: event.cursor.occurredAt,
        actorId: event.actorId,
        actorKind: event.actorKind,
        action: event.action,
        resource: event.resource,
        recordId: visible ? event.recordId : null,
        summary: visible ? event.summary : restrictedAuditSummary(event.resource, event.action),
        ipHash: event.ipHash,
        requestId: event.requestId,
      })}${AUDIT_CSV_LINE_END}`;
    }).join('');
    if (page.length < AUDIT_EXPORT_PAGE_SIZE) return;
    after = page.at(-1)!.cursor;
  }
}

function toItem(event: AuditTrailEvent, occurredAt: string, actorName: string | null): AuditTrailItem {
  return {
    id: event.id,
    occurredAt,
    actorId: event.actorId,
    actorName,
    actorKind: event.actorKind,
    action: event.action,
    resource: event.resource,
    recordId: event.recordId,
    summary: event.summary,
    changes: event.changes,
    restricted: false,
    requestId: event.requestId,
    ipHash: event.ipHash,
  };
}

function describeFilters(filters: AuditTrailFilters & { from: Date; to: Date }): Record<string, string> {
  return {
    from: filters.from.toISOString(),
    to: filters.to.toISOString(),
    ...(filters.actorId ? { actorId: filters.actorId } : {}),
    ...(filters.resource ? { resource: filters.resource } : {}),
    ...(filters.recordId ? { recordId: filters.recordId } : {}),
  };
}

/** Data no horário de Brasília (-03:00, sem horário de verão). */
function brasiliaParts(date: Date): [string, string, string] {
  const shifted = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return [
    String(shifted.getUTCFullYear()),
    String(shifted.getUTCMonth() + 1).padStart(2, '0'),
    String(shifted.getUTCDate()).padStart(2, '0'),
  ];
}

function brasiliaIsoDate(date: Date): string {
  const [year, month, day] = brasiliaParts(date);
  return `${year}-${month}-${day}`;
}

function brasiliaDisplayDate(date: Date): string {
  const [year, month, day] = brasiliaParts(date);
  return `${day}/${month}/${year}`;
}
