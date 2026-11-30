import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { lookupCep } from "@/services/public-apis/cep.service";
import type { AddressLookupResult } from "@/types/publicApis";

export function useCepLookup(onSuccess?: (data: AddressLookupResult) => void) {
  return useMutation<AddressLookupResult, Error, string>({
    mutationFn: (cep) => lookupCep(cep),
    onSuccess: (data) => {
      toast.success(`Endereço encontrado (${data.provider})`);
      onSuccess?.(data);
    },
    onError: (err) => toast.error(err.message),
  });
}
