import { useMutation, useQuery } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";
import { hojeLocal } from "@/lib/date-br";

import { useFiscalCompanyId } from "../hooks";

import { listOperationRules, listSupplierTotals, simulateReformTaxes, type SupplierTotalsParams } from "./api";
import { reformaKeys } from "./keys";

/** Regras de operação vigentes (o simulador escolhe uma). */
export function useOperationRules(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: reformaKeys.operationRules(companyId),
    queryFn: () => listOperationRules(hojeLocal()),
    staleTime: 60_000,
    retry: false,
    enabled,
  });
}

/** IBS/CBS das recebidas por fornecedor no período (soma do servidor); só pede quando a pessoa pode ver as recebidas. */
export function useSupplierTotals(params: SupplierTotalsParams, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: reformaKeys.suppliers(companyId, params),
    queryFn: () => listSupplierTotals(params),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled,
  });
}

/** Simulação de um item: o servidor calcula e devolve a regra e a fonte de cada alíquota; nada é gravado. */
export function useReformaSimulation() {
  return useMutation({ mutationFn: simulateReformTaxes });
}
