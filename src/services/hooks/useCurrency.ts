import { useQuery } from "@tanstack/react-query";
import { fetchCurrencyRates } from "@/services/public-apis/currency.service";

export function useCurrencyRates(codes?: string[]) {
  return useQuery({
    queryKey: ["public", "currency", codes ?? "default"],
    queryFn: () => fetchCurrencyRates(codes),
    staleTime: 1000 * 60 * 30,
  });
}
