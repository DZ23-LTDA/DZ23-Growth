import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCatalogItems } from "@/features/catalog/hooks";

import { useFiscalCompanyId } from "../hooks";

import { listGasReadings, listGasUnits, recordGasReading, saveGasUnit, type GasReadingInput, type GasUnitInput } from "./api";
import { gasKeys } from "./keys";

/**
 * F4-M9: o item que a unidade fatura é um PRODUTO do catálogo (o gás é mercadoria): a NFGas leva a origem da mercadoria do item
 * (det.imposto.orig, MOC NFGas 1.00g), que só o cadastro de produto tem.
 */
export function useGasProducts(enabled = true) {
  return useCatalogItems({ type: "produto", active: true, pageSize: 100 }, { enabled });
}

export function useGasUnits(enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: gasKeys.units(companyId), queryFn: listGasUnits, enabled, retry: false });
}

export function useGasReadings(unitId: string | null) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: gasKeys.readings(companyId, unitId ?? ""), queryFn: () => listGasReadings(unitId!), enabled: unitId !== null, retry: false });
}

/** Depois de gravar (ou de falhar sem saber), o cadastro e as leituras são lidos de novo: a tela nunca fica com a versão velha. */
function useRefreshGas() {
  const companyId = useFiscalCompanyId();
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: gasKeys.all(companyId) });
}

export function useSaveGasUnit() {
  const refresh = useRefreshGas();
  return useMutation({ mutationFn: (input: { contractId: string; body: GasUnitInput }) => saveGasUnit(input.contractId, input.body), onSettled: refresh });
}

export function useRecordGasReading(unitId: string) {
  const refresh = useRefreshGas();
  return useMutation({ mutationFn: (input: GasReadingInput) => recordGasReading(unitId, input), onSettled: refresh });
}
