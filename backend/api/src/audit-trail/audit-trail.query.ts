import { and, desc, eq, getTableColumns, gte, lt, sql } from 'drizzle-orm';
import { z } from 'zod';

import { zonedInstant } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { auditTrail } from './audit-trail.schema.js';

import type { DatabaseService } from '../database/index.js';
import type { AuditTrailEvent, AuditTrailScope } from './audit-trail.repository.js';

/**
 * F1-D2: leitura paginada da trilha (consulta e exportação).
 *
 * Ordem: `occurred_at` desc, `id` desc. O cursor guarda o par (occurred_at com MICROSSEGUNDOS, id):
 * vários eventos caem no mesmo milissegundo, e um cursor só com a precisão do `Date` do JS
 * repetiria ou pularia linhas. O escopo (inquilino e empresa) vem sempre da sessão, nunca da query.
 */
export type AuditTrailFilters = {
  /** Inclusivo. */
  from?: Date;
  /** Exclusivo. */
  to?: Date;
  actorId?: string;
  resource?: string;
  recordId?: string;
  /** R-SEG-19: sem os eventos de processo (quem não trata os pedidos do titular não sabe que eles existem). Decidido no servidor. */
  withoutLegalHolds?: boolean;
};

/** Ações da trilha que contam que há processo ligado a uma pessoa. */
export const LEGAL_HOLD_ACTIONS = /^privacy\.(legal_hold\.|subject\.hold_)/u;

/** `occurredAt` em ISO UTC com 6 casas (`2026-11-30T12:00:00.123456Z`). */
export type AuditTrailCursor = { occurredAt: string; id: string };

export type AuditTrailListedEvent = AuditTrailEvent & { cursor: AuditTrailCursor };

export interface AuditTrailQueryRepository {
  /** Até `limit` eventos do escopo, depois do cursor (exclusivo), na ordem da trilha. */
  list(scope: AuditTrailScope, filters: AuditTrailFilters, after: AuditTrailCursor | null, limit: number): Promise<AuditTrailListedEvent[]>;
  /** FUSO-3: fuso da empresa (filtro por dia, nome do arquivo). Sem ela (memória), o padrão do produto. */
  businessTimeZone?(scope: AuditTrailScope): Promise<string>;
}

export type AuditQueryErrorCode = 'AUDIT_FILTER_INVALID' | 'AUDIT_CURSOR_INVALID' | 'AUDIT_RANGE_TOO_LARGE';

export class AuditQueryError extends Error {
  readonly statusCode = 400;

  constructor(readonly code: AuditQueryErrorCode, message: string) {
    super(message);
    this.name = 'AuditQueryError';
  }
}

export const AUDIT_LIST_DEFAULT_LIMIT = 50;
export const AUDIT_LIST_MAX_LIMIT = 100;
export const AUDIT_EXPORT_MAX_DAYS = 366;
/** Página interna da exportação (não exposta). */
export const AUDIT_EXPORT_PAGE_SIZE = 500;
const maxRepositoryPage = 1000;
const dayMs = 24 * 60 * 60 * 1000;

const identifierPattern = /^[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/u;
const dateOnlyPattern = /^(\d{4})-(\d{2})-(\d{2})$/u;
const dateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/u;
const cursorTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const optionalText = (max: number) => z.string().trim().min(1).max(max).optional();

const querySchema = z.object({
  from: optionalText(40),
  to: optionalText(40),
  actorId: optionalText(200),
  resource: z.string().trim().max(80).regex(identifierPattern).optional(),
  recordId: optionalText(200),
  cursor: optionalText(500),
  limit: z.string().trim().regex(/^\d{1,4}$/u).optional(),
});

export type AuditListQuery = { filters: AuditTrailFilters; after: AuditTrailCursor | null; limit: number };
export type AuditExportQuery = { filters: AuditTrailFilters & { from: Date; to: Date } };

const invalidFilterMessage = 'Filtro da auditoria inválido. Confira as datas (AAAA-MM-DD), o tamanho da página (1 a 100) e tente de novo.';

/** `GET /api/audit`: filtros, cursor e limite (1..100, padrão 50). */
export function parseAuditListQuery(raw: unknown, timeZone: string): AuditListQuery {
  const query = parseQuery(raw);
  const limit = query.limit === undefined ? AUDIT_LIST_DEFAULT_LIMIT : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_LIST_MAX_LIMIT) {
    throw new AuditQueryError('AUDIT_FILTER_INVALID', invalidFilterMessage);
  }
  return {
    filters: filtersFrom(query, timeZone),
    after: query.cursor ? decodeAuditCursor(query.cursor) : null,
    limit,
  };
}

/**
 * `GET /api/audit/export.csv`: mesmos filtros; cursor e limite são ignorados (a exportação vai
 * até o fim do período). Sem `to`, vale agora; sem `from`, 366 dias antes do `to`. Período acima
 * de 366 dias: AUDIT_RANGE_TOO_LARGE.
 */
export function parseAuditExportQuery(raw: unknown, now: Date, timeZone: string): AuditExportQuery {
  const query = parseQuery(raw);
  const filters = filtersFrom(query, timeZone);
  const to = filters.to ?? now;
  const from = filters.from ?? new Date(to.getTime() - AUDIT_EXPORT_MAX_DAYS * dayMs);
  if (from.getTime() >= to.getTime()) throw new AuditQueryError('AUDIT_FILTER_INVALID', invalidFilterMessage);
  if (to.getTime() - from.getTime() > AUDIT_EXPORT_MAX_DAYS * dayMs) {
    throw new AuditQueryError(
      'AUDIT_RANGE_TOO_LARGE',
      `Cada arquivo cobre no máximo ${AUDIT_EXPORT_MAX_DAYS} dias. Escolha um período menor e exporte em partes.`,
    );
  }
  return { filters: { ...filters, from, to } };
}

