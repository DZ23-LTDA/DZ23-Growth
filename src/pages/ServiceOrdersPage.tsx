import { Link } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Button } from "@/components/ui/button";
import { CHECKLIST_TEMPLATES_PATH } from "@/features/service-orders/labels";
import { ServiceOrdersList } from "@/features/service-orders/ServiceOrdersList";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F5-E5 — `/dashboard/ordens-de-servico`: as ordens de serviço da empresa, com contadores por estado e filtros. O detalhe abre em
 * `/dashboard/ordens-de-servico/:id`. O acesso à tela é o de "ordens de serviço: ver" (o router, pela junção).
 */
export function ServiceOrdersPage() {
  usePageTitle("Ordens de serviço");
  return (
    <div className="space-y-4">
      <PageHeader
        title="Ordens de serviço"
        description="Abra a OS, registre fotos e horas, colha o aceite do cliente e fature."
        actions={<Button asChild variant="outline"><Link to={CHECKLIST_TEMPLATES_PATH}>Modelos de checklist</Link></Button>}
      />
      <ServiceOrdersList />
    </div>
  );
}
