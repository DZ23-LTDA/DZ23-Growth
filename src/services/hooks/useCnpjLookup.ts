import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { lookupCnpj } from "@/services/public-apis/cnpj.service";
import type { CnpjLookupResult } from "@/types/publicApis";

/** F1-FIX3 item 9: andamento da consulta (consultando, achou, falhou). */
export type CnpjLookupStatus = "pending" | "success" | "error";

export interface UseCnpjLookupOptions {
  onStatusChange?: (status: CnpjLookupStatus, error?: Error) => void;
}

export function useCnpjLookup(onSuccess?: (data: CnpjLookupResult) => void, options: UseCnpjLookupOptions = {}) {
  return useMutation<CnpjLookupResult, Error, string>({
    mutationFn: (cnpj) => lookupCnpj(cnpj),
    onMutate: () => {
      options.onStatusChange?.("pending");
    },
    onSuccess: (data) => {
      toast.success("Dados encontrados");
      onSuccess?.(data);
      options.onStatusChange?.("success");
    },
    onError: (err) => {
      toast.error(err.message);
      options.onStatusChange?.("error", err);
    },
  });
}
