import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { TechnicalObservabilityPolicyEvaluation } from "@/stores/monitoringStore";
import { AlertTriangle, ShieldCheck } from "lucide-react";

const METRIC_LABEL = {
  availability_30d_percent: "Disponibilidade em 30 dias",
  latency_ms: "Latência",
  failed_count: "Falhas na fila",
} as const;

const STATUS_LABEL = {
  met: "Dentro da meta",
  breached: "Meta violada",
  not_configured: "Sem dados",
} as const;

export function OperationalPolicyPanel({ policy }: { policy?: TechnicalObservabilityPolicyEvaluation }) {
  if (!policy) {
    return (
      <Card>
        <CardHeader><CardTitle className="text-base">SLO e sinais operacionais</CardTitle></CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          Aguardando a primeira coleta desta empresa. Nenhuma conformidade é presumida sem dados.
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Alert>
        <ShieldCheck className="h-4 w-4" />
        <AlertTitle>Política técnica interna; não é SLO comercial</AlertTitle>
        <AlertDescription>
          Detecção interna baseada no último snapshot. Notificação externa não configurada; estes sinais não comprovam que uma pessoa foi avisada.
        </AlertDescription>
      </Alert>

      <Card>
        <CardHeader><CardTitle className="text-base">Objetivos técnicos avaliados</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          {policy.objectives.length === 0 ? (
            <p className="text-sm text-muted-foreground">Sem recursos mensuráveis nesta amostra.</p>
          ) : policy.objectives.map((objective) => (
            <div key={objective.key} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-sm">
              <div>
                <p className="font-medium">{objective.resourceId}</p>
                <p className="text-xs text-muted-foreground">{METRIC_LABEL[objective.metric]}</p>
              </div>
              <Badge variant={objective.status === "breached" ? "destructive" : "outline"}>
                {STATUS_LABEL[objective.status]}
              </Badge>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Sinais acionáveis</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          {policy.signals.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhum sinal detectado nesta amostra. Isso não substitui monitoramento externo.</p>
          ) : policy.signals.map((signal) => (
            <div key={signal.key} className="rounded-md border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <AlertTriangle className="h-4 w-4" />
                <Badge variant={signal.severity === "critical" ? "destructive" : "outline"}>{signal.severity === "critical" ? "Crítico" : "Atenção"}</Badge>
                <span className="text-sm font-medium">{signal.resourceType}: {signal.resourceId}</span>
              </div>
              <p className="mt-2 text-sm text-muted-foreground">{signal.action.description}</p>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
