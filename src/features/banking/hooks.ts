import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";

import {
  completeBankConnection,
  createBankAccount,
  createTransfer,
  deactivateBankAccount,
  getBalances,
  linkConnectionAccounts,
  listAccountMovements,
  listBankAccounts,
  listBankConnections,
  revokeBankConnection,
  startBankConnection,
  syncBankConnection,
  updateBankAccount,
  type AccountLink,
  type BankAccountCreateBody,
  type BankAccountPatchBody,
  type ConnectionHolder,
  type TransferInput,
} from "./api";
import { bankingKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useBankingCompanyId(): string {
  return useTenant().tenant?.company?.id ?? "";
}

export function useBankAccounts(enabled = true) {
  const companyId = useBankingCompanyId();
  return useQuery({ queryKey: bankingKeys.accounts(companyId), queryFn: listBankAccounts, enabled });
}

/** Saldo de hoje por conta e o total. Sem data, o servidor usa o "hoje" do fuso da empresa. */
export function useBalances(enabled = true) {
  const companyId = useBankingCompanyId();
  return useQuery({ queryKey: bankingKeys.balances(companyId), queryFn: () => getBalances(), enabled });
}

export function useBankConnections(enabled = true) {
  const companyId = useBankingCompanyId();
  return useQuery({ queryKey: bankingKeys.connections(companyId), queryFn: listBankConnections, enabled });
}

export function useAccountMovements(accountId: string | null) {
  const companyId = useBankingCompanyId();
  return useQuery({
    queryKey: bankingKeys.movements(companyId, accountId ?? ""),
    queryFn: () => listAccountMovements(accountId as string),
    enabled: Boolean(accountId),
  });
}

/** Qualquer escrita aqui muda saldo, cartões ou conexões: recarrega o que é da empresa. */
function useRefreshBanking() {
  const queryClient = useQueryClient();
  const companyId = useBankingCompanyId();
  return () => queryClient.invalidateQueries({ queryKey: bankingKeys.all(companyId) });
}

export function useCreateBankAccount() {
  const refresh = useRefreshBanking();
  return useMutation({
    mutationFn: (input: { body: BankAccountCreateBody; key: string }) => createBankAccount(input.body, input.key),
    onSuccess: refresh,
  });
}

export function useUpdateBankAccount() {
  const refresh = useRefreshBanking();
  return useMutation({
    mutationFn: (input: { id: string; patch: BankAccountPatchBody }) => updateBankAccount(input.id, input.patch),
    onSuccess: refresh,
  });
}

export function useDeactivateBankAccount() {
  const refresh = useRefreshBanking();
  return useMutation({ mutationFn: (id: string) => deactivateBankAccount(id), onSuccess: refresh });
}

export function useCreateTransfer() {
  const refresh = useRefreshBanking();
  return useMutation({
    mutationFn: (input: { transfer: TransferInput; key: string }) => createTransfer(input.transfer, input.key),
    onSuccess: refresh,
  });
}

export function useStartBankConnection() {
  return useMutation({
    mutationFn: (input: { institutionId?: string; holder?: ConnectionHolder }) => startBankConnection(input),
  });
}

export function useCompleteBankConnection() {
  const refresh = useRefreshBanking();
  return useMutation({ mutationFn: completeBankConnection, onSuccess: refresh });
}

export function useLinkConnectionAccounts() {
  const refresh = useRefreshBanking();
  return useMutation({
    mutationFn: (input: { connectionId: string; links: AccountLink[] }) => linkConnectionAccounts(input.connectionId, input.links),
    onSuccess: refresh,
  });
}

export function useSyncBankConnection() {
  const refresh = useRefreshBanking();
  return useMutation({ mutationFn: syncBankConnection, onSuccess: refresh });
}

export function useRevokeBankConnection() {
  const refresh = useRefreshBanking();
  return useMutation({ mutationFn: revokeBankConnection, onSuccess: refresh });
}
