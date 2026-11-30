import { AlertTriangle, CheckCircle2, CircleDashed, Key, Loader2, PlugZap, RefreshCw, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { STATUS_LABELS, type IntegrationStatus } from "@/types/integrations";
import { cn } from "@/lib/utils";

const STYLES: Record<IntegrationStatus, { className: string; Icon: React.ComponentType<{ className?: string }> }> = {
  not_connected: { className: "bg-secondary text-muted-foreground border-border", Icon: CircleDashed },
  connecting: { className: "bg-primary/10 text-primary border-primary/30", Icon: Loader2 },
  connected: { className: "bg-emerald-500/10 text-emerald-500 border-emerald-500/30", Icon: CheckCircle2 },
  expired: { className: "bg-amber-500/10 text-amber-500 border-amber-500/30", Icon: AlertTriangle },
  error: { className: "bg-destructive/10 text-destructive border-destructive/30", Icon: XCircle },
  requires_reconnect: { className: "bg-amber-500/10 text-amber-500 border-amber-500/30", Icon: RefreshCw },
  advanced_mode: { className: "bg-secondary text-foreground border-border", Icon: Key },
};

export function IntegrationStatusBadge({ status }: { status: IntegrationStatus }) {
  const { className, Icon } = STYLES[status] ?? { className: "", Icon: PlugZap };
  return (
    <Badge variant="outline" className={cn("gap-1.5 border font-medium", className)}>
      <Icon className={cn("h-3 w-3", status === "connecting" && "animate-spin")} />
      {STATUS_LABELS[status]}
    </Badge>
  );
}
