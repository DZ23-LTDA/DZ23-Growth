import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { financeKeys } from "@/features/finance/keys";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useTenant } from "@/hooks/useTenant";

import {
  cancelCharge,
  cancelMandate,
  createCharge,
  getContractMandate,
  getInstallmentDunning,
  listChargeableInstallments,
  listCharges,
  getChargeAvailability,
  listStoppedNotices,
  listUnappliedPayments,
  AVAILABILITY_OF_KIND,
  refreshCharge,
  reissueCharge,
  requestMandate,
  resolveUnappliedPayment,
  retryNotice,
  retryRefund,
  setInstallmentDunningPaused,
  type ChargeKind,
  type ChargeListItem,
  type ChargeListParams,
  type ChargeView,
  type CreateChargeInput,
  type ResolveUnappliedBody,
} from "./api";
import { chargeKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useChargesCompanyId(): string {
  return useTenant().tenant?.company?.id ?? "";
}

export function useCharges(params: ChargeListParams, enabled = true) {
  const companyId = useChargesCompanyId();
  return useQuery({
    queryKey: chargeKeys.list(companyId, params),
    queryFn: () => listCharges(params),
    placeholderData: keepWithinCompany(companyId),
    enabled,
  });
}

/** Pede de novo tudo o que é do Financeiro (parcelas, totais, detalhes): o servidor é a verdade. */
function useInvalidateFinance() {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  return () => client.invalidateQueries({ queryKey: financeKeys.all(companyId) });
}

function useInvalidateCharges() {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  return () => client.invalidateQueries({ queryKey: chargeKeys.all(companyId) });
}

/**
 * A baixa vem do aviso do provedor (E5), não da tela. Quando a lista mostra, pela primeira vez, uma
 * cobrança que passou a "paga", a parcela do Financeiro (I1) está desatualizada: revalida o cache dele.
 * A primeira leitura só anota o que já estava paga (abrir a tela não revalida o Financeiro à toa).
 */
export function usePaidChargesSync(items: readonly ChargeListItem[] | undefined): void {
  const invalidateFinance = useInvalidateFinance();
  const known = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    if (!items) return;
    const current = new Map(items.map((item) => [item.id, item.status]));
    const before = known.current;
    known.current = current;
    if (!before) return;
    const becamePaid = items.some((item) => item.status === "paga" && before.has(item.id) && before.get(item.id) !== "paga");
    if (becamePaid) void invalidateFinance();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reage só à lista; a função de revalidar é estável o bastante
  }, [items]);
}

export function useRefreshCharge() {
  const invalidateCharges = useInvalidateCharges();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (id: string) => refreshCharge(id),
    onSuccess: (charge) => {
      void invalidateCharges();
      if (charge.status === "paga") void invalidateFinance();
    },
  });
}

export interface RefreshAllResult {
  checked: number;
  paid: number;
  changed: number;
  failed: number;
}

/**
 * "Atualizar situação" da lista: consulta o provedor de cada cobrança ainda viva (uma de cada vez, até
 * `limit`), devolve quantas mudaram e quantas viraram "paga", e só no fim pede a lista de novo. Se alguma
 * foi paga, o Financeiro (parcela, totais) também é revalidado. Uma falha não para as outras.
 */
export function useRefreshAll() {
  const invalidateCharges = useInvalidateCharges();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: async (input: { charges: readonly ChargeListItem[]; limit?: number; onProgress?: (done: number, total: number) => void }): Promise<RefreshAllResult> => {
      const targets = input.charges.filter((charge) => charge.status === "ativa" || charge.status === "criando").slice(0, input.limit ?? 25);
      const result: RefreshAllResult = { checked: 0, paid: 0, changed: 0, failed: 0 };
      for (const [index, charge] of targets.entries()) {
        try {
          const next = await refreshCharge(charge.id);
          result.checked += 1;
          if (next.status !== charge.status) result.changed += 1;
          if (next.status === "paga") result.paid += 1;
        } catch {
          result.failed += 1;
        }
        input.onProgress?.(index + 1, targets.length);
      }
      return result;
    },
    onSettled: (result) => {
      void invalidateCharges();
      if (result && result.paid > 0) void invalidateFinance();
    },
  });
}

export function useCreateCharge() {
  const invalidateCharges = useInvalidateCharges();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: CreateChargeInput & { installmentId: string }) => createCharge(input.installmentId, input),
    onSuccess: () => {
      void invalidateCharges();
      void invalidateFinance();
    },
  });
}

export function useCancelCharge() {
  const invalidateCharges = useInvalidateCharges();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: { id: string; reason: string }) => cancelCharge(input.id, input.reason),
    onSuccess: () => {
      void invalidateCharges();
      void invalidateFinance();
    },
  });
}

export function useReissueCharge() {
  const invalidateCharges = useInvalidateCharges();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: { id: string; dueDate: string; idempotencyKey: string }) => reissueCharge(input.id, input),
    onSuccess: () => {
      void invalidateCharges();
      void invalidateFinance();
    },
  });
}

