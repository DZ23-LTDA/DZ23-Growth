import { useQuery } from "@tanstack/react-query";
import { listStates, listCitiesByState } from "@/services/public-apis/ibge.service";

export function useIbgeStates() {
  return useQuery({
    queryKey: ["public", "ibge", "states"],
    queryFn: listStates,
    staleTime: 1000 * 60 * 60 * 24,
  });
}

export function useIbgeCities(uf: string | undefined) {
  return useQuery({
    queryKey: ["public", "ibge", "cities", uf],
    queryFn: () => listCitiesByState(uf!),
    enabled: !!uf && /^[A-Za-z]{2}$/.test(uf),
    staleTime: 1000 * 60 * 60 * 24,
  });
}
