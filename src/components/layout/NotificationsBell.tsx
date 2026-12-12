import { Bell } from "lucide-react";
import { Link } from "react-router";

import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useFiscalAlerts } from "@/features/fiscal/hooks";

/** Preferências de notificação (não há central de avisos própria além dos avisos fiscais da F4). */
export const NOTIFICATIONS_ROUTE = "/dashboard/configuracoes?section=notificacoes";

/** O sino passa a listar avisos quando a primeira fonte deles entra (os avisos fiscais, na F4). */
const ALERTS_AVAILABLE_FROM: Phase = "F4";

const bellLabel = (count: number): string => (count === 0 ? "Notificações" : `Notificações, ${count} ${count === 1 ? "aviso" : "avisos"}`);

function BellIcon({ count }: { count: number }) {
  return (
    <>
      <Bell className="h-5 w-5" aria-hidden="true" />
      {count > 0 ? (
        <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground">
          {count}
        </span>
      ) : null}
    </>
  );
}

/** Antes da F4: o sino leva às preferências de notificação, como sempre. */
function BellLink() {
  return (
    <Button asChild variant="ghost" size="icon" className="shrink-0">
      <Link to={NOTIFICATIONS_ROUTE} aria-label="Notificações">
        <BellIcon count={0} />
      </Link>
    </Button>
  );
}

/**
 * F4-I7 — os avisos fiscais no sino: certificado que vence, notas rejeitadas e NF-e a manifestar, todos lidos do servidor.
 * Cada aviso aparece uma vez e leva ao lugar onde se resolve; "Preferências de notificação" continua no fim da lista.
 * Falha de leitura nunca vira "nenhum aviso".
 */
function AlertsMenu() {
  const { alerts, loading, failed, refetch } = useFiscalAlerts({ enabled: true });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative shrink-0" aria-label={bellLabel(alerts.length)}>
          <BellIcon count={alerts.length} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-2rem)]">
        <DropdownMenuLabel>Avisos</DropdownMenuLabel>
        {alerts.map((alert) => (
          <DropdownMenuItem key={alert.id} asChild className="min-h-11 items-start">
            <Link to={alert.to} className="flex flex-col items-start gap-0.5">
              <span className="text-sm font-medium">{alert.title}</span>
              <span className="text-xs text-muted-foreground">{alert.detail}</span>
              <span className="text-xs font-medium text-primary">{alert.actionLabel}</span>
            </Link>
          </DropdownMenuItem>
        ))}
        {loading ? <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">Buscando os avisos…</p> : null}
        {!loading && failed.length > 0 ? (
          <>
            <p role="alert" className="px-2 py-1.5 text-sm">Não foi possível ler os avisos de {failed.join(", ")}. Tente de novo.</p>
            <DropdownMenuItem className="min-h-11" onSelect={(event) => { event.preventDefault(); refetch(); }}>Tentar de novo</DropdownMenuItem>
          </>
        ) : null}
        {!loading && failed.length === 0 && alerts.length === 0 ? <p className="px-2 py-1.5 text-sm text-muted-foreground">Nenhum aviso agora.</p> : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild className="min-h-11">
          <Link to={NOTIFICATIONS_ROUTE}>Preferências de notificação</Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface NotificationsBellProps {
  /** Fase atual; só os testes mudam. */
  phase?: Phase;
}

export function NotificationsBell({ phase = CURRENT_PHASE }: NotificationsBellProps) {
  return isAvailable(ALERTS_AVAILABLE_FROM, phase) ? <AlertsMenu /> : <BellLink />;
}
