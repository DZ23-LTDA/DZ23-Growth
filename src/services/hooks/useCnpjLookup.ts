import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { lookupCnpj } from "@/services/public-apis/cnpj.service";
import type { CnpjLookupResult } from "@/types/publicApis";

export function useCnpjLookup(onSuccess?: (data: CnpjLookupResult) => void) {
  return useMutation<CnpjLookupResult, Error, string>({
    mutationFn: (cnpj) => lookupCnpj(cnpj),
    onSuccess: (data) => {
      toast.success("Dados encontrados");
      onSuccess?.(data);
    },
    onError: (err) => toast.error(err.message),
  });
}
