import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { toast } from "sonner";

import { PageHeader } from "@/components/ds/PageHeader";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccess } from "@/features/access/useAccess";
import { FISCAL_RECEIVED_PATH } from "@/features/fiscal/paths";
import type { ReceivedNote } from "@/features/fiscal/received/api";
import { ApprovalRuleDialog } from "@/features/purchases/ApprovalRuleDialog";
import { OrderDetail } from "@/features/purchases/OrderDetail";
import { OrderForm } from "@/features/purchases/OrderForm";
import { OrdersList } from "@/features/purchases/OrdersList";
import { QuotationCompare } from "@/features/purchases/QuotationCompare";
import { QuotationForm } from "@/features/purchases/QuotationForm";
import { QuotationsList } from "@/features/purchases/QuotationsList";
import { ReceivedNotesList } from "@/features/purchases/ReceivedNotesList";
import { ReceiptForm } from "@/features/purchases/ReceiptForm";
import { ReceiptsList } from "@/features/purchases/ReceiptsList";
import { ReturnDetail } from "@/features/purchases/ReturnDetail";
import { ReturnDialog } from "@/features/purchases/ReturnDialog";
import { ReturnsList } from "@/features/purchases/ReturnsList";
import { XmlEntryWizard } from "@/features/purchases/XmlEntryWizard";
import { purchaseErrorInfo, type PurchaseOrder } from "@/features/purchases/api";
import { useStartReceipt } from "@/features/purchases/hooks";
import { buildPurchaseTabs, isPurchaseTabId, type PurchaseTabId } from "@/features/purchases/tabs";
import { RECORD_PARAM, NEW_RECORD_PARAM, useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { usePageTitle } from "@/hooks/usePageTitle";
import { createIdempotencyKeeper } from "@/lib/idempotency";

/** Parâmetro da URL que pede uma aba ao abrir a página (`?aba=notas`). */
const TAB_PARAM = "aba";
/** Junção da onda 7: parâmetro que abre um recebimento (o kardex do estoque aponta para `?aba=recebimentos&recebimento=<id>`). */
const RECEIPT_PARAM = "recebimento";
/** P-d (auditoria O7): parâmetro que abre uma devolução (`?aba=devolucoes&devolucao=<id>`, para o kardex e links). */
const RETURN_PARAM = "devolucao";
/**
 * Junção da onda 8 (F3 → F1): a reposição do estoque leva a `?novo=1&itens=<produtoId>~<milésimos>,…&deposito=<id>`
 * (`purchaseOrderLink` em `features/inventory/api.ts`; quantidade na unidade de estoque).
 */
const ITEMS_PARAM = "itens";
const LOCATION_PARAM = "deposito";
const NO_RECORDS: readonly PurchaseOrder[] = [];

/** Lê `itens` do link; descarta par sem produto ou com quantidade que não seja inteiro positivo (milésimos). */
function parseLinkedItems(text: string | null): Array<{ productId: string; qtyMilli: number }> {
  if (!text) return [];
  return text.split(",").flatMap((pair) => {
    const [productId = "", qty = ""] = pair.split("~");
    const qtyMilli = Number(qty);
    return productId.trim() && /^\d+$/u.test(qty) && Number.isSafeInteger(qtyMilli) && qtyMilli > 0 ? [{ productId: productId.trim(), qtyMilli }] : [];
  });
}

/**
 * F5-F1 — Compras: pedidos (com aprovação), cotações, recebimentos com conferência, entrada pela nota do fornecedor (XML) e
 * devolução. Total, custo, saldo e a decisão de cada etapa vêm do servidor; a tela só mostra e pede a confirmação.
 *
 * Ligações (auditoria O7): `?registro=<id>` (busca global) abre o pedido pelo id, sem depender da primeira página da lista
 * (P-a); quem chega por um link volta para a aba Pedidos mesmo depois de ter clicado em outra aba (G-07).
 */
export function PurchasesPage() {
  usePageTitle("Compras");
  const { can } = useAccess();
  const [params, setParams] = useSearchParams();
  const tabs = buildPurchaseTabs(can);
  const [chosen, setChosen] = useState<PurchaseTabId | null>(null);
  const requested = params.get(TAB_PARAM);
  const preferred: PurchaseTabId = isPurchaseTabId(requested) ? requested : "pedidos";
  const wanted = chosen ?? preferred;
  const activeId: PurchaseTabId = tabs.some((tab) => tab.id === wanted) ? wanted : (tabs[0]?.id ?? "pedidos");
  const selectTab = (id: PurchaseTabId) => {
    setChosen(id);
    if (params.get(TAB_PARAM)) setParams((current) => { const next = new URLSearchParams(current); next.delete(TAB_PARAM); return next; }, { replace: true });
  };

  const [orderId, setOrderId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<PurchaseOrder | null>(null);
  const [quotationFormOpen, setQuotationFormOpen] = useState(false);
  const [quotationId, setQuotationId] = useState<string | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(() => params.get(RECEIPT_PARAM));
  const closeReceipt = () => {
    setReceiptId(null);
    if (params.get(RECEIPT_PARAM)) setParams((current) => { const next = new URLSearchParams(current); next.delete(RECEIPT_PARAM); return next; }, { replace: true });
  };
  const [returnId, setReturnId] = useState<string | null>(() => params.get(RETURN_PARAM));
  const closeReturn = () => {
    setReturnId(null);
    if (params.get(RETURN_PARAM)) setParams((current) => { const next = new URLSearchParams(current); next.delete(RETURN_PARAM); return next; }, { replace: true });
  };
  const [returnReceiptId, setReturnReceiptId] = useState<string | null>(null);
  const [xmlNote, setXmlNote] = useState<ReceivedNote | null>(null);
  const [ruleOpen, setRuleOpen] = useState(false);
  const startReceipt = useStartReceipt();
  const receiptKeys = useRef(createIdempotencyKeeper("compra-recebimento-inicio"));

  const openNewOrder = () => { setEditing(null); setFormOpen(true); };
  // Junção da onda 8: itens e depósito da reposição (F3) para o pedido novo; saem do endereço quando o pedido fecha.
  const linkedItemsText = params.get(ITEMS_PARAM);
  const linkedLines = useMemo(() => parseLinkedItems(linkedItemsText), [linkedItemsText]);
  const linkedLocationId = params.get(LOCATION_PARAM) ?? undefined;
  const setOrderFormOpen = (open: boolean) => {
    setFormOpen(open);
    if (!open && (params.has(ITEMS_PARAM) || params.has(LOCATION_PARAM))) {
      setParams((current) => { const next = new URLSearchParams(current); next.delete(ITEMS_PARAM); next.delete(LOCATION_PARAM); return next; }, { replace: true });
    }
  };

  // G-07: `?novo=1` (menu Novo) leva para a aba Pedidos, mesmo que a pessoa já tenha escolhido outra aba.
  const wantsNew = params.get(NEW_RECORD_PARAM) === "1";
  useEffect(() => {
    if (wantsNew) setChosen("pedidos");
  }, [wantsNew]);
  useRecordFromUrl({
    // `?registro=` é tratado abaixo (pelo id, P-a); aqui só o `?novo=1`.
    records: NO_RECORDS,
    ready: false,
    onOpen: () => undefined,
    onCreate: openNewOrder,
    createResource: "purchases",
  });

  // P-a + G-07: `?registro=<id>` abre o pedido buscando-o pelo id (o detalhe faz `GET /api/purchases/orders/:id` e mostra
  // "não encontrado" quando o pedido não existe ou está fora do perfil), volta para a aba Pedidos e sai do endereço.
  const recordId = params.get(RECORD_PARAM);
  useEffect(() => {
    if (!recordId) return;
    setOrderId(recordId);
    setChosen("pedidos");
    setParams((current) => { const next = new URLSearchParams(current); next.delete(RECORD_PARAM); return next; }, { replace: true });
  }, [recordId, setParams]);

  // P-d: `?devolucao=<id>` (kardex do estoque) abre o detalhe da devolução na aba Devoluções.
  const linkedReturnId = params.get(RETURN_PARAM);
  useEffect(() => {
    if (!linkedReturnId) return;
    setReturnId(linkedReturnId);
    setChosen("devolucoes");
  }, [linkedReturnId]);

  const receive = async (order: PurchaseOrder) => {
    try {
      const result = await startReceipt.mutateAsync({
        idempotencyKey: receiptKeys.current.keyFor(order.id),
        purchaseOrderId: order.id,
        supplierPartyId: order.supplierPartyId,
        locationId: order.locationId,
      });
      receiptKeys.current.reset();
      setOrderId(null);
      setReceiptId(result.receipt.id);
    } catch (error) {
      toast.error("Não foi possível iniciar o recebimento", { description: purchaseErrorInfo(error).message });
    }
  };

  const canCreate = can("purchases", "create");
  const actions = (
    <>
      {can("fiscal_received") ? <Button asChild variant="outline"><Link to={FISCAL_RECEIVED_PATH}>Notas fiscais recebidas</Link></Button> : null}
      {activeId === "pedidos" && can("settings", "edit") ? <Button type="button" variant="outline" onClick={() => setRuleOpen(true)}>Alçada de aprovação</Button> : null}
      {activeId === "pedidos" && canCreate ? <Button type="button" onClick={openNewOrder}>Novo pedido</Button> : null}
      {activeId === "cotacoes" && canCreate ? <Button type="button" onClick={() => setQuotationFormOpen(true)}>Nova cotação</Button> : null}
    </>
  );

  return (
    <div className="space-y-6">
      <PageHeader title="Compras" description="Pedidos ao fornecedor, aprovação, recebimento com conferência, entrada pela nota e devolução." actions={actions} />
      <Tabs value={activeId} onValueChange={(value) => selectTab(value as PurchaseTabId)}>
        <TabsList className="h-auto flex-wrap">
          {tabs.map((tab) => <TabsTrigger key={tab.id} value={tab.id}>{tab.label}</TabsTrigger>)}
        </TabsList>
        <TabsContent value="pedidos" className="mt-4">
          {activeId === "pedidos" ? <OrdersList onOpen={(order) => setOrderId(order.id)} onNew={canCreate ? openNewOrder : undefined} /> : null}
        </TabsContent>
        <TabsContent value="cotacoes" className="mt-4">
          {activeId === "cotacoes" ? <QuotationsList onOpen={(quotation) => setQuotationId(quotation.id)} onNew={canCreate ? () => setQuotationFormOpen(true) : undefined} /> : null}
        </TabsContent>
        <TabsContent value="recebimentos" className="mt-4">
          {activeId === "recebimentos" ? <ReceiptsList onOpen={(receipt) => setReceiptId(receipt.id)} /> : null}
        </TabsContent>
        <TabsContent value="notas" className="mt-4">
          {activeId === "notas" ? <ReceivedNotesList canEnter={canCreate} onEnter={setXmlNote} /> : null}
        </TabsContent>
        <TabsContent value="devolucoes" className="mt-4">
          {activeId === "devolucoes" ? <ReturnsList canReturn={can("purchases", "approve")} onNew={setReturnReceiptId} onOpen={setReturnId} /> : null}
        </TabsContent>
      </Tabs>

      <OrderDetail
        orderId={orderId}
        onOpenChange={(open) => { if (!open) setOrderId(null); }}
        onEdit={(order) => { setEditing(order); setOrderId(null); setFormOpen(true); }}
        onReceive={(order) => void receive(order)}
      />
      <OrderForm
        open={formOpen}
        order={editing}
        onOpenChange={setOrderFormOpen}
        onSaved={(order) => setOrderId(order.id)}
        initialLines={linkedLines}
        initialLocationId={linkedLocationId}
      />
      <QuotationForm open={quotationFormOpen} onOpenChange={setQuotationFormOpen} onSaved={(quotation) => setQuotationId(quotation.id)} />
      <QuotationCompare quotationId={quotationId} onOpenChange={(open) => { if (!open) setQuotationId(null); }} onOrdersCreated={(created) => { if (created[0]) { selectTab("pedidos"); setOrderId(created[0].id); } }} />
      <ReceiptForm receiptId={receiptId} onOpenChange={(open) => { if (!open) closeReceipt(); }} onReturn={(receipt) => { closeReceipt(); setReturnReceiptId(receipt.id); }} />
      <ReturnDialog receiptId={returnReceiptId} onOpenChange={(open) => { if (!open) setReturnReceiptId(null); }} />
      <ReturnDetail returnId={returnId} onOpenChange={(open) => { if (!open) closeReturn(); }} />
      <XmlEntryWizard note={xmlNote} onOpenChange={(open) => { if (!open) setXmlNote(null); }} />
      {ruleOpen ? <ApprovalRuleDialog open onOpenChange={setRuleOpen} /> : null}
    </div>
  );
}
