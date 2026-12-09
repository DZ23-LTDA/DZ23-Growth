import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { Plus } from "lucide-react";
import { toast } from "sonner";

import { PageHeader } from "@/components/ds/PageHeader";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AccessGate } from "@/features/access/AccessGate";
import { useAccess } from "@/features/access/useAccess";
import { ChargeDialog, type ChargeTarget } from "@/features/finance/ChargeDialog";
import { CancelInstallmentsDialog } from "@/features/finance/CancelInstallmentsDialog";
import { financeErrorInfo, type FinanceDirection, type TitleDetailData } from "@/features/finance/api";
import { useDocument, useFinanceSettings } from "@/features/finance/hooks";
import { RecurrencesList } from "@/features/finance/RecurrencesList";
import { RenegotiateDialog, type RenegotiateTarget } from "@/features/finance/RenegotiateDialog";
import { SettleDialog, type SettleTarget } from "@/features/finance/SettleDialog";
import { TitleDetail } from "@/features/finance/TitleDetail";
import { TitleForm } from "@/features/finance/TitleForm";
import { TitlesList } from "@/features/finance/TitlesList";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { usePageTitle } from "@/hooks/usePageTitle";

// Mantido só porque `responsive-business-lists.test.tsx` (fora da trava da F3-I1) ainda importa daqui; sai com ele.
export { InvoiceMobileList } from "./FinancePage.legacy-mobile";

type TabId = "receber" | "pagar" | "recorrentes";

const TAB_PARAM = "aba";

/**
 * F3-I1 — Financeiro: abas "A receber", "A pagar" e "Recorrentes" no domínio novo de títulos (`/api/finance/*`).
 * A tela só monta os componentes de `src/features/finance`; quem decide acesso, escopo por conta e centro de
 * custo, atraso e totais é o servidor. `?novo=1&tipo=receber|pagar` abre o formulário certo (atalhos N R e N D) e
 * `?registro=<id>` abre o detalhe do título (busca global).
 */
export function FinancePage() {
  usePageTitle("Financeiro");
  return (
    <AccessGate resource="finance_receivables" orResources={["finance_payables"]}>
      <FinanceScreen />
    </AccessGate>
  );
}

