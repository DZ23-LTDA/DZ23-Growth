import { useCallback } from "react";
import { Navigate, useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ContractsList } from "@/features/sales/ContractsList";
import { useSalesDocument } from "@/features/sales/hooks";
import { salesFormHref, salesFormKindFromSearch } from "@/features/sales/openSalesForm";
import { SalesDocumentDetail } from "@/features/sales/SalesDocumentDetail";
import { SalesEditScreen } from "@/features/sales/SalesEditScreen";
import { NewSalesLinks, SalesLists } from "@/features/sales/SalesLists";
import { isSalesTab, SALES_TABS, TAB_BY_KIND, type SalesTab } from "@/features/sales/sales-status";

/** Parâmetros do endereço da página (a G3 volta com `documento`/`enviar`/`contrato`). */
const PARAM = { tab: "aba", document: "documento", send: "enviar", contract: "contrato", edit: "editar" } as const;

/**
 * F2-G5 — página Vendas: abas Orçamentos · Pedidos · Vendas · Contratos, filtros com a soma do
 * filtro, detalhe em painel lateral com as ações de cada situação (converter em 1 clique, gerar
 * pedido, faturar, enviar o link, editar com o formulário da G3, duplicar, cancelar) e contratos com a
 * próxima cobrança, a prévia de 12 meses e o reajuste proposto.
 *
 * Endereço: `?aba=`, `?documento=<id>` (abre o detalhe e a aba do tipo), `&enviar=1` (abre o envio),
 * `?contrato=<id>`, `?editar=<id>` (formulário) e `?novo=...` (leva ao formulário único).
 */
export function SalesPage() {
  const [params, setParams] = useSearchParams();
  const documentId = params.get(PARAM.document);
  const contractId = params.get(PARAM.contract);
  const editId = params.get(PARAM.edit);
  const autoSend = params.get(PARAM.send) === "1";
  const opened = useSalesDocument(documentId);

  const requestedTab = params.get(PARAM.tab);
  // Documento aberto pelo endereço: a aba segue o tipo dele (venda criada na conversão → aba Vendas).
  const openedKind = opened.data && opened.data.id === documentId ? opened.data.kind : undefined;
  const tab: SalesTab = contractId ? "contratos" : openedKind ? TAB_BY_KIND[openedKind] : isSalesTab(requestedTab) ? requestedTab : "vendas";

  const update = useCallback((changes: Record<string, string | null>) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) next.delete(key);
        else next.set(key, value);
      }
      return next;
    });
  }, [setParams]);

  const openDocument = useCallback((id: string) => update({ [PARAM.document]: id, [PARAM.send]: null, [PARAM.contract]: null, [PARAM.edit]: null }), [update]);
  const closeDocument = useCallback(() => update({ [PARAM.document]: null, [PARAM.send]: null, [PARAM.tab]: tab }), [update, tab]);

  const newKind = salesFormKindFromSearch(params);
  if (newKind) return <Navigate to={salesFormHref(newKind)} replace />;

  if (editId) {
    return (
      <SalesEditScreen
        documentId={editId}
        onSaved={(id) => update({ [PARAM.edit]: null, [PARAM.document]: id })}
        onCancel={() => update({ [PARAM.edit]: null, [PARAM.document]: editId })}
      />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Vendas"
        description="Orçamentos, pedidos, vendas e contratos. Orçamento aprovado vira venda em 1 clique."
        actions={<NewSalesLinks align="start" />}
      />
      <Tabs
        value={tab}
        onValueChange={(value) => update({ [PARAM.tab]: value, [PARAM.document]: null, [PARAM.send]: null, [PARAM.contract]: null })}
      >
        <TabsList aria-label="Tipos de documento" className="h-auto flex-wrap justify-start">
          {SALES_TABS.map((entry) => <TabsTrigger key={entry.id} value={entry.id}>{entry.label}</TabsTrigger>)}
        </TabsList>
        {SALES_TABS.map((entry) => (
          <TabsContent key={entry.id} value={entry.id} className="pt-2">
            {entry.kind ? (
              <SalesLists kind={entry.kind} onOpen={openDocument} />
            ) : (
              <ContractsList openId={contractId} onOpen={(id) => update({ [PARAM.contract]: id, [PARAM.tab]: "contratos" })} onClose={() => update({ [PARAM.contract]: null })} />
            )}
          </TabsContent>
        ))}
      </Tabs>
      <SalesDocumentDetail
        documentId={documentId}
        onOpenChange={(open) => { if (!open) closeDocument(); }}
        onOpenDocument={openDocument}
        onEdit={(id) => update({ [PARAM.edit]: id, [PARAM.document]: null, [PARAM.send]: null })}
        autoSend={autoSend}
        onAutoSendDone={() => update({ [PARAM.send]: null })}
      />
    </div>
  );
}

export default SalesPage;
