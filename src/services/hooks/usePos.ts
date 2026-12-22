/**
 * F5-L1 (ADR-0008 §8): dos ganchos do PDV antigo fica só a LEITURA das vendas (aba Avançado e relatórios). Abrir, fechar e
 * reabrir caixa, vender, cancelar, sangria, o painel calculado no navegador e o interruptor de "modo offline" saíram: o caixa
 * usa `features/pos/hooks` (API v2 em centavos) e a fila offline do IndexedDB.
 */
import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { posService } from "@/services/pos.service";

const useTid = () => useTenant().tenant.company.id;
const posKey = (tid: string) => ["pos", tid] as const;

export function usePosSales(options: { enabled?: boolean } = {}) {
  const tid = useTid();
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const queryKey = [...posKey(tid), "sales"] as const;
  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey: [...posKey(tid), "sales"], exact: true });
  }, [enabled, queryClient, tid]);
  return useQuery({
    enabled,
    queryKey,
    queryFn: () => posService.getSales(),
    placeholderData: [],
    select: (data) => (enabled ? data : []),
  });
}