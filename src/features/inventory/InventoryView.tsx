import { useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";

import { resolveInventoryTab, visibleInventoryTabs } from "./tabs";

const TAB_PARAM = "aba";

/**
 * F5-F2 — Estoque: saldos por depósito e lote, movimentos (kardex com custo), lotes e validade, transferências, reservas e
 * bloqueios; e (F5-F3) inventário, produção e indicadores. A aba aberta vai na URL (`?aba=`), então o cartão, o sino e a busca abrem direto na aba certa. Só a aba aberta
 * busca dados. Depósitos ficam em Configurações › Estoque (`LocationsSettings`).
 */
export function InventoryView() {
  const { can } = useAccess();
  const [params, setParams] = useSearchParams();
  const tabs = visibleInventoryTabs(can);
  const header = <PageHeader title="Estoque" description="O que há em cada depósito, de onde veio e para onde foi. Quantidades e custos vêm do estoque do sistema." />;

  if (tabs.length === 0) {
    return (
      <div className="space-y-6">
        {header}
        <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui nenhuma parte do estoque. Peça acesso a quem administra a empresa." />
      </div>
    );
  }

  const active = resolveInventoryTab(tabs, params.get(TAB_PARAM));

  return (
    <div className="space-y-6">
      {header}
      {can("products") ? null : <RestrictedNote what="os nomes e as unidades dos produtos não aparecem no estoque" className="text-sm" />}
      <Tabs
        value={active.id}
        onValueChange={(id) => setParams((current) => { const next = new URLSearchParams(current); next.set(TAB_PARAM, id); return next; }, { replace: true })}
      >
        <TabsList className="h-auto flex-wrap" aria-label="Partes do estoque">
          {tabs.map((tab) => <TabsTrigger key={tab.id} value={tab.id}>{tab.label}</TabsTrigger>)}
        </TabsList>
        {tabs.map((tab) => (
          <TabsContent key={tab.id} value={tab.id} className="mt-4">
            {tab.id === active.id ? <tab.component /> : null}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
