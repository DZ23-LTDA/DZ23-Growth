import { useQuery } from "@tanstack/react-query";
import { getCdi, getIpca, getSelic } from "@/services/public-apis/rates.service";

export function useRates() {
  return useQuery({
    queryKey: ["public-api", "rates"],
    queryFn: async () => {
      const [selic, ipca, cdi] = await Promise.all([
        getSelic().catch(() => null),
        getIpca().catch(() => null),
        getCdi().catch(() => null),
      ]);
      return { selic, ipca, cdi };
    },
    staleTime: 1000 * 60 * 60,
    retry: 1,
  });
}
