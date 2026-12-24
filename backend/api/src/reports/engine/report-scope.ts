import { businessDateIn } from '../../../../shared/src/report-period.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import { normalizedUnitIds } from './read-transaction.js';

import type { FastifyRequest } from 'fastify';
import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { DatabaseService } from '../../database/database.service.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { ReportRunContext } from '../types.js';
import type { ReportReadSnapshot } from './read-transaction.js';

/*
 * F6-B2 (REQ-F6-028, REQ-F6-029; ADR-0009 §2.6): o escopo de acesso ÚNICO dos relatórios — quem vê, de que empresa,
 * com que unidades, centros de custo e contas. O relatório roda SEMPRE com o acesso de quem o vê (decisão 3).
 *
 * Regra da unidade (lição da F5): só o DONO vê todas (`'all'`); para os demais a lista vai SEMPRE como lista, mesmo
 * vazia — vazia = "só registros sem unidade", nunca "sem filtro". A lista vem do vínculo da pessoa com a empresa
 * (`membershipContext.allowedBusinessUnitIds`, a mesma fonte do RBAC por unidade).
 * Centro de custo e conta: `titleVisibilityFor` (F3, `title-visibility.ts:53`) por direção; sem a ação no recurso → `null`.
 */

export interface ReportScope {
  tenantId: string;
  companyId: string;
  actorId: string;
  isOwner: boolean;
  /** Fuso da empresa (IANA; sem fuso gravado, `America/Sao_Paulo`). */
  timeZone: string;
  /** "Hoje" da empresa pelo relógio injetado. */
  today: BusinessDate;
  businessUnitIds: 'all' | string[];
  titleVisibility: { receber: TitleVisibility | null; pagar: TitleVisibility | null };
  access: EffectiveAccess;
}

export interface ReportScopeInput {
  tenantId: string;
  companyId: string;
  actorId: string;
  access: EffectiveAccess;
  /** Unidades do vínculo da pessoa (pode vir ausente: vira lista vazia, nunca "todas"). */
  memberBusinessUnitIds: readonly unknown[] | null | undefined;
  timeZone: string;
  now: Date;
  /** F7-C2: a pessoa por trás do aplicativo ou da chave é a dona: vê todas as unidades, com o acesso recortado (`access.isOwner` falso). */
  personIsOwner?: boolean;
}

/** Escopo puro a partir do acesso efetivo (testável sem requisição). */
export function reportScopeOf(input: ReportScopeInput): ReportScope {
  const isOwner = input.access?.isOwner === true;
  return {
    tenantId: input.tenantId,
    companyId: input.companyId,
    actorId: input.actorId,
    isOwner,
    timeZone: input.timeZone,
    today: businessDateIn(input.now, input.timeZone),
    businessUnitIds: isOwner || input.personIsOwner === true ? 'all' : normalizedUnitIds(Array.isArray(input.memberBusinessUnitIds) ? input.memberBusinessUnitIds : []),
    titleVisibility: {
      receber: titleVisibilityFor(input.actorId, input.access, 'receber'),
      pagar: titleVisibilityFor(input.actorId, input.access, 'pagar'),
    },
    access: input.access,
  };
}

/**
 * FIX-F6-W2: a pessoa só vê os PRÓPRIOS registros da fonte ("só os seus")? Decide pelas concessões da ação, como o
 * `decideAccess` (basta uma concessão sem "só os seus"; o dono da empresa vê tudo) — e NÃO por um registro vazio que
 * reprova, que confunde dono com escopo de conta/centro de custo. Sem nenhuma concessão da ação → `true` (falha fechada:
 * nunca "vê tudo"; o acesso ao relatório já foi recusado antes).
 */
export function reportOwnOnly(access: EffectiveAccess, resource: AccessResource, action: AccessAction = 'view'): boolean {
  if (access?.isOwner === true) return false;
  const grants = Array.isArray(access?.grants)
    ? access.grants.filter((grant) => grant.resource === resource && Array.isArray(grant.actions) && grant.actions.includes(action))
    : [];
  return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
}

export type ReportSession = { scope: { tenantId: string; companyId: string }; actorId: string };

/** `companyId` da consulta (se veio): outra empresa que não a da sessão → 403 `WORKSPACE_RECORD_COMPANY_DENIED`. */
function requestedCompanyId(query: unknown): string | undefined {
  if (typeof query !== 'object' || query === null) return undefined;
  const value = (query as Record<string, unknown>).companyId;
  if (value === undefined) return undefined;
  return Array.isArray(value) ? String(value[0] ?? '') : String(value);
}

/** Sessão (401) → empresa ativa da sessão (403) → RBAC de leitura da empresa (403). Lê só o `companyId` da consulta. */
export function reportSessionOf(request: FastifyRequest): ReportSession {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, requestedCompanyId(request.query));
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

export interface ReportScopeDependencies {
  now: () => Date;
  /** Fuso da empresa (padrão Postgres: `postgresCompanyTimeZone`). Roda ANTES da transação do relatório, nunca dentro. */
  timeZoneOf: (scope: { tenantId: string; companyId: string }) => Promise<string>;
  /** Acesso efetivo de quem pede (padrão: `request.server.access.forRequest`). */
  accessOf?: (request: FastifyRequest) => Promise<EffectiveAccess>;
}

async function defaultAccessOf(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

export async function buildReportScope(request: FastifyRequest, deps: ReportScopeDependencies): Promise<ReportScope> {
  const session = reportSessionOf(request);
  const access = await (deps.accessOf ?? defaultAccessOf)(request);
  const timeZone = await deps.timeZoneOf(session.scope);
  return reportScopeOf({
    ...session.scope,
    actorId: session.actorId,
    access,
    memberBusinessUnitIds: request.membershipContext?.allowedBusinessUnitIds ?? [],
    timeZone,
    now: deps.now(),
    personIsOwner: request.delegated?.personIsOwner === true,
  });
}

/** Fuso da empresa no Postgres: uma leitura curta e própria, feita antes de abrir a transação do relatório. */
export function postgresCompanyTimeZone(database: Pick<DatabaseService, 'withTenantScope'>): ReportScopeDependencies['timeZoneOf'] {
  return (scope) => database.withTenantScope(scope, (scoped) => readCompanyTimeZone(scoped, scope));
}

/** O contexto da execução (A3): unidades `null` só para o dono; para os demais, cópia da lista. */
export function reportRunContextOf(scope: ReportScope, snapshot: ReportReadSnapshot, generatedAt: Date): ReportRunContext {
  return {
    tx: snapshot.tx,
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorId: scope.actorId,
    access: scope.access,
    businessUnitIds: scope.businessUnitIds === 'all' ? null : [...scope.businessUnitIds],
    timeZone: scope.timeZone,
    today: scope.today,
    generatedAt: generatedAt.toISOString(),
    dataAsOf: snapshot.dataAsOf.toISOString(),
  };
}
