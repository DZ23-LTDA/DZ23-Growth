import { Navigate, useLocation } from "react-router";

import { salesFormHref } from "@/features/sales/openSalesForm";
import { NEW_RECORD_PARAM, RECORD_PARAM } from "@/features/search/useRecordFromUrl";

/**
 * F2-I4 — a tela antiga de contratos (recurso `contracts` em JSON genérico) saiu: os contratos
 * recorrentes moram na aba Contratos de Vendas (F2-G5, `/api/sales/contracts`). Esta página só
 * redireciona, para que links, favoritos, a busca (`?registro=`) e o atalho N K (`?novo=1`) antigos
 * continuem funcionando:
 * - `/dashboard/contratos` → `/dashboard/vendas?aba=contratos`;
 * - `?registro=<id>` → `/dashboard/vendas?aba=contratos&contrato=<id>` (mesmo id, cópia da E3);
 * - `?novo=1` → formulário único no modo contrato (`/dashboard/vendas/novo?novo=contrato`).
 */
function contractsRedirectTarget(search: string): string {
  const params = new URLSearchParams(search);
  if (params.get(NEW_RECORD_PARAM)) return salesFormHref("recorrente");
  const target = new URLSearchParams({ aba: "contratos" });
  const id = params.get(RECORD_PARAM);
  if (id) target.set("contrato", id);
  return `/dashboard/vendas?${target.toString()}`;
}

export function ContractsPage() {
  const location = useLocation();
  return <Navigate to={contractsRedirectTarget(location.search)} replace />;
}

export default ContractsPage;
