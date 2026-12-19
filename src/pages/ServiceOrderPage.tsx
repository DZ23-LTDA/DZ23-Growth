import { useParams } from "react-router";

import { ScreenState } from "@/components/ds/ScreenState";
import { OS_PATH } from "@/features/service-orders/labels";
import { ServiceOrderDetail } from "@/features/service-orders/ServiceOrderDetail";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F5-E5 — `/dashboard/ordens-de-servico/:id`: o detalhe da ordem de serviço (resumo, itens, checklist, fotos, horas, aceite,
 * faturamento e linha do tempo). A lista, a agenda e o faturamento apontam para cá.
 */
export function ServiceOrderPage() {
  usePageTitle("Ordem de serviço");
  const { id } = useParams();
  if (!id) {
    return (
      <ScreenState
        kind="empty"
        headingLevel="h1"
        title="Ordem de serviço não encontrada"
        description="O endereço não tem o identificador da OS."
        action={{ label: "Voltar para as ordens de serviço", to: OS_PATH }}
      />
    );
  }
  return <ServiceOrderDetail id={id} />;
}
