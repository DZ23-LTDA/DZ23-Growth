import { useQuery } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { AuditApiClient, type AuditEventDto } from "@/services/audit.service";

import { useReportsCompanyId } from "./hooks";
import type { ScheduleAlert, ScheduleAlertsState } from "./useScheduleAlerts";

const RESOURCE = "report_reconciliation";
const DIVERGENT = "reports.reconciliation.divergent";

/** Para onde o aviso leva: a auditoria já filtrada nas conferências dos relatórios. */
export const RECONCILIATION_ROUTE = `/dashboard/configuracoes/auditoria?resource=${RESOURCE}`;

const text = (event: AuditEventDto, field: string): string => {
  const value = event.changes?.[field]?.[1];
  return typeof value === "string" ? value : "";
};
const br = (date: string): string => date.split("-").reverse().join("/");

/** As divergências do ÚLTIMO dia conferido (a lista vem da mais nova para a mais velha); um "ok" mais novo encerra o aviso. */
function openDivergences(events: readonly AuditEventDto[]): AuditEventDto[] {
  const day = events[0]?.recordId;
  const end = events.findIndex((event) => event.action !== DIVERGENT || event.recordId !== day);
  return end === -1 ? [...events] : events.slice(0, end);
}

/**
 * F6-H1 (REQ-F6-035): aviso do sino quando a conferência diária acha um relatório que não bate com a fonte. Só para o DONO: o servidor
 * só entrega a ele o conteúdo destes eventos. Um aviso por relatório; a fonte é a trilha (o sino não tem tabela própria).
 */
export function useReconciliationAlerts(options: { enabled: boolean }): ScheduleAlertsState {
  const { access } = useAccess();
  const companyId = useReportsCompanyId();
  const enabled = options.enabled && access?.isOwner === true;
  const query = useQuery({
    queryKey: ["reports", companyId, "reconciliation-alerts"], queryFn: () => AuditApiClient.list({ resource: RESOURCE }), enabled, retry: false, staleTime: 5 * 60_000,
  });

  const byReport = new Map<string, ScheduleAlert>();
  for (const event of enabled ? openDivergences(query.data?.items ?? []) : []) {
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
  const alerts = [...byReport.values()];
  return {
    alerts,
    loading: enabled && query.isPending && query.fetchStatus !== "idle" && alerts.length === 0,
    failed: enabled && query.isError ? ["conferência dos relatórios"] : [],
    refetch: () => { if (enabled) void query.refetch(); },
  };
}
