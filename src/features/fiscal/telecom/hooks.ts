import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCatalogItems } from "@/features/catalog/hooks";

import { useFiscalCompanyId } from "../hooks";

import { listNfcomProfiles, listNfcomSubscribers, saveNfcomProfile, saveNfcomSubscriber, type NfcomProfileInput, type NfcomSubscriberInput } from "./api";
import { telecomKeys } from "./keys";

export function useNfcomProfiles(enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: telecomKeys.profiles(companyId), queryFn: listNfcomProfiles, enabled, retry: false });
}

export function useNfcomSubscribers(enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: telecomKeys.subscribers(companyId), queryFn: listNfcomSubscribers, enabled, retry: false });
}

/** Serviços do catálogo (o perfil da NFCom é por serviço). Só os ativos, até a primeira centena. */
export function useServiceItems(enabled = true) {
  return useCatalogItems({ type: "servico", active: true, pageSize: 100 }, { enabled });
}

/** Depois de gravar (ou de falhar por versão), o cadastro é lido de novo: a tela nunca fica com a versão velha. */
function useRefreshTelecom() {
  const companyId = useFiscalCompanyId();
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: telecomKeys.all(companyId) });
}

export function useSaveNfcomProfile() {
  const refresh = useRefreshTelecom();
  return useMutation({ mutationFn: (input: { productId: string; body: NfcomProfileInput }) => saveNfcomProfile(input.productId, input.body), onSettled: refresh });
}

export function useSaveNfcomSubscriber() {
  const refresh = useRefreshTelecom();
  return useMutation({ mutationFn: (input: { contractId: string; body: NfcomSubscriberInput }) => saveNfcomSubscriber(input.contractId, input.body), onSettled: refresh });
}
