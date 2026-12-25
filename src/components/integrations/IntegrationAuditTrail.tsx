import { History } from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import type { IntegrationAuditEvent } from "@/types/integrations";

interface Props {
  events: IntegrationAuditEvent[];
}

export function IntegrationAuditTrail({ events }: Props) {
  const companyZone = useCompanyZone();
  if (!events.length) {
    return (
      <div className="rounded-lg border border-dashed border-border bg-secondary/30 px-4 py-6 text-center text-sm text-muted-foreground">
        <History className="mx-auto mb-2 h-5 w-5" />
        Nenhum evento ainda. As ações desta integração aparecerão aqui.
      </div>
    );
  }
  return (
    <ol className="space-y-2">
      {events.map((e) => (
        <li key={e.id} className="flex items-start justify-between gap-3 rounded-md border border-border bg-card px-3 py-2 text-sm">
          <div>
            <p className="font-medium">{e.message}</p>
            <p className="text-xs text-muted-foreground">{e.actor ?? "sistema"} · {e.kind.replace(/_/g, " ")}</p>
          </div>
          <time className="text-xs text-muted-foreground" dateTime={e.at}>
            {formatInstant(e.at, companyZone, "completo")}
          </time>
        </li>
      ))}
    </ol>
  );
}
