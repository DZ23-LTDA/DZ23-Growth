import { decideAccess } from '../../access-control/access-policy.js';
import { reportsActionAllowed, reportsItemVisible } from '../builder/definitions.service.js';
import { reportScopeOf } from '../engine/index.js';

import type { AccessDecision } from '../../access-control/access-policy.js';
import type { AnyLibraryReport, ReportScope } from '../engine/index.js';
import type { DefinitionExportResolver, ExportSourceRef, RequesterAccessResolver } from '../export/export.service.js';
import type { CompanyScope, ReportScheduleBackend, ScheduleMember, ScheduleSource, StoredSchedule } from './schedule.repository.js';

/**
 * FIX-REV-B (B7): quem recebe de verdade um envio agendado. A MESMA regra serve à rotina (`delivery.job.ts`, na hora de mandar) e aos
 * avisos dados ANTES: na prévia da autorização e na edição de um relatório personalizado compartilhado, que volta a privado (R-F6-19).
 *
 * - A pessoa recebe se está na empresa com a conta ativa, tem relatórios: ver e abre a fonte com o acesso DELA lido agora no banco.
 * - Se quem criou o envio saiu, não cria mais relatórios ou não abre mais a fonte, a rotina suspende o envio: ninguém recebe.
 * Os avisos não bloqueiam nada e ficam fora do hash da autorização: o acesso pode mudar depois, e a rotina confere tudo de novo.
 */

export interface ScheduleSourceDeps {
  reports: readonly AnyLibraryReport[];
  /** Relatório personalizado (o resolvedor da D1). Sem ele, todo personalizado é inexistente. */
  definitions?: DefinitionExportResolver;
}

/** O relatório da fonte como a pessoa de `scope` o enxerga, com a decisão de acesso dela; inexistente ou arquivado → `null`. */
export async function resolveScheduleSource(deps: ScheduleSourceDeps, scope: ReportScope, ref: ExportSourceRef): Promise<{ report: AnyLibraryReport; source: ScheduleSource; access: AccessDecision } | null> {
  if (ref.kind === 'biblioteca') {
    const report = deps.reports.find((candidate) => candidate.key === ref.reportKey);
    return report ? { report, source: { kind: 'biblioteca', reportKey: report.key }, access: report.access(scope.actorId, scope.access) } : null;
  }
  const found = await deps.definitions?.(scope, ref.definitionId, ref.definitionVersion);
  if (!found) return null;
  return {
    report: found.report, source: { kind: 'personalizado', definitionId: ref.definitionId, definitionVersion: found.definitionVersion },
    access: found.report.access(scope.actorId, scope.access),
  };
}

/** A pessoa pode receber/usar relatórios agora? (relatórios: ver) */
export const canViewReports = (scope: ReportScope): boolean => decideAccess(scope.actorId, scope.access, { resource: 'reports', action: 'view' }).allowed;

/** O relatório da fonte, se a pessoa pode usá-lo agora; senão `null`. */
export async function usableScheduleReport(deps: ScheduleSourceDeps, scope: ReportScope, source: ScheduleSource): Promise<AnyLibraryReport | null> {
  if (!canViewReports(scope)) return null;
  const found = await resolveScheduleSource(deps, scope, source);
  return found?.access.allowed ? found.report : null;
}

/** O escopo de uma pessoa com o acesso ATUAL dela, lido no banco; fora da empresa → `null`. */
export async function memberReportScope(requesterAccess: RequesterAccessResolver, company: CompanyScope, userId: string, at: { timeZone: string; now: Date }): Promise<ReportScope | null> {
  const found = await requesterAccess(company, userId);
  return found ? reportScopeOf({
    tenantId: company.tenantId, companyId: company.companyId, actorId: userId, access: found.access, memberBusinessUnitIds: found.businessUnitIds, timeZone: at.timeZone, now: at.now,
  }) : null;
}

/** Sem vínculo, ou com a conta encontrada e desativada: não recebe por falta de acesso (sem conta encontrada é falta de contato). */
export const memberLostAccess = (person: ScheduleMember | undefined): boolean => !person || (!person.userActive && person.email !== null);

