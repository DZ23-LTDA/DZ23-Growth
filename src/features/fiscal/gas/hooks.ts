import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { useCatalogItem, useCatalogItems } from "@/features/catalog/hooks";

import { useFiscalCompanyId } from "../hooks";

import { listGasReadings, listGasUnits, recordGasReading, saveGasUnit, type GasReadingInput, type GasUnitInput } from "./api";
import { gasKeys } from "./keys";

const GAS_PRODUCTS_PAGE = 100;

/**
 * F4-M9: o item que a unidade fatura é um PRODUTO do catálogo (o gás é mercadoria): a NFGas leva a origem da mercadoria do item
 * (det.imposto.orig, MOC NFGas 1.00g), que só o cadastro de produto tem.
 */
function useGasProducts() {
  const { can } = useAccess();
  return useCatalogItems({ type: "produto", active: true, pageSize: GAS_PRODUCTS_PAGE }, { enabled: can("products") });
}

export interface GasProductOption {
  id: string;
  name: string;
}

/**
 * FIX-O15 (8c): opções do seletor do produto da unidade. A lista traz só a primeira página (100); o produto ATUAL da unidade em edição,
 * quando não está nela, é lido pelo id e entra como opção — o seletor nunca perde o valor gravado. Se o item atual não é produto
 * (cadastro antigo com serviço), a opção diz que precisa trocar: o servidor recusa serviço (422 GAS_PRODUCT_NOT_GOODS).
 */
export function useGasProductOptions(currentProductId: string | null) {
  const products = useGasProducts();
  const listed = products.data?.items ?? [];
  const missing = currentProductId !== null && products.isSuccess && !listed.some((item) => item.id === currentProductId);
  const current = useCatalogItem(missing ? currentProductId : null);
  const currentItem = current.data?.item;
  const currentName = currentItem?.name ?? "Produto atual da unidade";
  const extra: GasProductOption[] = missing && currentProductId !== null
    ? [{ id: currentProductId, name: currentItem && currentItem.type !== "produto" ? `${currentName} (não é produto: escolha o produto do gás)` : currentName }]
    : [];
  const options: GasProductOption[] = [...extra, ...listed.map((item) => ({ id: item.id, name: item.name }))];
  return { products, options };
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
