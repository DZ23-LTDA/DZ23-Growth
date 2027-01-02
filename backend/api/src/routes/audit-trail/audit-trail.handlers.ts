import { Readable } from 'node:stream';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import {
  AUDIT_CSV_BOM,
  AUDIT_CSV_HEADER,
  AUDIT_CSV_LINE_END,
  AUDIT_EXPORT_PAGE_SIZE,
  NO_AUDIT_BLIND_SCOPE,
  auditChangesForCatalogCost,
  auditChangesForCost,
  auditCsvLine,
  auditEventForBlindCount,
  auditResourceHasBlindQuantity,
  encodeAuditCursor,
  parseAuditExportQuery,
  parseAuditListQuery,
  redactAnonymizedAuditEvent,
  restrictedAuditSummary,
  withoutTeamChatText,
} from '../../audit-trail/index.js';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../companies/business-time-zone.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication } from '../../security/index.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  AnonymizedSubjectResolver,
  AuditBlindScope,
  AuditContentVisibility,
  AuditSink,
  AuditTrailCursor,
  AuditTrailEvent,
  AuditTrailFilters,
  AuditTrailListedEvent,
  AuditTrailQueryRepository,
  AuditTrailRepository,
  AuditTrailScope,
  AuditViewAccess,
  TeamChatOriginResolver,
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
  /** SEG-13: eventos de registro que nasceu no chat da equipe com a Sofia: saem sem o texto da conversa, também nas três leituras. */
  teamChatOrigins: TeamChatOriginResolver;
};

