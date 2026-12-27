import { useQuery } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";
import { useBusinessDay } from "@/hooks/useBusinessDay";

import { addDays } from "./finance-answers";
import { operationsKeys } from "./keys";
import {
  getBelowMinimumCount,
  getCostAlerts,
  getEnterableNotesCount,
  getExpiryAlerts,
  getRecentNumberChanges,
  getPosOverview,
  getPurchaseCounters,
  getServiceOrderCounts,
  getServiceOrdersOpenedOn,
  getStaleEnterableNotesCount,
} from "./operations-api";
import { STALE_NOTE_DAYS } from "./stale-note-days";

const STALE_MS = 60_000;

/** Uma leitura do Início/sino: só pergunta com a empresa certa e quando a pessoa pode ver a fonte; sem nova tentativa automática. */
function useOperationsRead<T>(key: (companyId: string) => readonly unknown[], read: () => Promise<T>, enabled: boolean) {
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  return useQuery({
    queryKey: key(companyId),
    queryFn: read,
    enabled: enabled && companyId !== "",
    staleTime: STALE_MS,
    retry: false,
  });
}

export const useBelowMinimum = (enabled: boolean) => useOperationsRead(operationsKeys.belowMinimum, getBelowMinimumCount, enabled);
export const useExpiringLots = (enabled: boolean) => useOperationsRead(operationsKeys.expiry, () => getExpiryAlerts(1), enabled);
export const usePurchaseCounters = (enabled: boolean) => useOperationsRead(operationsKeys.purchaseCounters, getPurchaseCounters, enabled);
export const useEnterableNotes = (enabled: boolean) => useOperationsRead(operationsKeys.enterableNotes, getEnterableNotesCount, enabled);
export const useCostAlerts = (enabled: boolean) => useOperationsRead(operationsKeys.costAlerts, () => getCostAlerts(), enabled);
export const useRecentNumberChanges = (enabled: boolean) => useOperationsRead(operationsKeys.numberChanges, getRecentNumberChanges, enabled);
export const usePosOverview = (enabled: boolean) => useOperationsRead(operationsKeys.pos, getPosOverview, enabled);
export const useServiceOrderCounts = (enabled: boolean) => useOperationsRead(operationsKeys.serviceOrderCounts, getServiceOrderCounts, enabled);

/** OS abertas hoje: o dia vai na chave (virou a meia-noite, pergunta de novo). */
export function useServiceOrdersToday(enabled: boolean) {
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  // FUSO-TELAS: o dia é o da EMPRESA; sem o fuso lido (carregando ou erro) a consulta espera, nunca pergunta por um dia chutado.
  const today = useBusinessDay().today;
  return useQuery({
    queryKey: operationsKeys.serviceOrdersToday(companyId, today),
    queryFn: () => getServiceOrdersOpenedOn(today),
    enabled: enabled && companyId !== "" && today !== "",
    staleTime: STALE_MS,
    retry: false,
  });
}

/** Notas recebidas sem entrada há `STALE_NOTE_DAYS` dias ou mais (filtro de data; o total é do servidor). */
export function useStaleEnterableNotes(enabled: boolean) {
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  const today = useBusinessDay().today;
  const to = today ? addDays(today, -STALE_NOTE_DAYS) : "";
  return useQuery({
    queryKey: operationsKeys.staleNotes(companyId, to),
    queryFn: () => getStaleEnterableNotesCount(to),
    enabled: enabled && companyId !== "" && to !== "",
    staleTime: STALE_MS,
    retry: false,
  });
}
