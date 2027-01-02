import { useAccess } from "@/features/access/useAccess";

import { useStoppedNotices } from "./hooks";

/** REQ-F3-022: aviso do sino quando há pagamento avisado sem baixa; só para quem aprova recebimentos. */
export function useStoppedNoticeAlerts(options: { enabled: boolean }) {
  const { can } = useAccess();
  const enabled = options.enabled && can("finance_receivables", "approve");
  const query = useStoppedNotices(enabled);
  const count = enabled ? query.data?.length ?? 0 : 0;
  return {
    alerts: count === 0 ? [] : [{
      id: "pagamento-sem-baixa",
      title: `${count} ${count === 1 ? "pagamento avisado sem baixa" : "pagamentos avisados sem baixa"}`,
      detail: "O provedor avisou o pagamento, mas ele ainda não entrou no Financeiro.",
      to: "/dashboard/cobrancas",
      actionLabel: "Ver em Cobranças",
    }],
    loading: enabled && query.isPending && query.fetchStatus !== "idle",
    failed: enabled && query.isError ? ["pagamentos sem baixa"] : [],
    refetch: () => { if (enabled) void query.refetch(); },
  };
}
