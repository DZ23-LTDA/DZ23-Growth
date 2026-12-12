import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useFiscalCompanyId } from "../hooks";

import { listGasReadings, listGasUnits, recordGasReading, saveGasUnit, type GasReadingInput, type GasUnitInput } from "./api";
import { gasKeys } from "./keys";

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
