import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useApiEvents, useRecordLocalApiEvent } from "@/services/hooks/useDeveloper";
import type { DeveloperEnvironment } from "@/types/developer";
import { CopyButton, JsonViewer } from "../_shared";
import { ENVIRONMENT_NAME } from "../_shared-constants";

export function EventsTab() {
  const { data: events = [] } = useApiEvents();
  const recordLocalEvent = useRecordLocalApiEvent();
  const [environment, setEnvironment] = useState<DeveloperEnvironment>("sandbox");
  return (
    <div className="space-y-3">
      <div className="w-48"><Select value={environment} onValueChange={(value: DeveloperEnvironment) => setEnvironment(value)}><SelectTrigger aria-label="Tipo de evento de teste"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="sandbox">{ENVIRONMENT_NAME.sandbox}</SelectItem><SelectItem value="production">{ENVIRONMENT_NAME.production}</SelectItem></SelectContent></Select></div>
      <div className="grid gap-3 md:grid-cols-2">
      {events.map((ev) => {
        const sample = { id: "ev_demo", event: ev.name, createdAt: new Date().toISOString(), data: {} };
        return (
          <Card key={ev.name}>
            <CardHeader className="space-y-1">
              <CardTitle className="text-base"><code>{ev.name}</code></CardTitle>
              <div className="text-xs text-muted-foreground">{ev.description} · {ev.module}</div>
            </CardHeader>
            <CardContent className="space-y-2">
              <JsonViewer value={sample} />
              <div className="flex gap-2">
                <CopyButton value={JSON.stringify(sample, null, 2)} label="Copiar exemplo" />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={recordLocalEvent.isPending}
                  onClick={async () => {
                    const r = await recordLocalEvent.mutateAsync({ event: ev.name, environment });
                    toast.success(`Evento entregue a ${r.length} webhook(s)`);
                  }}
                >
                  Disparar evento de teste
                </Button>
              </div>
            </CardContent>
          </Card>
        );
      })}
      </div>
    </div>
  );
}
import { useState } from "react";
