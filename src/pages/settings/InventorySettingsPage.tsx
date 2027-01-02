import { PageHeader } from "@/components/ds/PageHeader";
import { AccessGate } from "@/features/access/AccessGate";
import { useAccess } from "@/features/access/useAccess";
import { InventorySettingsForm } from "@/features/inventory/InventorySettingsForm";
import { LocationsSettings } from "@/features/inventory/LocationsSettings";
import { PendingSaleOutputs } from "@/features/inventory/PendingSaleOutputs";
import { PendingSaleReturns } from "@/features/inventory/PendingSaleReturns";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F5-F2 (junção da onda 7) — Configurações › Estoque: "reservar no pedido de venda" e "dias de alerta de validade" (FIX-O7 P-e,
 * `GET/PUT /api/inventory/v2/settings`), os depósitos da empresa e o depósito padrão de venda. A página só monta o cabeçalho e
 * o acesso (`inventory.view`, o mesmo da rota); quem decide o que cada pessoa pode gravar é o servidor (`inventory.edit`).
 */
export function InventorySettingsPage() {
  usePageTitle("Configurações › Estoque");
  const { can } = useAccess();
  return (
    <div className="space-y-4">
      <PageHeader title="Configurações do estoque" description="Reserva no pedido de venda, alerta de validade, depósitos da empresa e de onde Vendas, Caixa e Ordens de serviço baixam o estoque." />
      <AccessGate resource="inventory">
        <div className="space-y-6">
          <InventorySettingsForm />
          <section aria-labelledby="estoque-depositos-titulo" className="space-y-3">
            <h2 id="estoque-depositos-titulo" className="text-lg font-semibold">Depósitos</h2>
            <LocationsSettings />
          </section>
          {can("inventory", "approve") ? <><PendingSaleOutputs /><PendingSaleReturns /></> : null}
        </div>
      </AccessGate>
    </div>
  );
}

export default InventorySettingsPage;