/* ---------------------------------- régua ---------------------------------- */

export function useInstallmentDunning(installmentId: string, enabled = true) {
  const companyId = useChargesCompanyId();
  return useQuery({ queryKey: chargeKeys.dunning(companyId, installmentId), queryFn: () => getInstallmentDunning(installmentId), enabled, retry: false });
}

export function usePauseDunning(installmentId: string) {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (paused: boolean) => setInstallmentDunningPaused(installmentId, paused),
    onSuccess: (data) => {
      client.setQueryData(chargeKeys.dunning(companyId, installmentId), data);
      void invalidateFinance();
    },
  });
}

/* ---------------------------------- pagamentos sem título ---------------------------------- */

export function useUnappliedPayments(enabled = true) {
  const companyId = useChargesCompanyId();
  return useQuery({ queryKey: chargeKeys.unapplied(companyId), queryFn: () => listUnappliedPayments("pendente"), enabled });
}

export function useResolveUnapplied() {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: { id: string } & ResolveUnappliedBody) => {
      const { id, ...body } = input;
      return resolveUnappliedPayment(id, body);
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: chargeKeys.unapplied(companyId) });
      void client.invalidateQueries({ queryKey: chargeKeys.all(companyId) });
      void invalidateFinance();
    },
  });
}

/* ---------------------------------- avisos de pagamento sem baixa ---------------------------------- */

export function useStoppedNotices(enabled = true) {
  const companyId = useChargesCompanyId();
  return useQuery({ queryKey: chargeKeys.stoppedNotices(companyId), queryFn: listStoppedNotices, enabled, retry: false, staleTime: 60_000 });
}

function useNoticeMutation<Input, Result>(mutationFn: (input: Input) => Promise<Result>) {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: chargeKeys.all(companyId) });
      void invalidateFinance();
    },
  });
}

export const useRetryNotice = () => useNoticeMutation(retryNotice);
export const useRetryRefund = () => useNoticeMutation(retryRefund);

/* ---------------------------------- Pix Automático ---------------------------------- */

export function useContractMandate(contractId: string, enabled = true) {
  const companyId = useChargesCompanyId();
  return useQuery({ queryKey: chargeKeys.mandate(companyId, contractId), queryFn: () => getContractMandate(contractId), enabled });
}

export function useRequestMandate(contractId: string) {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  return useMutation({
    mutationFn: (input: { maxAmountCents?: number; idempotencyKey: string }) => requestMandate(contractId, input),
    onSuccess: (mandate) => client.setQueryData(chargeKeys.mandate(companyId, contractId), mandate),
  });
}

export function useCancelMandate(contractId: string) {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  return useMutation({
    mutationFn: (input: { id: string; reason: string }) => cancelMandate(input.id, input.reason),
    onSuccess: (mandate) => client.setQueryData(chargeKeys.mandate(companyId, contractId), mandate),
  });
}

/* ---------------------------------- escolha da cobrança ---------------------------------- */

export function useChargeableInstallments(q: string, enabled = true) {
  const companyId = useChargesCompanyId();
  return useQuery({ queryKey: chargeKeys.chargeable(companyId, q), queryFn: () => listChargeableInstallments(q), enabled, placeholderData: keepWithinCompany(companyId) });
}

/**
 * Tipos de cobrança sem provedor ("Pronto, aguardando credencial"): os que `GET /api/finance/charges/availability`
 * diz estarem sem credencial (basta `charges.view`) e os que o servidor recusou com 503 nesta sessão (`markKindPending`).
 */
export function usePendingKinds(enabled: boolean): { pending: ReadonlySet<ChargeKind>; declared: ReadonlySet<ChargeKind>; markPending: (kind: ChargeKind) => void } {
  const client = useQueryClient();
  const companyId = useChargesCompanyId();
  const availability = useQuery({ queryKey: chargeKeys.availability(companyId), queryFn: getChargeAvailability, enabled, staleTime: 60_000, retry: false });
  const learned = useQuery({ queryKey: chargeKeys.pendingKinds(companyId), queryFn: (): ChargeKind[] => [], initialData: [] as ChargeKind[], staleTime: Number.POSITIVE_INFINITY, gcTime: Number.POSITIVE_INFINITY });
  const declared = new Set<ChargeKind>();
  if (availability.data) {
    for (const [kind, field] of Object.entries(AVAILABILITY_OF_KIND) as Array<[ChargeKind, keyof typeof availability.data]>) if (availability.data[field] === false) declared.add(kind);
  }
  const pending = new Set<ChargeKind>([...(learned.data ?? []), ...declared]);
  return {
    pending,
    declared,
    markPending: (kind) => client.setQueryData<ChargeKind[]>(chargeKeys.pendingKinds(companyId), (current) => [...new Set([...(current ?? []), kind])]),
  };
}

export type { ChargeView };
