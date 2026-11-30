import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CircleSlash, HelpCircle, Plug, XCircle } from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useIntegrationConnections } from "@/services/integration-connections.service";
import { buildIntegrationsHealth } from "@/services/integrations-health";
import { observabilityService } from "@/services/observability.service";
import { WhatsAppRuntimeApiClient } from "@/services/whatsapp-runtime-api-client";

import type { IntegrationHealthItem, IntegrationHealthStatus } from "@/services/integrations-health";

const GROUP_LABEL = {
  // Not "Canais de atendimento": the panel already has an "Atendimento" section,
  // and two near-identical headings are noise when navigating by heading.
  channels: "Canais de mensagens",
  sofia: "Sofia",
  connectors: "Aplicativos conectados",
} as const;

/** Icon plus wording: status is never carried by colour alone. */
const STATUS_META: Record<IntegrationHealthStatus, { label: string; Icon: typeof CheckCircle2; className: string }> = {
  operational: { label: "Funcionando", Icon: CheckCircle2, className: "text-emerald-600 dark:text-emerald-400" },
  attention: { label: "Requer atenção", Icon: AlertTriangle, className: "text-amber-600 dark:text-amber-400" },
  down: { label: "Fora do ar", Icon: XCircle, className: "text-destructive" },
  not_configured: { label: "Não configurado", Icon: CircleSlash, className: "text-muted-foreground" },
  unknown: { label: "Não verificado", Icon: HelpCircle, className: "text-muted-foreground" },
};

export function IntegrationsHealth() {
  const connections = useIntegrationConnections();
  const whatsapp = useQuery({
    queryKey: ["dashboard", "health", "whatsapp"],
    queryFn: () => WhatsAppRuntimeApiClient.getStatus(),
    staleTime: 60_000,
    retry: false,
  });
  const sofia = useQuery({
    queryKey: ["dashboard", "health", "sofia"],
    queryFn: () => observabilityService.sofiaSnapshot(),
    staleTime: 60_000,
    retry: false,
  });

  const loading = connections.isLoading || whatsapp.isLoading || sofia.isLoading;
  const view = buildIntegrationsHealth({
    whatsapp: whatsapp.data,
    sofia: sofia.data,
    connections: connections.data,
  });
  const needsAttention = view.counts.attention + view.counts.down;

  return (
    <Card className="rounded-xl" aria-labelledby="integrations-health-title">
      <CardHeader>
        <CardTitle id="integrations-health-title" className="flex items-center gap-2 text-base">
          <Plug className="h-4 w-4 text-primary" aria-hidden="true" /> Saúde das integrações
        </CardTitle>
        {!loading ? (
          <p className="text-sm text-muted-foreground">
            {needsAttention === 0
              ? "Tudo o que está conectado respondeu na última verificação."
              : `${needsAttention} ${needsAttention === 1 ? "integração precisa" : "integrações precisam"} da sua atenção.`}
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-5">
        {loading ? (
          <div className="space-y-2" role="status" aria-label="Verificando as integrações">
            <Skeleton className="h-12 w-full rounded" />
            <Skeleton className="h-12 w-full rounded" />
            <Skeleton className="h-12 w-full rounded" />
          </div>
        ) : (
          (["channels", "sofia", "connectors"] as const).map((group) => {
            const items = view.items.filter((item) => item.group === group);
            if (items.length === 0) return null;
            return (
              <section key={group} aria-labelledby={`integrations-health-${group}`}>
                <h3 id={`integrations-health-${group}`} className="mb-2 text-sm font-medium">
                  {GROUP_LABEL[group]}
                </h3>
                <ul className="space-y-2">
                  {items.map((item) => <HealthRow key={item.key} item={item} />)}
                </ul>
              </section>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

function HealthRow({ item }: { item: IntegrationHealthItem }) {
  const meta = STATUS_META[item.status];
  const Icon = meta.Icon;
  return (
    <li className="flex items-start gap-3 rounded-lg border p-3">
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${meta.className}`} aria-hidden="true" />
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium">
          {item.name} <span className="font-normal text-muted-foreground">— {meta.label}</span>
        </p>
        <p className="break-words text-sm text-muted-foreground">{item.detail}</p>
      </div>
    </li>
  );
}
