import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { lookupDdd } from "@/services/public-apis/ddd.service";
import type { DddInfo } from "@/types/publicApis";

export function useDddLookup(onSuccess?: (data: DddInfo) => void) {
  return useMutation<DddInfo, Error, string>({
    mutationFn: (ddd) => lookupDdd(ddd),
    onSuccess: (data) => onSuccess?.(data),
    onError: (err) => toast.error(err.message),
  });
}
