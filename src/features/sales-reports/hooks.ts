import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { keepWithinCompany } from "@/features/keep-within-company";

import { getSalesReport, salesReportKeys, type SalesReportParams } from "./api";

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