export interface ScheduleReachDeps<Tx> extends ScheduleSourceDeps {
  backend: ReportScheduleBackend<Tx>;
  requesterAccess: RequesterAccessResolver;
}

export interface ScheduleReach {
  /** Quem criou o envio não pode mais usá-lo: a rotina suspende e ninguém recebe. */
  ownerBlocked: boolean;
  /** Os destinatários que não receberiam por falta de acesso. */
  blocked: string[];
}

/** Uma conferência: o acesso de cada pessoa é lido uma vez, mesmo com vários envios. */
export function scheduleReachReader<Tx>(deps: ScheduleReachDeps<Tx>, company: CompanyScope, at: { timeZone: string; now: Date }) {
  const scopes = new Map<string, Promise<ReportScope | null>>();
  const scopeOf = (userId: string): Promise<ReportScope | null> => {
    const known = scopes.get(userId) ?? memberReportScope(deps.requesterAccess, company, userId, at);
    scopes.set(userId, known);
    return known;
  };
  return async (row: StoredSchedule, members: ReadonlyMap<string, ScheduleMember>, alsoNeeds: (scope: ReportScope) => boolean = () => true): Promise<ScheduleReach> => {
    const opens = async (scope: ReportScope | null): Promise<boolean> => scope !== null && alsoNeeds(scope) && (await usableScheduleReport(deps, scope, row.source)) !== null;
    const owner = await scopeOf(row.ownerId);
    if (!owner || !reportsActionAllowed(owner, 'create') || !(await opens(owner))) return { ownerBlocked: true, blocked: [...row.recipients] };
    const blocked: string[] = [];
    for (const userId of row.recipients) {
      if (memberLostAccess(members.get(userId)) || !(await opens(await scopeOf(userId)))) blocked.push(userId);
    }
    return { ownerBlocked: false, blocked };
  };
}

export interface DefinitionSendImpact {
  /** Envios não encerrados deste relatório. */
  schedules: number;
  /** Pessoas (cada uma contada uma vez) que recebem hoje e deixariam de receber. */
  recipients: number;
  /** Envios que a rotina suspenderia porque quem os criou deixaria de abrir o relatório. */
  suspended: number;
  message: string;
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** O que acontece com os envios se este relatório personalizado voltar a ser privado (editar faz isso). Sem envio → `null`. */
export async function definitionSendImpact<Tx>(
  deps: ScheduleReachDeps<Tx>, company: CompanyScope, definition: { id: string; ownerId: string }, at: { timeZone: string; now: Date },
): Promise<DefinitionSendImpact | null> {
  const { repository } = deps.backend;
  const { rows, members } = await deps.backend.transaction(company, async (tx) => {
    const found = await repository.openByDefinition(tx, company, definition.id);
    return { rows: found, members: found.length === 0 ? new Map<string, ScheduleMember>() : await repository.members(tx, company, [...new Set(found.flatMap((row) => row.recipients))]) };
  });
  if (rows.length === 0) return null;
  const reach = scheduleReachReader(deps, company, at);
  const opensPrivate = (scope: ReportScope) => reportsItemVisible(scope, { ownerId: definition.ownerId, visibility: 'privada' });
  const lost = new Set<string>();
  let suspended = 0;
  for (const row of rows) {
    const now = await reach(row, members);
    const later = await reach(row, members, opensPrivate);
    if (later.ownerBlocked && !now.ownerBlocked) suspended += 1;
    for (const userId of later.blocked) if (!now.blocked.includes(userId)) lost.add(userId);
  }
  const has = `Este relatório tem ${plural(rows.length, 'envio agendado', 'envios agendados')}.`;
  const effect = lost.size === 0
    ? 'Ao salvar, ninguém que recebe hoje deixa de receber.'
    : `Ao salvar, ${plural(lost.size, 'destinatário deixa de receber', 'destinatários deixam de receber')} até o relatório ser compartilhado de novo com a empresa.`;
  const stop = suspended === 0 ? '' : ` ${plural(suspended, 'envio será suspenso', 'envios serão suspensos')}, porque quem criou perde o acesso ao relatório, e vai precisar de nova autorização.`;
  return { schedules: rows.length, recipients: lost.size, suspended, message: `${has} ${effect}${stop}` };
}
