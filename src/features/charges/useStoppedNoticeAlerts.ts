import { useAccess } from "@/features/access/useAccess";

import { useStoppedNotices } from "./hooks";

const alertOf = (id: string, count: number, one: string, many: string, detail: string) => (count === 0 ? [] : [{
  id, title: `${count} ${count === 1 ? one : many}`, detail, to: "/dashboard/cobrancas", actionLabel: "Ver em Cobranças",
}]);

/** REQ-F3-022: avisos do sino quando há pagamento avisado sem baixa ou estorno avisado sem registro; só para quem aprova recebimentos. */
export function useStoppedNoticeAlerts(options: { enabled: boolean }) {
  const { can } = useAccess();
  const enabled = options.enabled && can("finance_receivables", "approve");
  const query = useStoppedNotices(enabled);
  const notices = enabled ? query.data : undefined;
  return {
    alerts: [
      ...alertOf("pagamento-sem-baixa", notices?.items.length ?? 0, "pagamento avisado sem baixa", "pagamentos avisados sem baixa",
        "O provedor avisou o pagamento, mas ele ainda não entrou no Financeiro."),
      ...alertOf("estorno-sem-registro", notices?.refunds.length ?? 0, "estorno avisado sem registro", "estornos avisados sem registro",
        "O provedor devolveu dinheiro a um cliente e isso ainda não foi registrado."),
    ],
    loading: enabled && query.isPending && query.fetchStatus !== "idle",
    failed: enabled && query.isError ? ["pagamentos sem baixa"] : [],
    refetch: () => { if (enabled) void query.refetch(); },
  };
}
