import { ScreenState } from "@/components/ds/ScreenState";
import { isForbidden } from "@/components/ds/useScreenState";

import { inventoryErrorInfo, type AnalyticsHeader } from "./api";
import { formatDay } from "./format";

/** F5-F3 — peças dos indicadores do estoque (período do servidor e estados de carregando, sem permissão e erro). */

/** O período que o servidor usou (padrão dele: os últimos 30 dias). */
export function PeriodNote({ report }: { report: Pick<AnalyticsHeader, "period" | "source"> }) {
  return (
    <p className="text-sm text-muted-foreground">
      {`Período: ${formatDay(report.period.from)} a ${formatDay(report.period.to)} (${report.period.days} dias). Fonte: ${report.source}.`}
    </p>
  );
}

interface ReportQuery {
  isPending: boolean;
  error: unknown;
  refetch: () => unknown;
}

/** Carregando, sem permissão, ou o erro do servidor (período impossível, produtos demais) com "Tentar de novo". */
export function ReportProblem({ query, loading }: { query: ReportQuery; loading: string }) {
  if (query.isPending) return <ScreenState kind="loading" title={loading} headingLevel="h2" />;
  if (isForbidden(query.error)) {
    return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui os indicadores do estoque. Peça acesso a quem administra a empresa." />;
  }
  return (
    <ScreenState
      kind="error"
      headingLevel="h2"
      description={inventoryErrorInfo(query.error).message}
      action={{ label: "Tentar de novo", onClick: () => void query.refetch() }}
    />
  );
}
