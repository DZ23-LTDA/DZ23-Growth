import { useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AccessGate } from "@/features/access/AccessGate";
import { useAccess } from "@/features/access/useAccess";
import { ApprovalPoliciesEditor } from "@/features/finance-settings/ApprovalPoliciesEditor";
import { CategoriesTree } from "@/features/finance-settings/CategoriesTree";
import { CostCentersPanel } from "@/features/finance-settings/CostCentersPanel";
import { DefaultsPanel } from "@/features/finance-settings/DefaultsPanel";
import { DunningPolicyEditor } from "@/features/finance-settings/DunningPolicyEditor";
import { LegacyFinanceReport } from "@/features/finance-settings/LegacyFinanceReport";
import { PeriodLockPanel } from "@/features/finance-settings/PeriodLockPanel";
import { usePageTitle } from "@/hooks/usePageTitle";

const TABS = [
  { id: "categorias", label: "Categorias" },
  { id: "centros", label: "Centros de custo" },
  { id: "padroes", label: "Padrões" },
  { id: "regua", label: "Régua de cobrança" },
  { id: "alcadas", label: "Alçadas" },
  { id: "fechamento", label: "Fechar o mês" },
  { id: "antigo", label: "Do sistema antigo" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const isTab = (value: string | null): value is TabId => TABS.some((tab) => tab.id === value);

/**
 * F3-I7 — Configurações › Financeiro: categorias, centros de custo, padrões, régua de cobrança, alçadas, fechamento do mês e o que não veio
 * do financeiro antigo. A página só monta o cabeçalho, o acesso (`finance_setup`) e as abas; quem decide o que cada pessoa
 * pode gravar é o servidor. O fuso da empresa fica em Configurações › Dados da empresa.
 */
export function FinanceSettingsPage() {
  usePageTitle("Configurações do financeiro");
  const [params, setParams] = useSearchParams();
  const { can } = useAccess();
  const requested = params.get("aba");
  const tab: TabId = isTab(requested) ? requested : "categorias";
  const tabs = TABS.filter((t) => t.id !== "antigo" || can("settings", "edit"));

  return (
    <div className="space-y-4">
      <PageHeader title="Configurações do financeiro" description="Categorias, centros de custo, multa e juros, régua de cobrança, quem aprova pagamentos e fechamento do mês." />
      <AccessGate resource="finance_setup">
        <Tabs value={tab} onValueChange={(next) => setParams((current) => { const copy = new URLSearchParams(current); copy.set("aba", next); return copy; }, { replace: true })}>
          <div className="-mx-1 overflow-x-auto px-1">
            <TabsList className="h-auto w-max min-w-full justify-start">
              {tabs.map((t) => <TabsTrigger key={t.id} value={t.id} className="min-h-9">{t.label}</TabsTrigger>)}
            </TabsList>
          </div>
          <TabsContent value="categorias" className="mt-4"><CategoriesTree /></TabsContent>
          <TabsContent value="centros" className="mt-4"><CostCentersPanel /></TabsContent>
          <TabsContent value="padroes" className="mt-4"><DefaultsPanel /></TabsContent>
          <TabsContent value="regua" className="mt-4"><DunningPolicyEditor /></TabsContent>
          <TabsContent value="alcadas" className="mt-4"><ApprovalPoliciesEditor /></TabsContent>
          <TabsContent value="fechamento" className="mt-4"><PeriodLockPanel /></TabsContent>
          {can("settings", "edit") ? <TabsContent value="antigo" className="mt-4"><LegacyFinanceReport /></TabsContent> : null}
        </Tabs>
      </AccessGate>
    </div>
  );
}

export default FinanceSettingsPage;
