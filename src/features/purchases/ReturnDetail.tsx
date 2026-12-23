import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";

import { purchaseErrorInfo, type PurchaseReturn } from "./api";
import { BLIND_COUNT_HIDDEN, BlindCountNote } from "./BlindCountParts";
import { formatCentsOrDash, formatDateBR, formatQty } from "./format";
import { useReturn } from "./hooks";
import { FINANCE_OUTCOME_LABEL } from "./labels";
import { useProductNames, useSupplierNames } from "./lookups";
import { DetailRow, StatusBadge } from "./parts";

export interface ReturnDetailProps {
  /** Devolução a mostrar; `null` = fechado. */
  returnId: string | null;
  onOpenChange: (open: boolean) => void;
}

/**
 * P-d (auditoria O7) — detalhe de uma devolução de compra (`GET /api/purchases/returns/:id`): motivo, itens, o valor que
 * saiu do estoque e o efeito na conta a pagar, tudo como o servidor devolveu. Para quem não vê custo, o servidor omite os
 * valores e a tela mostra um traço (nunca um zero inventado). Aberto pela lista, pelo kardex (`?devolucao=<id>`) ou pelo link.
 */
export function ReturnDetail({ returnId, onOpenChange }: ReturnDetailProps) {
  const query = useReturn(returnId);
  const open = returnId !== null;
  const info = query.isError ? purchaseErrorInfo(query.error) : null;
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Devolução de compra">
      {query.isPending && open ? <ScreenState kind="loading" headingLevel="h2" title="Carregando a devolução…" /> : null}
      {info ? (
        info.notFound
          ? <ScreenState kind="empty" headingLevel="h2" title="Devolução não encontrada" description="Ela pode estar fora do que o seu perfil vê ou o link está errado. Abra pela lista de Devoluções." />
          : info.forbidden
            ? <ScreenState kind="forbidden" headingLevel="h2" />
            : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a devolução" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      ) : null}
      {query.data ? <ReturnBody item={query.data} /> : null}
    </SidePanel>
  );
}

function ReturnBody({ item }: { item: PurchaseReturn }) {
  const companyZone = useCompanyZone();
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: productName, unitOf } = useProductNames();
  const columns: DataTableColumn<PurchaseReturn["lines"][number]>[] = [
    { id: "product", header: "Produto", cell: (line) => <span className="font-medium">{productName(line.productId)}</span> },
    { id: "qty", header: "Quantidade devolvida", cell: (line) => `${formatQty(line.qtyMilli)} ${unitOf(line.productId) ?? ""}`.trim() },
    // FIX-O15B (R4-B-02): em contagem cega o servidor omite o valor para quem não aprova inventário — a tela diz que está oculto.
    { id: "value", header: "Valor que saiu do estoque", cell: (line) => (line.blindCount && line.valueCents === undefined ? BLIND_COUNT_HIDDEN : formatCentsOrDash(line.valueCents)), className: "text-right" },
  ];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge label={item.status === "confirmada" ? "Confirmada" : "Registrando"} tone={item.status === "confirmada" ? "success" : "info"} />
        <span className="text-sm text-muted-foreground">{supplierName(item.supplierPartyId)}</span>
      </div>
      <dl className="divide-y divide-border rounded-md border border-border px-3">
        <DetailRow label="Data">{formatDateBR(item.confirmedAt ?? item.createdAt, companyZone)}</DetailRow>
        <DetailRow label="Motivo">{item.reason ?? "—"}</DetailRow>
        <DetailRow label="Valor que saiu do estoque" strong>{item.blindCount && item.valueCents === undefined ? BLIND_COUNT_HIDDEN : formatCentsOrDash(item.valueCents)}</DetailRow>
        {typeof item.costDifferenceCents === "number" && item.costDifferenceCents !== 0 ? <DetailRow label="Diferença de custo (fora do estoque)">{formatCentsOrDash(item.costDifferenceCents)}</DetailRow> : null}
        <DetailRow label="Conta a pagar">{item.financeOutcome ? FINANCE_OUTCOME_LABEL[item.financeOutcome] : "—"}</DetailRow>
        {typeof item.abatedCents === "number" && item.abatedCents > 0 ? <DetailRow label="Abatido no título">{formatCentsOrDash(item.abatedCents)}</DetailRow> : null}
        {typeof item.supplierCreditCents === "number" && item.supplierCreditCents > 0 ? <DetailRow label="Crédito com o fornecedor">{formatCentsOrDash(item.supplierCreditCents)}</DetailRow> : null}
      </dl>
      <DataTable label="Itens devolvidos" columns={columns} rows={item.lines} getRowId={(line) => line.id} state="ready" emptyState={<p className="text-sm text-muted-foreground">Devolução sem itens.</p>} />
      {item.blindCount ? <BlindCountNote /> : null}
      <p className="text-xs text-muted-foreground">Os valores são os do servidor, calculados pelo custo de entrada de cada item.</p>
    </div>
  );
}
