import { useQuery } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";

import { getBalances, getCashFlow, getOverdueReceivables } from "./api";
import { MONTH_WINDOW_DAYS, addDays } from "./finance-answers";
import { homeKeys } from "./keys";

const STALE_MS = 60_000;

/** Saldo por conta até hoje. `enabled` falso (sem acesso às contas) não pergunta nada ao servidor. */
export function useHomeBalances(companyId: string, enabled: boolean) {
  return useQuery({
    queryKey: homeKeys.balances(companyId),
    queryFn: () => getBalances(),
    enabled: enabled && companyId !== "",
    staleTime: STALE_MS,
    retry: false,
  });
}

/**
 * O "hoje" da empresa: o `asOf` dos saldos (fuso da empresa, decidido pelo servidor). Sem acesso às contas ou sem nenhuma conta,
 * vale o dia da empresa lido do fuso dela (`businessDay`, de `useBusinessDay().today`). `null` enquanto os saldos ou o fuso ainda
 * carregam, ou se o fuso deu erro: o fluxo espera, para pedir o intervalo certo (nunca um dia de Brasília por chute).
 */
export function homeToday(balancesEnabled: boolean, balances: { isPending: boolean; data?: { accounts: Array<{ asOf: string }> } }, businessDay: string): string | null {
  if (!balancesEnabled) return businessDay || null;
  if (balances.isPending) return null;
  return balances.data?.accounts[0]?.asOf ?? (businessDay || null);
}
/** Fluxo diário de hoje a 29 dias depois (cobre as janelas de 7 e de 30 dias). */
export function useHomeSoon(companyId: string, today: string | null, enabled: boolean) {
  const params = { from: today ?? "", to: today ? addDays(today, MONTH_WINDOW_DAYS - 1) : "", granularity: "dia" as const };
  return useQuery({
    queryKey: homeKeys.cashFlow(companyId, params),
    queryFn: () => getCashFlow(params),
    enabled: enabled && companyId !== "" && today !== null,
    placeholderData: keepWithinCompany(companyId),
    staleTime: STALE_MS,
    retry: false,
  });
}

/** Fluxo do mês de hoje (uma linha): resultado do mês e saldo previsto no fim. */
export function useHomeMonth(companyId: string, today: string | null, enabled: boolean) {
  const month = today ? today.slice(0, 7) : "";
  const params = { from: month, to: month, granularity: "mes" as const };
  return useQuery({
    queryKey: homeKeys.cashFlow(companyId, params),
    queryFn: () => getCashFlow(params),
    enabled: enabled && companyId !== "" && today !== null,
    placeholderData: keepWithinCompany(companyId),
    staleTime: STALE_MS,
    retry: false,
  });
}

/** As cinco contas a receber vencidas mais antigas, com o total atrasado do filtro. */
export function useHomeOverdue(companyId: string, enabled: boolean) {
  return useQuery({
    queryKey: homeKeys.overdue(companyId),
    queryFn: getOverdueReceivables,
    enabled: enabled && companyId !== "",
    placeholderData: keepWithinCompany(companyId),
    staleTime: STALE_MS,
    retry: false,
  });
}
