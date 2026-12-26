import { useQuery } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { AuditApiClient, type AuditEventDto } from "@/services/audit.service";

import { useReportsCompanyId } from "./hooks";
import type { ScheduleAlert, ScheduleAlertsState } from "./useScheduleAlerts";

const RESOURCE = "report_reconciliation";
const DIVERGENT = "reports.reconciliation.divergent";
const INCOMPLETE = "reports.reconciliation.incomplete";
const OK = "reports.reconciliation.ok";

/** Para onde o aviso leva: a auditoria já filtrada nas conferências dos relatórios. */
export const RECONCILIATION_ROUTE = `/dashboard/configuracoes/auditoria?resource=${RESOURCE}`;

const text = (event: AuditEventDto, field: string): string => {
  const value = event.changes?.[field]?.[1];
  return typeof value === "string" ? value : "";
};
const br = (date: string): string => date.split("-").reverse().join("/");

const list = (event: AuditEventDto, field: string): string[] => {
  const value = event.changes?.[field]?.[1];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
};

/**
 * O que está aberto: as divergências do ÚLTIMO dia conferido (a lista vem da mais nova para a mais velha) e os relatórios que ficaram sem
 * conferência nele. A divergência de um dia anterior só continua se o relatório dela não pôde ser conferido desde então (FIX-F6-W6).
 * Um "ok" mais novo encerra tudo.
 */
function openEvents(events: readonly AuditEventDto[]): { divergences: AuditEventDto[]; unchecked: AuditEventDto | undefined } {
  const end = events.findIndex((event) => event.action === OK);
  const open = end === -1 ? events : events.slice(0, end);
  const day = open[0]?.recordId;
  const unchecked = open.find((event) => event.action === INCOMPLETE && event.recordId === day);
  const divergences: AuditEventDto[] = [];
  let pending = null as ReadonlySet<string> | null;
  for (const date of new Set(open.map((event) => event.recordId))) {
    const ofDay = open.filter((event) => event.recordId === date);
    const known = pending;
    divergences.push(...ofDay.filter((event) => event.action === DIVERGENT && (known === null || known.has(text(event, "report")))));
    const left = new Set(ofDay.filter((event) => event.action === INCOMPLETE).flatMap((event) => list(event, "reports")));
    pending = known === null ? left : new Set([...left].filter((report) => known.has(report)));
    if (pending.size === 0) break;
  }
  return { divergences, unchecked };
}

/**
 * F6-H1 (REQ-F6-035): aviso do sino quando a conferência diária acha um relatório que não bate com a fonte, ou não consegue conferir.
 * Só para o DONO: o servidor só entrega a ele o conteúdo destes eventos. Um aviso por relatório; a fonte é a trilha (o sino não tem tabela própria).
 */
export function useReconciliationAlerts(options: { enabled: boolean }): ScheduleAlertsState {
  const { access } = useAccess();
  const companyId = useReportsCompanyId();
  const enabled = options.enabled && access?.isOwner === true;
  const query = useQuery({
    queryKey: ["reports", companyId, "reconciliation-alerts"], queryFn: () => AuditApiClient.list({ resource: RESOURCE }), enabled, retry: false, staleTime: 5 * 60_000,
  });

  const byReport = new Map<string, ScheduleAlert>();
  const { divergences, unchecked } = openEvents(enabled ? query.data?.items ?? [] : []);
  for (const event of divergences) {
    const report = text(event, "report");
    if (byReport.has(report)) continue;
    byReport.set(report, {
      id: `conferencia-relatorio:${report}`,
      title: `Relatório com diferença: ${text(event, "title")}`,
      detail: `O total de ${br(text(event, "from"))} a ${br(text(event, "to"))} não bate com a fonte. Nada foi alterado. Avise o suporte do DZ23.`,
      to: RECONCILIATION_ROUTE,
      actionLabel: "Ver a conferência",
    });
  }
  const titles = unchecked ? list(unchecked, "titles") : [];
  const alerts = [...byReport.values()];
  if (unchecked && titles.length > 0) {
    const one = titles.length === 1;
    alerts.push({
      id: "conferencia-relatorio-incompleta",
      title: `${one ? "Relatório" : "Relatórios"} sem conferência: ${titles.join(", ")}`,
      detail: `O DZ23 não conseguiu conferir ${one ? "este relatório" : "estes relatórios"} em ${br(unchecked.recordId ?? "")} e tenta de novo amanhã. Se o aviso continuar, avise o suporte do DZ23.`,
      to: RECONCILIATION_ROUTE,
      actionLabel: "Ver a conferência",
    });
  }
  return {
    alerts,
    loading: enabled && query.isPending && query.fetchStatus !== "idle" && alerts.length === 0,
    failed: enabled && query.isError ? ["conferência dos relatórios"] : [],
    refetch: () => { if (enabled) void query.refetch(); },
  };
}
