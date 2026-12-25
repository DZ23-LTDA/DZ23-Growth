import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { keepWithinCompany } from "@/features/keep-within-company";

import { fiscalKeys } from "../keys";
import { getYearEndPending, type YearEndParams } from "./api";

/** Só o resumo (uma venda por pedido): é o que o sino e a faixa leem, com a mesma chave (um pedido só). */
export const YEAR_END_SUMMARY: YearEndParams = { situation: "pendentes", limit: 1, offset: 0 };

/** R27-AVISO: relê no máximo uma vez por minuto; nada é enviado nem repetido. */
export function useYearEndPending(params: YearEndParams, options: { enabled: boolean }) {
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  return useQuery({
    queryKey: fiscalKeys.yearEndPending(companyId, params),
    queryFn: () => getYearEndPending(params),
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: options.enabled && companyId !== "",
  });
}