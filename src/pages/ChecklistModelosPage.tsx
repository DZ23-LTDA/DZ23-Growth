import { Link } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Button } from "@/components/ui/button";
import { AccessGate } from "@/features/access/AccessGate";
import { ChecklistTemplates } from "@/features/service-orders/ChecklistTemplates";
import { OS_PATH } from "@/features/service-orders/labels";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * FIX-O11C (REQ-F5-081) — `/dashboard/ordens-de-servico/modelos-de-checklist`: os modelos de checklist da ordem de serviço
 * (criar, editar, reordenar, desativar). Fica dentro das ordens de serviço, sem item no menu principal (DEC-63). A página só
 * monta o cabeçalho e o acesso (`service_orders: ver`, o mesmo da rota); quem decide quem grava é o servidor (`service_orders: editar`,
 * cadastro da empresa inteira).
 */
export function ChecklistModelosPage() {
  usePageTitle("Modelos de checklist");
  return (
    <div className="space-y-4">
      <PageHeader
        title="Modelos de checklist"
        description="As perguntas que a equipe responde na ordem de serviço, como a entrada do equipamento."
        actions={<Button asChild variant="outline"><Link to={OS_PATH}>Voltar às ordens de serviço</Link></Button>}
      />
      <AccessGate resource="service_orders">
        <ChecklistTemplates />
      </AccessGate>
    </div>
  );
}

export default ChecklistModelosPage;
