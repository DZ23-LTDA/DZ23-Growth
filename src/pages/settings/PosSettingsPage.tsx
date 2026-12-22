import { PageHeader } from "@/components/ds/PageHeader";
import { AccessGate } from "@/features/access/AccessGate";
import { PosSettingsForm } from "@/features/pos/PosSettingsForm";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * P-D7-c — Configurações › Caixa: venda sem internet, fechamento cego e etiqueta de balança da empresa inteira. A página só monta
 * o cabeçalho e o acesso (`pos.view`, o mesmo do caixa); gravar é `pos.approve`, conferido no servidor. A rota e a entrada no
 * menu de Configurações são da junção.
 */
export function PosSettingsPage() {
  usePageTitle("Configurações › Caixa");
  return (
    <div className="space-y-4">
      <PageHeader title="Configurações do caixa" description="Venda sem internet, fechamento cego e etiqueta de balança: valem para todos os caixas da empresa." />
      <AccessGate resource="pos">
        <PosSettingsForm />
      </AccessGate>
    </div>
  );
}

export default PosSettingsPage;