function FinanceScreen() {
  const { can } = useAccess();
  const [params, setParams] = useSearchParams();
  const canReceive = can("finance_receivables", "view");
  const canPay = can("finance_payables", "view");
  const tabs = useMemo(() => [
    ...(canReceive ? ([["receber", "A receber"]] as const) : []),
    ...(canPay ? ([["pagar", "A pagar"]] as const) : []),
    ["recorrentes", "Recorrentes"] as const,
  ], [canReceive, canPay]);
  const requested = params.get(TAB_PARAM) as TabId | null;
  const [tab, setTab] = useState<TabId>(() => (requested && tabs.some(([id]) => id === requested) ? requested : tabs[0]![0]));

  const [creating, setCreating] = useState<FinanceDirection | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [editing, setEditing] = useState<TitleDetailData | null>(null);
  const [settleTargets, setSettleTargets] = useState<SettleTarget[]>([]);
  const [renegotiateItems, setRenegotiateItems] = useState<RenegotiateTarget[]>([]);
  const [chargeTargets, setChargeTargets] = useState<ChargeTarget[]>([]);
  const [deleteItems, setDeleteItems] = useState<Array<{ installmentId: string; description: string }>>([]);

  // O padrão da empresa (multa e juros) já fica em cache quando o formulário abre.
  useFinanceSettings();

  const registro = params.get("registro");
  useRecordFromUrl({
    records: registro ? [{ id: registro }] : [],
    ready: true,
    onOpen: (record) => setDetailId(record.id),
    onCreate: (variant) => {
      const direction: FinanceDirection = variant === "pagar" ? "pagar" : "receber";
      setEditing(null);
      setTab(direction);
      setCreating(direction);
    },
    createResource: (variant) => (variant === "pagar" ? "finance_payables" : "finance_receivables"),
  });

  // Edição pedida pela lista: busca o título (o servidor devolve o que o título deixa mudar) e abre o formulário.
  const editQuery = useDocument(editId);
  useEffect(() => {
    if (!editId) return;
    if (editQuery.data) {
      setEditing(editQuery.data);
      setEditId(null);
    } else if (editQuery.isError) {
      toast.error(financeErrorInfo(editQuery.error).message);
      setEditId(null);
    }
  }, [editId, editQuery.data, editQuery.isError, editQuery.error]);

  const changeTab = (next: string) => {
    setTab(next as TabId);
    setParams((current) => {
      const copy = new URLSearchParams(current);
      copy.set(TAB_PARAM, next);
      return copy;
    }, { replace: true });
  };

  const canCreateReceivable = can("finance_receivables", "create");
  const canCreatePayable = can("finance_payables", "create");
  const formDirection: FinanceDirection | null = editing ? editing.document.direction : creating;
  const newFor = (direction: FinanceDirection) => { setEditing(null); setCreating(direction); };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Financeiro"
        description="O que você tem a receber e a pagar: parcelas, pagamentos, cobranças e contas fixas."
        actions={canCreateReceivable || canCreatePayable ? (
          <>
            {canCreatePayable ? <Button type="button" variant="outline" onClick={() => newFor("pagar")}><Plus className="mr-1 h-4 w-4" aria-hidden="true" />Conta a pagar</Button> : null}
            {canCreateReceivable ? <Button type="button" onClick={() => newFor("receber")}><Plus className="mr-1 h-4 w-4" aria-hidden="true" />Conta a receber</Button> : null}
          </>
        ) : undefined}
      />

      <Tabs value={tab} onValueChange={changeTab} className="space-y-4">
        <TabsList aria-label="Seções do Financeiro">
          {tabs.map(([id, label]) => <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}
        </TabsList>
        {(["receber", "pagar"] as const).filter((direction) => (direction === "receber" ? canReceive : canPay)).map((direction) => (
          <TabsContent key={direction} value={direction} className="space-y-4">
            <TitlesList
              direction={direction}
              onOpen={(item) => setDetailId(item.documentId)}
              onNew={() => newFor(direction)}
              onEdit={(item) => setEditId(item.documentId)}
              onSettle={setSettleTargets}
              onRenegotiate={setRenegotiateItems}
              onCharge={setChargeTargets}
              onDelete={setDeleteItems}
            />
          </TabsContent>
        ))}
        <TabsContent value="recorrentes" className="space-y-4">
          <RecurrencesList />
        </TabsContent>
      </Tabs>

      <TitleDetail
        documentId={detailId}
        onClose={() => setDetailId(null)}
        onEdit={(detail) => { setDetailId(null); setEditing(detail); }}
      />
      <TitleForm
        direction={formDirection ?? "receber"}
        open={formDirection !== null}
        editing={editing}
        onOpenChange={(open) => { if (!open) { setCreating(null); setEditing(null); } }}
      />
      <SettleDialog open={settleTargets.length > 0} onOpenChange={(open) => { if (!open) setSettleTargets([]); }} targets={settleTargets} onDone={() => setSettleTargets([])} />
      <RenegotiateDialog open={renegotiateItems.length > 0} onOpenChange={(open) => { if (!open) setRenegotiateItems([]); }} items={renegotiateItems} onDone={() => setRenegotiateItems([])} />
      <ChargeDialog open={chargeTargets.length > 0} onOpenChange={(open) => { if (!open) setChargeTargets([]); }} targets={chargeTargets} onDone={() => setChargeTargets([])} />
      <CancelInstallmentsDialog open={deleteItems.length > 0} onOpenChange={(open) => { if (!open) setDeleteItems([]); }} items={deleteItems} onDone={() => setDeleteItems([])} />
    </div>
  );
}
