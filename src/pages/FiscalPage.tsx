import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";
import { FiscalDocumentsList } from "@/features/fiscal/FiscalDocumentsList";
import { BuyersStrip } from "@/features/fiscal/buyers/BuyersStrip";
import { BuyersToIdentifyList } from "@/features/fiscal/buyers/BuyersToIdentifyList";
import { LegacyDocumentsSection } from "@/features/fiscal/legacy/LegacyDocumentsSection";
import { useFiscalModels } from "@/features/fiscal/hooks";
import { BUYERS_PENDING, FISCAL_SETUP_PATH, PENDING_PARAM, SALES_PATH, YEAR_END_PENDING } from "@/features/fiscal/paths";
import { ALL_TAB_ID, buildFiscalTabs, modelPanel } from "@/features/fiscal/tabs";
import { useVehicles } from "@/features/fiscal/transport/hooks";
import { YearEndSalesList } from "@/features/fiscal/year-end/YearEndSalesList";
import { YearEndStrip } from "@/features/fiscal/year-end/YearEndStrip";
import { usePageTitle } from "@/hooks/usePageTitle";

import type { FiscalDocumentModel } from "@/features/fiscal/api";

/** Parâmetro da URL que pede uma aba ao abrir a página (`?aba=recebidas`). */
const TAB_PARAM = "aba";

/** "Só os seus": todo perfil que dá `fiscal: ver` limita aos registros da própria pessoa (o dono nunca). */
function seesOnlyOwn(access: ReturnType<typeof useAccess>["access"]): boolean {
  if (!access || access.isOwner) return false;
  const grants = access.grants.filter((grant) => grant.resource === "fiscal" && grant.actions.includes("view"));
  return grants.length > 0 && grants.every((grant) => grant.ownOnly);
}

/**
 * F4-I1 — Notas fiscais: lista das emitidas, com o estado de cada uma e os totais do período. As abas seguem o ramo da
 * empresa (DEC-63: o ramo muda a ordem, nada some; os demais modelos ficam em "Mais tipos"). Emitir, cancelar e
 * corrigir são das telas seguintes (I2 e I3). O navegador nunca calcula imposto nem total fiscal.
 */
