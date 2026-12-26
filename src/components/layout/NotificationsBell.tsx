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
import { useMessagingAlerts } from "@/features/home/useMessagingAlerts";
import { useOperationsAlerts } from "@/features/home/useOperationsAlerts";
import { useReconciliationAlerts } from "@/features/reports/useReconciliationAlerts";
import { useScheduleAlerts } from "@/features/reports/useScheduleAlerts";

/** Preferências de notificação (não há central de avisos própria além dos avisos fiscais da F4). */
export const NOTIFICATIONS_ROUTE = "/dashboard/configuracoes?section=notificacoes";

/** O sino passa a listar avisos quando a primeira fonte deles entra (os avisos fiscais, na F4). */
const ALERTS_AVAILABLE_FROM: Phase = "F4";
/** F5-H3: os avisos de estoque, compras e caixa entram com a F5 (as telas de destino entram no menu na virada J1). */
const OPERATIONS_ALERTS_AVAILABLE_FROM: Phase = "F5";
/** F6-F3: o aviso de envio agendado de relatório suspenso (o dono do envio vê o motivo e o que fazer) entra com a F6. */
const REPORTS_ALERTS_AVAILABLE_FROM: Phase = "F6";
/** F7-B7: prazo da autorização na cobrança por WhatsApp, webhook pausado e (F7-FIX-K4F) pedido de IA sem resultado entram com a F7. */
const MESSAGING_ALERTS_AVAILABLE_FROM: Phase = "F7";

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

/** Um aviso do sino, de qualquer fonte (fiscal na F4; estoque, compras e caixa na F5). */
interface BellAlert {
  id: string;
  title: string;
  detail: string;
  to: string;
  actionLabel: string;
}

interface AlertsMenuState {
  alerts: readonly BellAlert[];
  loading: boolean;
  failed: readonly string[];
  refetch: () => void;
}

/** Cada aviso aparece UMA vez, mesmo que duas fontes mandem o mesmo id (o primeiro vale). */
function uniqueById(alerts: readonly BellAlert[]): BellAlert[] {
  const seen = new Set<string>();
  return alerts.filter((alert) => (seen.has(alert.id) ? false : (seen.add(alert.id), true)));
}

/**
 * F4-I7 — os avisos fiscais no sino: certificado que vence, notas rejeitadas e NF-e a manifestar, todos lidos do servidor.
 * Cada aviso aparece uma vez e leva ao lugar onde se resolve; "Preferências de notificação" continua no fim da lista.
 * Falha de leitura nunca vira "nenhum aviso".
 */
function FiscalAlertsMenu() {
  const state = useFiscalAlerts({ enabled: true });
  return <AlertsMenu state={state} />;
}

/**
 * F5-H3 — a partir da F5 o sino soma aos avisos fiscais os de estoque, compras e caixa (abaixo do mínimo, lote vencendo, pedido a
 * aprovar, nota sem entrada, turno longo, venda offline pendente, custo em alta). Cada fonte só é pedida a quem tem acesso a ela.
 */
function OperationsAlertsMenu({ phase }: { phase: Phase }) {
  const fiscal = useFiscalAlerts({ enabled: true });
  const operations = useOperationsAlerts({ enabled: true });
  const reports = useScheduleAlerts({ enabled: isAvailable(REPORTS_ALERTS_AVAILABLE_FROM, phase) });
  const reconciliation = useReconciliationAlerts({ enabled: isAvailable(REPORTS_ALERTS_AVAILABLE_FROM, phase) });
  const messaging = useMessagingAlerts({ enabled: isAvailable(MESSAGING_ALERTS_AVAILABLE_FROM, phase) });
  const alerts = uniqueById([...fiscal.alerts, ...operations.alerts, ...reports.alerts, ...reconciliation.alerts, ...messaging.alerts]);
  const state: AlertsMenuState = {
    alerts,
    loading: (fiscal.loading || operations.loading || reports.loading || reconciliation.loading || messaging.loading) && alerts.length === 0,
    failed: [...fiscal.failed, ...operations.failed, ...reports.failed, ...reconciliation.failed, ...messaging.failed],
    refetch: () => { fiscal.refetch(); operations.refetch(); reports.refetch(); reconciliation.refetch(); messaging.refetch(); },
  };
  return <AlertsMenu state={state} />;
}

function AlertsMenu({ state }: { state: AlertsMenuState }) {
  const { alerts, loading, failed, refetch } = state;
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
  if (!isAvailable(ALERTS_AVAILABLE_FROM, phase)) return <BellLink />;
  return isAvailable(OPERATIONS_ALERTS_AVAILABLE_FROM, phase) ? <OperationsAlertsMenu phase={phase} /> : <FiscalAlertsMenu />;
}