export function encodeAuditCursor(cursor: AuditTrailCursor): string {
  return Buffer.from(JSON.stringify([cursor.occurredAt, cursor.id]), 'utf8').toString('base64url');
}

export function decodeAuditCursor(value: string): AuditTrailCursor {
  const invalid = () => new AuditQueryError('AUDIT_CURSOR_INVALID', 'A página pedida não é válida. Volte para a primeira página da auditoria.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw invalid();
  const [occurredAt, id] = parsed as unknown[];
  if (typeof occurredAt !== 'string' || typeof id !== 'string') throw invalid();
  if (!cursorTimePattern.test(occurredAt) || Number.isNaN(Date.parse(occurredAt)) || !uuidPattern.test(id)) throw invalid();
  return { occurredAt, id };
}

function parseQuery(raw: unknown): z.infer<typeof querySchema> {
  const parsed = querySchema.safeParse(raw ?? {});
  if (!parsed.success) throw new AuditQueryError('AUDIT_FILTER_INVALID', invalidFilterMessage);
  return parsed.data;
}

function filtersFrom(query: z.infer<typeof querySchema>, timeZone: string): AuditTrailFilters {
  const filters: AuditTrailFilters = {};
  if (query.from) filters.from = parseBoundary(query.from, 'from', timeZone);
  if (query.to) filters.to = parseBoundary(query.to, 'to', timeZone);
  if (filters.from && filters.to && filters.from.getTime() >= filters.to.getTime()) {
    throw new AuditQueryError('AUDIT_FILTER_INVALID', invalidFilterMessage);
  }
  if (query.actorId) filters.actorId = query.actorId;
  if (query.resource) filters.resource = query.resource;
  if (query.recordId) filters.recordId = query.recordId;
  return filters;
}

/**
 * Data sem hora (`2026-11-30`): dia inteiro no relógio da empresa (`from` = 00:00 do dia,
 * `to` = 00:00 do dia seguinte, exclusivo). Data com hora: exige fuso explícito (`Z` ou `-03:00`).
 */
function parseBoundary(value: string, kind: 'from' | 'to', timeZone: string): Date {
  const dateOnly = dateOnlyPattern.exec(value);
  if (dateOnly) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      throw new AuditQueryError('AUDIT_FILTER_INVALID', invalidFilterMessage);
    }
    return zonedInstant(new Date(Date.UTC(year, month - 1, kind === 'to' ? day + 1 : day)).toISOString().slice(0, 10), 0, timeZone);
  }
  if (dateTimePattern.test(value)) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  throw new AuditQueryError('AUDIT_FILTER_INVALID', invalidFilterMessage);
}

/**
 * Lê dentro de withTenantScope (RLS audit_trail_app_read) E filtra por inquilino e empresa no
 * WHERE: duas barreiras independentes contra ler evento de outra empresa (risco 2).
 */
export class DrizzleAuditTrailQueryRepository implements AuditTrailQueryRepository {
  constructor(private readonly database: DatabaseService) {}

  businessTimeZone(scope: AuditTrailScope): Promise<string> {
    return this.database.withTenantScope(scope, (transaction) => readCompanyTimeZone(transaction, scope));
  }

  async list(scope: AuditTrailScope, filters: AuditTrailFilters, after: AuditTrailCursor | null, limit: number): Promise<AuditTrailListedEvent[]> {
    const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), maxRepositoryPage);
    const conditions = [eq(auditTrail.tenantId, scope.tenantId), eq(auditTrail.companyId, scope.companyId)];
    if (filters.from) conditions.push(gte(auditTrail.occurredAt, filters.from));
    if (filters.to) conditions.push(lt(auditTrail.occurredAt, filters.to));
    if (filters.actorId) conditions.push(eq(auditTrail.actorId, filters.actorId));
    if (filters.resource) conditions.push(eq(auditTrail.resource, filters.resource));
    if (filters.recordId) conditions.push(eq(auditTrail.recordId, filters.recordId));
    if (filters.withoutLegalHolds) conditions.push(sql`${auditTrail.action} !~ ${LEGAL_HOLD_ACTIONS.source}`);
    if (after) {
      conditions.push(sql`(${auditTrail.occurredAt}, ${auditTrail.id}) < (${after.occurredAt}::timestamptz, ${after.id}::uuid)`);
    }

    const rows = await this.database.withTenantScope(scope, async (transaction) => transaction
      .select({
        ...getTableColumns(auditTrail),
        cursorAt: sql<string>`to_char(${auditTrail.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(auditTrail)
      .where(and(...conditions))
      .orderBy(desc(auditTrail.occurredAt), desc(auditTrail.id))
      .limit(boundedLimit));

    return rows.map((row) => ({
      id: row.id,
      occurredAt: row.occurredAt,
      tenantId: row.tenantId,
      companyId: row.companyId,
      actorId: row.actorId,
      actorKind: row.actorKind,
      action: row.action,
      resource: row.resource,
      recordId: row.recordId,
      summary: row.summary,
      changes: row.changes ?? null,
      requestId: row.requestId,
      ipHash: row.ipHash,
      cursor: { occurredAt: row.cursorAt, id: row.id },
    }));
  }
}
