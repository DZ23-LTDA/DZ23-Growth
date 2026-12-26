import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/features/catalog/fields";

import { PAGE_SIZE, purchaseErrorInfo, type PurchaseReturn } from "./api";
import { BLIND_COUNT_HIDDEN } from "./BlindCountParts";
import { formatCentsOrDash, formatDateBR } from "./format";
import { useReceipts, useReturns } from "./hooks";
import { FINANCE_OUTCOME_LABEL } from "./labels";
import { useSupplierNames } from "./lookups";
import { Pager } from "./parts";

export interface ReturnsListProps {
  /** Quem tem permissão de aprovar compras devolve; os demais só consultam. */
  canReturn: boolean;
  onNew: (receiptId: string) => void;
  /** Abre o detalhe da devolução (P-d). Sem ele, a lista não mostra "Abrir". */
  onOpen?: (returnId: string) => void;
}

/**
 * F5-F1 — devoluções de compra já confirmadas, com o valor que saiu do estoque e o efeito na conta a pagar, na página do
 * servidor (P-d). "Abrir" mostra o detalhe (`GET /api/purchases/returns/:id`).
 */
export function ReturnsList({ canReturn, onNew, onOpen }: ReturnsListProps) {
  const companyZone = useCompanyZone();
  const [pageNumber, setPageNumber] = useState(1);
  const query = useReturns({ offset: (pageNumber - 1) * PAGE_SIZE });
  const { nameOf } = useSupplierNames();
  const [picking, setPicking] = useState(false);
  const kind = useScreenState(query, { isEmpty: () => false });

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" title={kind === "error" ? "Não foi possível carregar as devoluções" : undefined} description={kind === "error" ? purchaseErrorInfo(query.error).message : undefined} action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  const describe = (item: PurchaseReturn) => `${formatDateBR(item.confirmedAt ?? item.createdAt, companyZone)} — ${nameOf(item.supplierPartyId)}`;
  const columns: DataTableColumn<PurchaseReturn>[] = [
    { id: "date", header: "Data", cell: (item) => formatDateBR(item.confirmedAt ?? item.createdAt, companyZone) },
    { id: "supplier", header: "Fornecedor", cell: (item) => nameOf(item.supplierPartyId) },
    { id: "items", header: "Itens", cell: (item) => String(item.lines.length) },
    { id: "value", header: "Valor que saiu do estoque", cell: (item) => (item.blindCount && item.valueCents === undefined ? BLIND_COUNT_HIDDEN : formatCentsOrDash(item.valueCents)), className: "text-right" },
    { id: "finance", header: "Conta a pagar", cell: (item) => (item.financeOutcome ? FINANCE_OUTCOME_LABEL[item.financeOutcome] : "—") },
    ...(onOpen ? [{ id: "open", header: "Abrir", cell: (item: PurchaseReturn) => <Button type="button" size="sm" variant="outline" onClick={() => onOpen(item.id)} aria-label={`Abrir a devolução de ${describe(item)}`}>Abrir</Button> }] : []),
  ];

  return (
    <section aria-label="Devoluções de compra" className="space-y-4">
      {canReturn ? <div><Button type="button" onClick={() => setPicking(true)}>Nova devolução</Button></div> : null}
      <DataTable
        label="Devoluções de compra"
        columns={columns}
        rows={query.data?.items ?? []}
        getRowId={(item) => item.id}
        state={kind === "loading" ? "loading" : "ready"}
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhuma devolução ainda" description="Mercadoria de um recebimento confirmado que volta ao fornecedor aparece aqui." />}
      />
      {query.data ? <Pager page={pageNumber} pageSize={PAGE_SIZE} total={query.data.total} onPage={setPageNumber} /> : null}
      {picking ? <PickReceipt onClose={() => setPicking(false)} onPick={(id) => { setPicking(false); onNew(id); }} /> : null}
    </section>
  );
}

function PickReceipt({ onClose, onPick }: { onClose: () => void; onPick: (receiptId: string) => void }) {
  const companyZone = useCompanyZone();
  const receipts = useReceipts("confirmado");
  const { nameOf } = useSupplierNames();
  const [receiptId, setReceiptId] = useState("");
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Nova devolução</DialogTitle>
          <DialogDescription>Escolha o recebimento confirmado de onde a mercadoria volta.</DialogDescription>
        </DialogHeader>
        {receipts.isPending ? <ScreenState kind="loading" headingLevel="h2" title="Carregando os recebimentos…" /> : null}
        {receipts.isError ? <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os recebimentos" description={purchaseErrorInfo(receipts.error).message} action={{ label: "Tentar de novo", onClick: () => void receipts.refetch() }} /> : null}
        {receipts.data ? (
          <Field label="Recebimento">
            <NativeSelect value={receiptId} onChange={(event) => setReceiptId(event.target.value)}>
              <option value="">Escolha o recebimento</option>
              {receipts.data.items.map((receipt) => <option key={receipt.id} value={receipt.id}>{`${formatDateBR(receipt.confirmedAt ?? receipt.createdAt, companyZone)} — ${nameOf(receipt.supplierPartyId)}`}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        {receipts.data && receipts.data.items.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum recebimento confirmado ainda.</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>Voltar</Button>
          <Button type="button" disabled={!receiptId} onClick={() => onPick(receiptId)}>Continuar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