export function FiscalPage() {
  usePageTitle("Notas fiscais");
  const { can, access } = useAccess();
  // F4-J2: o comprador entra só pelas recebidas; sem ver as emitidas, nada de modelos, lista de emitidas nem aviso deles.
  const seesIssued = can("fiscal", "view");
  const models = useFiscalModels({ enabled: seesIssued });
  const [params, setParams] = useSearchParams();
  const [chosenTab, setChosenTab] = useState<string | null>(null);

  // F4-M8a (DEC-63): só quem ainda não tem MDF-e entre as abas do ramo pergunta se a empresa tem veículo (carga própria).
  const probeFleet = can("fiscal", "view") && models.isSuccess && !models.data.primary.includes("mdfe");
  const fleet = useVehicles({ enabled: probeFleet });
  const hasVehicles = probeFleet && (fleet.data ?? []).some((vehicle) => vehicle.active);
  const layout = useMemo(() => buildFiscalTabs(models.data ?? null, can, undefined, { hasVehicles }), [models.data, can, hasVehicles]);
  // A nota achada na paleta (`?registro=`) pode ser de qualquer modelo: começa em "Todas" para encontrá-la.
  const fromSearch = Boolean(params.get(RECORD_PARAM));
  // F4-I4: `?aba=recebidas` (cartão do Início, sino, Compras) abre na aba pedida, se a pessoa pode ver essa aba.
  const requestedTab = layout.tabs.find((tab) => tab.id === params.get(TAB_PARAM))?.id;
  const firstTab = fromSearch ? ALL_TAB_ID : (requestedTab ?? layout.tabs[0]?.id ?? ALL_TAB_ID);
  const activeId = chosenTab ?? firstTab;
  // R27-AVISO: `?pendencia=vendas-sem-nota` (sino) troca as notas pela lista das vendas de antes da virada sem nota.
  // R27: ?pendencia=tipo-de-comprador, a lista dos clientes que falta identificar.
  const pending = seesIssued ? params.get(PENDING_PARAM) : null;
  const yearEndOpen = pending === YEAR_END_PENDING;
  const buyersOpen = pending === BUYERS_PENDING;
  const togglePending = (list: string) => setParams((current) => {
    const next = new URLSearchParams(current);
    if (pending === list) next.delete(PENDING_PARAM);
    else next.set(PENDING_PARAM, list);
    return next;
  });

  const activeTab = layout.tabs.find((tab) => tab.id === activeId);
  const moreType = layout.more.find((item) => item.model === activeId);
  const activeModel: FiscalDocumentModel | undefined = activeTab?.kind === "model" ? activeTab.model : moreType?.model;

  const simulated = models.data?.provider.simulated === true;
  const canIssue = can("fiscal", "create");
  const canSetup = can("fiscal_setup", "view");

  const header = (
    <PageHeader
      title="Notas fiscais"
      // FIX-O13 (item 11): quem só vê as recebidas (o comprador) lê o que a página mostra para ele.
      description={seesIssued
        ? "As notas emitidas, com o estado de cada uma e os totais do período."
        : "As notas recebidas dos fornecedores, com o prazo de manifestação de cada uma."}
      actions={(
        <>
          {simulated ? (
            <span className="inline-flex items-center rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs font-medium text-foreground">Simulação — sem valor fiscal</span>
          ) : null}
          {canSetup ? <Button asChild variant="outline"><Link to={FISCAL_SETUP_PATH}>Configurações fiscais</Link></Button> : null}
          {canIssue ? <Button asChild><Link to={SALES_PATH}>Emitir a partir de uma venda</Link></Button> : null}
        </>
      )}
    />
  );

  if (seesIssued && models.isPending) {
    return <div className="space-y-6">{header}<ScreenState kind="loading" title="Carregando as notas fiscais…" /></div>;
  }

  return (
    <div className="space-y-6">
      {header}
      {seesOnlyOwn(access) ? <p className="text-sm text-muted-foreground">Você vê só as notas das suas próprias operações.</p> : null}
      {seesIssued && models.isError ? (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <p>Não foi possível ler os tipos de nota da empresa. Mostramos os tipos mais comuns.</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void models.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}

      {seesIssued ? <YearEndStrip open={yearEndOpen} onToggle={() => togglePending(YEAR_END_PENDING)} /> : null}
      {seesIssued ? <BuyersStrip open={buyersOpen} onToggle={() => togglePending(BUYERS_PENDING)} /> : null}
      {yearEndOpen ? <YearEndSalesList /> : buyersOpen ? <BuyersToIdentifyList /> : (
        <>
          <Tabs value={activeId} onValueChange={setChosenTab}>
            <div className="flex flex-wrap items-end gap-3">
              <TabsList className="h-auto flex-wrap">
                {layout.tabs.map((tab) => <TabsTrigger key={tab.id} value={tab.id}>{tab.label}</TabsTrigger>)}
              </TabsList>
              {layout.more.length > 0 ? (
                <Field label="Mais tipos" className="w-56">
                  <NativeSelect value={moreType ? moreType.model : ""} onChange={(event) => { if (event.target.value) setChosenTab(event.target.value); }}>
                    <option value="" disabled>Escolha um tipo</option>
                    {layout.more.map((item) => <option key={item.model} value={item.model}>{item.label}</option>)}
                  </NativeSelect>
                </Field>
              ) : null}
            </div>
            {layout.tabs.map((tab) => (
              <TabsContent key={tab.id} value={tab.id} className="mt-4">
                {tab.id === activeId ? (
                  tab.kind === "extra" ? tab.extra.render() : (
                    <div className="space-y-6">
                      {tab.kind === "model" ? modelPanel(tab.model) : null}
                      <FiscalDocumentsList type={tab.kind === "model" ? tab.model : undefined} types={tab.kind === "model" ? tab.models : undefined} />
                      {tab.kind === "all" ? <LegacyDocumentsSection /> : null}
                    </div>
                  )
                ) : null}
              </TabsContent>
            ))}
          </Tabs>
          {moreType ? (
            <div key={moreType.model} className="space-y-6">
              {modelPanel(moreType.model)}
              <FiscalDocumentsList type={moreType.model} />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
