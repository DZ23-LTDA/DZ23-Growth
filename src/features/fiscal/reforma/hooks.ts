import { useMutation, useQuery } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";
import { useFiscalCompanyId } from "../hooks";

import { listOperationRules, listSupplierTotals, simulateReformTaxes, type SupplierTotalsParams } from "./api";
import { reformaKeys } from "./keys";

/** AAAA-MM-DD de um dia que existe (a data digitada pela metade nunca vai ao servidor). */
function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Regras de operação vigentes NA DATA DO FATO simulada (o simulador escolhe uma). FIX-O13 (item 9): antes valia a data de hoje,
 * e a simulação de 2027 escolhia entre as regras de hoje. Data fora de AAAA-MM-DD (ou ausente) → `fallbackDay`, o dia da EMPRESA (`useBusinessDay`); sem ele a consulta fica desligada. Trocar a data
 * mantém a lista anterior na tela até a nova chegar (o formulário não some).
 */
export function useOperationRules(enabled: boolean, factDate: string | undefined, fallbackDay: string) {
  const companyId = useFiscalCompanyId();
  const on = factDate !== undefined && isIsoDate(factDate) ? factDate : fallbackDay;
  return useQuery({
    queryKey: reformaKeys.operationRules(companyId, on),
    queryFn: () => listOperationRules(on),
    placeholderData: (previous) => previous,
    staleTime: 60_000,
    retry: false,
    enabled: enabled && on !== "",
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
