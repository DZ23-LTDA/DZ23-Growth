import { useQuery } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";

import { listSchedules, schedulesKeys } from "./api-schedules";
import { useReportsCompanyId } from "./hooks";

/** Para onde o aviso leva: a aba "Envios agendados" de Relatórios. */
export const SCHEDULES_ROUTE = "/dashboard/relatorios?aba=envios";

const UNKNOWN_REASON_DETAIL = "O envio foi suspenso pelo sistema. Abra a lista de envios para ver o motivo e autorizar de novo.";

/** Um aviso do sino (o mesmo formato dos avisos fiscais e de operações em `NotificationsBell`). */
export interface ScheduleAlert {
  id: string;
  title: string;
  detail: string;
  to: string;
  actionLabel: string;
}

export interface ScheduleAlertsState {
  alerts: ScheduleAlert[];
  loading: boolean;
  /** Fontes que falharam: o sino diz que não conseguiu ler, nunca "nenhum aviso". */
  failed: string[];
  refetch: () => void;
}

/**
 * F6-F3 (REQ-F6-022) — o aviso do sino quando um envio agendado é SUSPENSO pela rotina: o dono do envio vê o nome, o motivo e o que
 * fazer (o texto vem pronto do servidor em `suspendedMessage`; o sino não tem tabela de avisos, então a fonte é a lista de envios
 * de `GET /api/reports/schedules`, a mesma da aba, no mesmo cache). Só a partir da F6 (`enabled`) e só para quem tem "relatórios:
 * ver". Envio suspenso de outra pessoa não acende o sino: aparece na aba, para quem autoriza. Limite conhecido: se o dono do envio já
 * saiu da empresa, ninguém recebe o aviso no sino (a lista da aba mostra o motivo a quem autoriza).
 */
export function useScheduleAlerts(options: { enabled: boolean }): ScheduleAlertsState {
  const { can } = useAccess();
  const companyId = useReportsCompanyId();
  const enabled = options.enabled && can("reports", "view");
  const query = useQuery({ queryKey: schedulesKeys.list(companyId), queryFn: listSchedules, enabled, retry: false, staleTime: 60_000 });

  const alerts: ScheduleAlert[] = enabled
    ? (query.data?.items ?? []).filter((schedule) => schedule.status === "suspenso" && schedule.isMine).map((schedule) => ({
      id: `envio-agendado-suspenso:${schedule.id}`,
      title: `Envio agendado suspenso: ${schedule.name}`,
      detail: schedule.suspendedMessage ?? UNKNOWN_REASON_DETAIL,
      to: SCHEDULES_ROUTE,
      actionLabel: "Ver o envio",
    }))
    : [];

  return {
    alerts,
    loading: enabled && query.isPending && query.fetchStatus !== "idle" && alerts.length === 0,
    failed: enabled && query.isError ? ["envios agendados de relatórios"] : [],
    refetch: () => { if (enabled) void query.refetch(); },
  };
}
