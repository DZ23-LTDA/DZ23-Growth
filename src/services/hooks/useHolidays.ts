import { skipToken, useQuery } from "@tanstack/react-query";
import { listHolidays } from "@/services/public-apis/holidays.service";

/** `null` = o ano ainda não é conhecido (fuso da empresa a caminho): nada é pedido. */
export function useHolidays(year: number | null) {
  return useQuery({
    queryKey: ["public-api", "holidays", year],
    queryFn: year === null ? skipToken : () => listHolidays(year),
    staleTime: 1000 * 60 * 60 * 24,
    retry: 1,
  });
}
