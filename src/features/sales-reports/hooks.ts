import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { keepWithinCompany } from "@/features/keep-within-company";

import { getLateCharges, getSalesReport, salesReportKeys, type SalesReportParams } from "./api";

/** R27: juros e multas do período, 100 por vez. */
export function useLateChargesQuery(from: string, to: string) {
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  return useInfiniteQuery({
    queryKey: salesReportKeys.lateCharges(companyId, from, to),
    queryFn: ({ pageParam }) => getLateCharges({ from, to, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

/** Resumo de vendas do período; `enabled` só liga quando o período é válido. */
export function useSalesReportQuery(params: SalesReportParams, enabled: boolean) {
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  return useQuery({
    queryKey: salesReportKeys.summary(companyId, params),
    queryFn: () => getSalesReport(params),
    placeholderData: keepWithinCompany(companyId),
    enabled,
  });
}
