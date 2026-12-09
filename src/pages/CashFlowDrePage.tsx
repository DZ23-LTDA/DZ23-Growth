import { useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AccessGate } from "@/features/access/AccessGate";
import { CashFlowView } from "@/features/finance-reports/CashFlowView";
import { DreView } from "@/features/finance-reports/DreView";
import { usePageTitle } from "@/hooks/usePageTitle";

const TAB_PARAM = "aba";
type TabId = "fluxo" | "dre";

/**
 * F3-I5 — Fluxo de caixa e DRE gerencial (Finanças). As telas ficam em `src/features/finance-reports`; aqui só a guarda de
 * acesso (`reports.view`), o título da aba do navegador e as duas abas (`?aba=fluxo|dre`). Rota: `/dashboard/fluxo-e-dre`
 * (junção no registro de módulos).
 */
export function CashFlowDrePage() {
  usePageTitle("Fluxo de caixa e DRE");
  const [params, setParams] = useSearchParams();
  const tab: TabId = params.get(TAB_PARAM) === "dre" ? "dre" : "fluxo";
  const change = (next: string) => setParams((current) => {
    const copy = new URLSearchParams(current);
    copy.set(TAB_PARAM, next);
    return copy;
  }, { replace: true });

  return (
    <AccessGate resource="reports" action="view">
      <PageHeader title="Fluxo de caixa e DRE" description="O que entrou, o que saiu e o que ainda vai acontecer, conferido com os seus lançamentos." />
      <Tabs value={tab} onValueChange={change} className="space-y-4">
        <TabsList aria-label="Relatórios">
          <TabsTrigger value="fluxo">Fluxo de caixa</TabsTrigger>
          <TabsTrigger value="dre">DRE gerencial</TabsTrigger>
        </TabsList>
        <TabsContent value="fluxo" className="focus-visible:outline-none"><CashFlowView /></TabsContent>
        <TabsContent value="dre" className="focus-visible:outline-none"><DreView /></TabsContent>
      </Tabs>
    </AccessGate>
  );
}

export default CashFlowDrePage;
