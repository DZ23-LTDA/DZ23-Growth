import { useQuery } from "@tanstack/react-query";
import { probeAllPublicApis } from "@/services/public-apis/publicApis.service";

export function usePublicApisStatus(enabled = false) {
  return useQuery({
    queryKey: ["public", "apis", "status"],
    queryFn: probeAllPublicApis,
    enabled,
    staleTime: 1000 * 60 * 5,
  });
}
