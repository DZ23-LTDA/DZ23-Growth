import { useQuery } from "@tanstack/react-query";
import { listBanks } from "@/services/public-apis/banks.service";

export function useBanks() {
  return useQuery({
    queryKey: ["public-api", "banks"],
    queryFn: listBanks,
    staleTime: 1000 * 60 * 60 * 24,
    retry: 1,
  });
}