/** Nome de cada ator pedido (`null` quando não há nome para mostrar). */
export type AuditActorNameResolver = (actorIds: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

/**
 * F1-D3: nome a partir do usuário (perfil → nome de exibição). Nunca o e-mail nem outro dado.
 * As pessoas são lidas juntas; erro na leitura vira "sem nome" (a trilha continua legível).
 */
export function userDisplayNameResolver(
  users: { getUsersByIds(userIds: readonly string[]): Promise<ReadonlyMap<string, { profile?: { displayName?: string | null } | null }>> } | undefined,
): AuditActorNameResolver {
  return async (actorIds) => {
    const names = new Map<string, string | null>([...new Set(actorIds)].map((actorId) => [actorId, null]));
    const people = [...names.keys()].filter((actorId) => actorId && actorId !== 'system');
    if (!users || people.length === 0) return names;
    for (const [actorId, user] of await users.getUsersByIds(people).catch(() => new Map<string, never>())) {
      names.set(actorId, user.profile?.displayName?.trim().slice(0, 120) || null);
    }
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
  /**
   * FIX-O15A (R4-B-04): só presente (e `true`) quando a quantidade do estoque saiu do resumo e de `changes` por contagem cega
   * ativa (quem lê não aprova inventário).
   */
  blindCount?: true;
  requestId: string | null;
  ipHash: string | null;
};

/**
 * FIX-O15A (R4-B-04): o recorte da contagem cega só é lido quando algum evento cujo conteúdo sai tem quantidade que ela esconde.
 */
async function blindScopeForEvents(request: FastifyRequest, scope: AuditTrailScope, dependencies: Pick<AuditTrailRouteDependencies, 'access'>,
  events: ReadonlyArray<{ resource: string }>, canSeeContent: (resource: string) => boolean) {
  return events.some((event) => auditResourceHasBlindQuantity(event.resource) && canSeeContent(event.resource))
    ? dependencies.access.blindScope(request, scope)
    : NO_AUDIT_BLIND_SCOPE;
}

export async function handleListAuditTrail(request: FastifyRequest, dependencies: AuditTrailRouteDependencies) {
  const scope = await authorizeAuditView(request, dependencies);
  const query = parseAuditListQuery(request.query, await auditTimeZone(scope, dependencies));
  // F1-FIX5: conteúdo só das áreas que o perfil vê inteiras.
  const canSeeContent = await dependencies.access.contentVisibility(request);
  // Junção O3 (R-F5-08): custo do estoque na trilha só para quem pode ver custo.
  const canSeeCost = await dependencies.access.costVisibility(request);
  // F5-J2D (I2): custo cadastrado do catálogo só para quem pode ver esse custo.
  const canSeeCatalogCost = await dependencies.access.catalogCostVisibility(request);
  // Um a mais que o limite: diz se há próxima página sem uma consulta extra.
  const filters = { ...query.filters, withoutLegalHolds: !(await dependencies.access.seesLegalHolds(request)) };
  const page = await dependencies.queryRepository.list(scope, filters, query.after, query.limit + 1);
  const listed = page.slice(0, query.limit);
  const nextCursor = page.length > query.limit ? encodeAuditCursor(listed.at(-1)!.cursor) : null;
  const items = await readableEvents(scope, listed, dependencies);
  const names = await dependencies.actorNames(items.map((item) => item.actorId));
  // FIX-O15A (R4-B-04): quantidade em contagem cega só para quem aprova inventário (e o dono).
  const blind = await blindScopeForEvents(request, scope, dependencies, items, canSeeContent);
  return successResponse({
    items: items.map((item) => {
      const full = toItem(item, item.cursor.occurredAt, names.get(item.actorId) ?? null);
      return canSeeContent(item.resource)
        ? auditEventForBlindCount({ ...full, changes: auditChangesForCatalogCost(full.resource, auditChangesForCost(full.resource, full.changes, canSeeCost), canSeeCatalogCost) }, blind)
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
  const events = await readableEvents(scope, await dependencies.recordRepository.listByRecord(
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
  // FIX-O15A (R4-B-04): no histórico do registro também (quem vê o registro vê o conteúdo; a quantidade em contagem cega, não).
  const blind = await blindScopeForEvents(request, scope, dependencies, events, () => true);
  return successResponse({
    items: events.map((event) => {
      const item = toItem(event, event.occurredAt.toISOString(), names.get(event.actorId) ?? null);
      return auditEventForBlindCount({ ...item, changes: auditChangesForCatalogCost(item.resource, auditChangesForCost(item.resource, item.changes, canSeeCost), canSeeCatalogCost) }, blind);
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
  const timeZone = await auditTimeZone(scope, dependencies);
  const { filters } = parseAuditExportQuery(request.query, dependencies.now(), timeZone);
  const firstDay = businessDateOf(filters.from, timeZone);
  const lastDay = businessDateOf(new Date(filters.to.getTime() - 1), timeZone);

  reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="auditoria-${firstDay}-a-${lastDay}.csv"`)
    .header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff');

  // HEAD (gerado pelo Fastify para todo GET) só confere permissão e filtros: não exporta nem audita.
  if (request.method === 'HEAD') return reply.send('');

  await dependencies.auditTrail.record(request, {
    action: 'audit.export',
    resource: 'audit',
    summary: `Exportou a auditoria de ${displayDate(firstDay)} a ${displayDate(lastDay)}`,
    after: { filtros: describeFilters(filters) },
  });

  const canSeeContent = await dependencies.access.contentVisibility(request);
  const withoutLegalHolds = !(await dependencies.access.seesLegalHolds(request));
  // FIX-O15A (R4-B-04): o recorte da contagem cega é lido uma vez, na primeira página que precisar dele.
  let blind: Promise<AuditBlindScope> | null = null;
  const blindFor = (events: ReadonlyArray<{ resource: string }>) => {
    if (blind === null && events.some((event) => auditResourceHasBlindQuantity(event.resource) && canSeeContent(event.resource))) {
      blind = dependencies.access.blindScope(request, scope);
    }
    return blind ?? Promise.resolve(NO_AUDIT_BLIND_SCOPE);
  };
  return reply.send(Readable.from(csvChunks(scope, { ...filters, withoutLegalHolds }, dependencies, canSeeContent, blindFor)));
}

/**
 * F2-FIX8: troca os eventos ligados a pessoa anonimizada pela versão redigida (a linha no banco não
 * muda). SEG-13: o registro nascido no chat da equipe sai sem o texto da conversa. Erro ao resolver propaga: nada sai em vez de
 * sair com o dado pessoal.
 */
async function readableEvents<T extends AuditTrailEvent>(
  scope: AuditTrailScope,
  events: readonly T[],
  dependencies: Pick<AuditTrailRouteDependencies, 'anonymizedSubjects' | 'teamChatOrigins'>,
): Promise<T[]> {
  if (events.length === 0) return [];
  const anonymized = await dependencies.anonymizedSubjects(scope, events);
  const teamChat = await dependencies.teamChatOrigins(scope, events);
  return events.map((event) => {
    const readable = teamChat.has(event.id) ? withoutTeamChatText(event) : event;
    return anonymized.has(event.id) ? redactAnonymizedAuditEvent(readable) : readable;
  });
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
  dependencies: Pick<AuditTrailRouteDependencies, 'queryRepository' | 'anonymizedSubjects' | 'teamChatOrigins'>,
  canSeeContent: AuditContentVisibility,
  blindFor: (events: ReadonlyArray<{ resource: string }>) => Promise<AuditBlindScope>,
): AsyncGenerator<string> {
  yield `${AUDIT_CSV_BOM}${AUDIT_CSV_HEADER}${AUDIT_CSV_LINE_END}`;
  let after: AuditTrailCursor | null = null;
  for (;;) {
    const listed: AuditTrailListedEvent[] = await dependencies.queryRepository.list(scope, filters, after, AUDIT_EXPORT_PAGE_SIZE);
    if (listed.length === 0) return;
    // F2-FIX8: pessoa anonimizada sai redigida também no arquivo (o cursor segue o da página lida).
    const page = await readableEvents(scope, listed, dependencies);
    // FIX-O15A (R4-B-04): resumo sem a quantidade em contagem cega para quem não aprova inventário.
    const blind = await blindFor(page);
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
        summary: visible ? auditEventForBlindCount(event, blind).summary : restrictedAuditSummary(event.resource, event.action),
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

/** `AAAA-MM-DD` → `DD/MM/AAAA`. */
const displayDate = (day: string): string => day.split('-').reverse().join('/');

/** FUSO-3: o dia da trilha é o da empresa. */
async function auditTimeZone(scope: AuditTrailScope, dependencies: Pick<AuditTrailRouteDependencies, 'queryRepository'>): Promise<string> {
  return dependencies.queryRepository.businessTimeZone ? dependencies.queryRepository.businessTimeZone(scope) : DEFAULT_BUSINESS_TIME_ZONE;
}
