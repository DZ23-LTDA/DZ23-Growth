import { useAccess } from "@/features/access/useAccess";

import {
  useBelowMinimum,
  useCostAlerts,
  useExpiringLots,
  usePosOverview,
  usePurchaseCounters,
  useRecentNumberChanges,
  useStaleEnterableNotes,
} from "./operations-hooks";
import { buildOperationsAlerts, type OperationsAlert } from "./operationsAlerts";

export interface OperationsAlertsState {
  alerts: OperationsAlert[];
  /** Verdadeiro enquanto alguma fonte ainda não respondeu e não há aviso para mostrar. */
  loading: boolean;
  /** Fontes que falharam (nome curto): o sino diz que não conseguiu ler, nunca "sem avisos". */
  failed: string[];
  refetch: () => void;
}

/**
 * F5-H3 — os avisos de estoque, compras e caixa do sino, a partir do que o servidor conta. Cada fonte só é pedida a quem tem acesso
 * a ela (o servidor confere de novo) e só quando `enabled` (a partir da F5). Compartilha as leituras (e o cache) com os cartões do
 * Início: o mesmo número nunca é pedido duas vezes.
 */
export function useOperationsAlerts(options: { enabled: boolean }): OperationsAlertsState {
  const { can } = useAccess();
  const canInventory = options.enabled && can("inventory", "view");
  const canApprove = options.enabled && can("purchases", "view") && can("purchases", "approve");
  const canNotes = options.enabled && can("purchases", "view") && can("fiscal_received", "view");
  const canCosts = options.enabled && can("purchases", "view");
  const canPos = options.enabled && can("pos", "view");
  const canNumbers = options.enabled && can("inbox", "view") && can("inbox", "approve");

  const below = useBelowMinimum(canInventory);
  const expiring = useExpiringLots(canInventory);
  const counters = usePurchaseCounters(canApprove);
  const notes = useStaleEnterableNotes(canNotes);
  const costs = useCostAlerts(canCosts);
  const pos = usePosOverview(canPos);
  const numbers = useRecentNumberChanges(canNumbers);

  const oldest = pos.data?.openShifts.longOpen.items[0];
  const alerts = buildOperationsAlerts({
    belowMinimum: canInventory ? below.data ?? null : null,
    expiringLots: canInventory && expiring.data ? { count: expiring.data.count, first: expiring.data.alerts[0]?.title ?? null } : null,
    pendingApproval: canApprove ? counters.data?.aguardando_aprovacao ?? null : null,
    staleNotes: canNotes ? notes.data ?? null : null,
    // G-12 (triagem O9): o total é o `count` do servidor; a página (`items`) só dá o texto do mais novo.
    costAlerts: canCosts && costs.data ? { count: costs.data.count, first: costs.data.items[0]?.message ?? null } : null,
    longShifts: canPos && pos.data
      ? {
        count: pos.data.openShifts.longOpen.count,
        thresholdHours: pos.data.openShifts.longOpen.thresholdHours,
        oldest: oldest ? { terminalName: oldest.terminalName, operator: oldest.operator, hoursOpen: oldest.hoursOpen } : null,
      }
      : null,
    offlinePending: canPos && pos.data ? pos.data.offlinePending.count : null,
    offlineApprovals: canPos && pos.data ? pos.data.offlineApprovals?.count ?? null : null,
    offlineUnusual: canPos && pos.data ? pos.data.offlineUnusual?.count ?? null : null,
    numberChanges: canNumbers ? numbers.data ?? null : null,
  });

  const failed = [
    ...(canInventory && below.isError ? ["estoque"] : []),
    ...(canInventory && expiring.isError ? ["lotes"] : []),
    ...(canApprove && counters.isError ? ["pedidos de compra"] : []),
    ...(canNotes && notes.isError ? ["notas recebidas sem entrada"] : []),
    ...(canCosts && costs.isError ? ["custo de compra"] : []),
    ...(canPos && pos.isError ? ["caixa"] : []),
    ...(canNumbers && numbers.isError ? ["atendimento"] : []),
  ];
  const waiting = (enabled: boolean, query: { isPending: boolean; fetchStatus: string }) => enabled && query.isPending && query.fetchStatus !== "idle";
  const pending = waiting(canInventory, below) || waiting(canInventory, expiring) || waiting(canApprove, counters)
    || waiting(canNotes, notes) || waiting(canCosts, costs) || waiting(canPos, pos) || waiting(canNumbers, numbers);
  return {
    alerts,
    loading: pending && alerts.length === 0,
    failed,
    refetch: () => {
      if (canInventory) { void below.refetch(); void expiring.refetch(); }
      if (canApprove) void counters.refetch();
      if (canNotes) void notes.refetch();
      if (canCosts) void costs.refetch();
      if (canPos) void pos.refetch();
      if (canNumbers) void numbers.refetch();
    },
  };
}
